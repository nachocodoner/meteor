// Production-only feasibility experiment. Accept only the reviewed, closed
// graph. A name or an ESM entry alone is not a compatibility guarantee.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { convertToOSPath } from '../fs/files';
import { Console } from '../console/console';
import { Profile } from '../tool-env/profile';

const reviewed = {
  'force_ssl_common.js': '6dbe2a70e32953e2bf92196d4cb4c267e2bdbe815230693c7abcc2d04149c336',
  'forwarded.js': 'fa5e78eacf52e351d21ad605e0a4b2b540dba6eef2e6e94ca232922d8ebcd53b',
};

async function bundle(rspack, name, inputs) {
  // Use the bytes selected by Isobuild, not another checkout or a second
  // lookup on disk. A temporary context also isolates app aliases and loaders.
  // Rspack canonicalizes its inputs. Canonicalize context as well, or a
  // symlinked temp root leaks the random directory into module names and maps.
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'meteor-package-'));
  try {
    for (const [file, input] of inputs) {
      writeFileSync(join(dir, file), input.data);
    }
    writeFileSync(join(dir, 'entry.js'),
      "export * as main from './force_ssl_common.js';\n" +
      "export * as helper from './forwarded.js';\n");
    const stats = await new Promise((resolve, reject) => {
      rspack({
        context: dir, entry: './entry.js', target: 'node', mode: 'production',
        devtool: 'hidden-source-map',
        output: {
          path: join(dir, 'out'), filename: 'graph.js',
          library: { type: 'commonjs2' },
          // Meteor adds its own source URL prefix. Use the same package
          // paths as the ordinary compiler so saved breakpoints still bind.
          devtoolModuleFilenameTemplate({ resourcePath }) {
            const file = resourcePath.replace(/^\.\//, '');
            const root = inputs.has(file) ? 'packages' : 'generated';
            return `${root}/${name}/${file}`;
          },
        },
        module: { rules: [{
          test: /\.js$/, loader: 'builtin:swc-loader',
          options: { swcrc: false, jsc: { target: 'es2022' } },
        }] },
        optimization: { minimize: false, splitChunks: false, runtimeChunk: false },
      }, (err, result) => err ? reject(err) : resolve(result));
    });
    if (stats.hasErrors()) throw new Error(stats.toString({ all: false, errors: true }));
    return {
      data: readFileSync(join(dir, 'out', 'graph.js')),
      sourceMap: JSON.parse(readFileSync(join(dir, 'out', 'graph.js.map'), 'utf8')),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function tryRspackPackage(batches, { include, mode }, appRoot) {
  const name = 'force-ssl-common';
  const batch = batches.find(b => b.unibuild.pkg.name === name);
  const fallback = reason => Console.info(`[rspackPackages] ${name}: Meteor (${reason})`);
  for (const other of include) {
    if (other !== name) Console.info(`[rspackPackages] ${other}: Meteor (outside pilot)`);
  }
  if (!include.includes(name)) return;
  if (!batch) return fallback('not in this target');
  if (!batches.some(b => b.unibuild.pkg.name === 'rspack')) return fallback('no Rspack integration');
  const { unibuild: u, resourceSlots } = batch;
  if (u.kind !== 'main' || u.pkg.version !== '1.1.2' || !batch.useMeteorInstall ||
      u.implies.length || u.declaredExports.length ||
      u.uses.some(d => !['meteor', 'ecmascript'].includes(d.package) || d.weak || d.unordered)) {
    return fallback('unsupported package metadata');
  }
  const entries = new Map(resourceSlots.map(s => [s.inputResource.path, s]));
  if (entries.size !== resourceSlots.length) return fallback('ambiguous resource paths');
  const inputs = new Map();
  for (const [file, digest] of Object.entries(reviewed)) {
    const slot = entries.get(file);
    const resource = slot?.inputResource;
    const main = file === 'force_ssl_common.js';
    if (slot?.sourceProcessor?.isopack.name !== 'ecmascript' ||
        resource.type !== 'source' || resource.extension !== 'js' ||
        !!resource.fileOptions.mainModule !== main || resource.fileOptions.lazy !== !main ||
        resource.fileOptions.bare ||
        createHash('sha256').update(resource.data).digest('hex') !== digest) {
      return fallback(`unsupported input ${file}`);
    }
    inputs.set(file, resource);
  }
  const internal = '__rspack_graph.js';
  if (entries.has(internal) || resourceSlots.some(slot => {
    const r = slot.inputResource;
    return !inputs.has(r.path) && r.type !== 'asset' && !r.fileOptions?.lazy;
  })) return fallback('additional eager inputs');
  const appRequire = createRequire(join(convertToOSPath(appRoot), 'package.json'));
  let enginePath;
  try {
    enginePath = appRequire.resolve('@rspack/core');
    if (appRequire('@rspack/core/package.json').version !== '2.2.7') {
      return fallback('unverified Rspack version');
    }
  } catch (error) {
    if (error.code === 'MODULE_NOT_FOUND') return fallback('engine unavailable');
    throw error;
  }
  // The tool rewrites import() to a require-based implementation. Use the
  // native ESM loader for Rspack without modifying process-wide loader hooks.
  const nativeImport = new Function('url', 'return import(url)');
  const engine = await nativeImport(pathToFileURL(enginePath).href);
  const result = await Profile.time('rspackPackages.compile', () =>
    bundle(engine.rspack, name, inputs));
  // A closed-world canary only. Reproduce the pinned graph and source map
  // before making the first change to any slot. An unfamiliar artifact
  // leaves both original files with the normal compiler. Never execute it to
  // discover whether it works. I/O and compiler exceptions still propagate.
  const digest = createHash('sha256').update(result.data).update('\0')
    .update(JSON.stringify(result.sourceMap)).digest('hex');
  const expected = '7967a408ff01ad5f787e8fa4ed88ca0bd3c30a4da2d4556e95e138d5fa3e40a0';
  if (digest !== expected) return fallback(`unreviewed output ${digest}`);
  if (mode === 'shadow') return fallback(`shadow match ${digest}`);
  // Both original ids still resolve through Meteor. Rspack links the closed
  // graph once, including the default export exposed by the deep import.
  const entry = entries.get('force_ssl_common.js');
  const helper = entries.get('forwarded.js');
  entry.addJavaScript({
    ...result,
    // Include the map in the linker key even when the JS bytes are unchanged.
    hash: digest,
    path: internal,
    sourcePath: internal,
    mainModule: false,
    lazy: true,
  });
  for (const [slot, key] of [[entry, 'main'], [helper, 'helper']]) {
    slot.addJavaScript({ data: `module.exports = require("./${internal}").${key};\n` });
    slot.sourceProcessor = null;
  }
  Console.info(`[rspackPackages] ${name}: Rspack ${engine.rspackVersion} (2 sources)`);
}
