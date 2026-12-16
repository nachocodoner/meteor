// Only complete, reviewed graphs are eligible for a particular target.
// Neither a package name nor a successful compilation proves compatibility.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as files from '../fs/files';
import { readAndWatchFile } from '../fs/watch';
import { Console } from '../console/console';
import { Profile } from '../tool-env/profile';
import { compilePackageTarget } from './rspack-package-target';

const internal = '__rspack_graph.js';
const reviewed = new Map([
  ['force-ssl-common', {
    version: '1.1.2',
    dependencies: ['meteor', 'ecmascript'],
    exports: [],
    imports: {},
    sources: [
      ['force_ssl_common.js', '6dbe2a70e32953e2bf92196d4cb4c267e2bdbe815230693c7abcc2d04149c336'],
      ['forwarded.js', 'fa5e78eacf52e351d21ad605e0a4b2b540dba6eef2e6e94ca232922d8ebcd53b'],
    ],
    digest: '6773b1fa799c771bd5c9c39ce0630a40832bd352790d66e90f4850a3e48fdefd',
  }],
  ['check', {
    version: '1.5.2',
    dependencies: ['meteor', 'ecmascript', 'ejson'],
    exports: ['check', 'Match'],
    // Both names are provided by the surrounding Meteor package scope.
    // Bundling another copy would change identity and error semantics.
    imports: { Meteor: 'meteor', EJSON: 'ejson' },
    sources: [
      ['match.js', '30e58a9147119b0da439f08a5f96e65430ecaae1ea96521aa208a2e5aa9fba46'],
      ['isPlainObject.js', 'c33e9fcd7953f56b2c99e3559716a839093242f40e15df7cb58fac0db60d2feb'],
    ],
    digest: '50b682006c5f688cf581e8fb648881dd698a2c9da09303cb280520c2ca3fd228',
  }],
  ['reload-safetybelt', {
    version: '2.0.0',
    dependencies: ['meteor', 'ecmascript', 'webapp'],
    exports: [],
    imports: { WebAppInternals: 'webapp' },
    // One eager addFiles entry with no public exports. Its asset remains
    // owned by Meteor and is read asynchronously by the original code.
    asyncEager: true,
    sources: [
      ['reload-safety-belt.js', '98d9a95a891125f412d32fea0c5ea0c525c6f3e2717c35fa6aef0123db36e45e'],
    ],
    digest: '39cd7f40b8678cc08c0e113414731d03dfdd7e406a437210547b07b1befdee32',
  }],
]);

// The web implementation shares the input contract, but has a distinct
// SWC target and reviewed output. Never reuse a server artifact by name.
const reviewedBrowser = new Map([
  ['check', {
    ...reviewed.get('check'),
    digest: 'fc61aec8e3b4605cc27e333d6ca7baec039e7e148b70c608ec8d83b81333c8ac',
  }],
]);

function supportsAsyncEntries(runtime) {
  // An old core-runtime silently proceeds to the next package. Until the
  // queue protocol has a released version, verify the selected source.
  const slot = runtime?.resourceSlots.find(s => s.inputResource.path === 'load-js-image.js');
  return slot && !slot.sourceProcessor && slot.inputResource.type === 'source' &&
    createHash('sha256').update(slot.inputResource.data).digest('hex') ===
      '170fcd8718247cd3599f7aadb6908b2e6c4eacb4424043f6bb76d7af6f258fb2';
}

// A watch run must switch back even when only a compiler control changes.
// Register missing files too, including controls under the generated path.
function defaultCompilerControls(input) {
  const root = input.getSourceRoot();
  const read = (dir, name) => input.readAndWatchFile(files.pathJoin(dir, name));
  const pkg = read(root, 'package.json');
  if (input.isPackageFile() ? !!pkg : !pkg || JSON.parse(pkg).babel) return false;
  if (read(root, 'swc.config.js') || read(root, 'swc.config.ts')) return false;
  let dir = files.pathDirname(files.pathJoin(root, input.getPathInPackage()));
  while (true) {
    if (read(dir, '.babelrc') || read(dir, '.swcrc') || read(dir, 'tsconfig.json') ||
        (dir !== root && read(dir, 'package.json'))) return false;
    if (dir === root) return true;
    const parent = files.pathDirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

// Keep the external require declarations visible to ImportScanner. In
// development Node loads the .cjs file directly; only the bridge is linked.
export function tryRspackServerEntry(batches, mode, InputFile) {
  const { rspackBuildContext } = require('../tool-env/rspack');
  const app = batches.find(b => !b.unibuild.pkg.name);
  const development = app.processor.buildMode === 'development';
  const base = `${rspackBuildContext}/${development ? 'main-dev' : 'main-prod'}/`;
  const runtime = batches.find(b => b.unibuild.pkg.name === 'core-runtime');
  const find = file => app.resourceSlots.find(s => s.inputResource.path === base + file);
  const entry = find('server-meteor.js');
  const skip = reason => Console.info(`[rspackServerEntry] Meteor (${reason})`);
  if (!batches.some(b => b.unibuild.pkg.name === 'rspack') ||
      !app.useMeteorInstall || !supportsAsyncEntries(runtime) ||
      entry?.sourceProcessor?.isopack.name !== 'ecmascript' ||
      !entry.inputResource.fileOptions?.mainModule ||
      entry.inputResource.fileOptions.lazy || entry.inputResource.fileOptions.bare) {
    return skip('unsupported entry or queue');
  }
  let bundlePath;
  if (development) {
    const { reviewedEntryCompiler } = require('./rspack-server-target');
    if (!/^[\w-][\w.-]*$/.test(rspackBuildContext) || !app.sourceRoot ||
        entry.inputResource.sourceMap || entry.sourceProcessor.userPlugin?.afterLink ||
        !reviewedEntryCompiler(entry.sourceProcessor.isopack) ||
        !defaultCompilerControls(new InputFile(entry))) {
      return skip('unsupported development compiler or configuration');
    }
    bundlePath = join(files.convertToOSPath(app.sourceRoot), base, 'server-rspack.cjs');
  } else if (find('server-rspack.js')?.sourceProcessor?.isopack.name !== 'ecmascript') {
    return skip('unsupported production output');
  }
  const { compileServerEntry } = require('./rspack-server-entry');
  const result = compileServerEntry(entry.inputResource, bundlePath);
  if (!result) return skip('unrecognized bridge');
  if (mode === 'shadow') return skip('shadow match');
  entry.addJavaScript(result);
  entry.sourceProcessor = null;
  Console.info(`[rspackServerEntry] queued ${app.processor.buildMode} server bundle`);
}

function planPackage(batch, spec, runtime, fallback) {
  const { unibuild: u, resourceSlots } = batch;
  const { name, version } = u.pkg;
  if (u.kind !== 'main' || version !== spec.version || !batch.useMeteorInstall ||
      u.implies.length || u.declaredExports.length !== spec.exports.length ||
      u.declaredExports.some((d, i) => d.testOnly || d.name !== spec.exports[i]) ||
      Object.entries(spec.imports).some(([symbol, owner]) =>
        batch.importedSymbolToPackageName[symbol] !== owner) ||
      u.uses.length !== spec.dependencies.length ||
      u.uses.some((d, i) => d.package !== spec.dependencies[i] || d.weak || d.unordered)) {
    return fallback(name, 'unsupported package metadata');
  }
  const entries = new Map(resourceSlots.map(s => [s.inputResource.path, s]));
  if (entries.size !== resourceSlots.length || entries.has(internal)) {
    return fallback(name, 'ambiguous resource paths');
  }
  if (spec.asyncEager && (!supportsAsyncEntries(runtime) ||
      entries.get('safetybelt.js')?.inputResource.type !== 'asset')) {
    return fallback(name, 'unsupported async queue or missing asset');
  }
  const inputs = new Map();
  for (const [file, digest] of spec.sources) {
    const slot = entries.get(file);
    const resource = slot?.inputResource;
    const eager = inputs.size === 0;
    const main = eager && !spec.asyncEager;
    if (slot?.sourceProcessor?.isopack.name !== 'ecmascript' ||
        resource.type !== 'source' || resource.extension !== 'js' ||
        !!resource.fileOptions?.mainModule !== main || resource.fileOptions?.lazy !== !eager ||
        resource.fileOptions.bare ||
        createHash('sha256').update(resource.data).digest('hex') !== digest) {
      return fallback(name, `unsupported input ${file}`);
    }
    inputs.set(file, resource);
  }
  if (resourceSlots.some(slot => {
    const r = slot.inputResource;
    return !inputs.has(r.path) && r.type !== 'asset' && !r.fileOptions?.lazy;
  })) return fallback(name, 'additional eager inputs');
  return { name, spec, inputs, slots: Array.from(inputs.keys(), file => entries.get(file)) };
}

function matches(plans, results) {
  return Array.isArray(results) && results.length === plans.length &&
    plans.every(({ spec }, i) => {
      const result = results[i];
      return typeof result?.data === 'string' && result.sourceMap &&
        createHash('sha256').update(result.data).update('\0')
          .update(JSON.stringify(result.sourceMap)).digest('hex') === spec.digest;
    });
}

function install({ slots, spec }, { data, sourceMap }) {
  const graph = slots[0].addJavaScript({
    data, sourceMap, hash: spec.digest,
    path: internal, sourcePath: internal, mainModule: false, lazy: true,
  });
  // Only the pinned, self-contained artifact has no external imports. Feed
  // its exact edges to ImportScanner, retaining its normal ID and watch logic.
  graph.deps = Object.create(null);
  for (const [index, slot] of slots.entries()) {
    const key = index === 0 ? 'main' : 'helper';
    const wrapper = slot.addJavaScript({
      data: spec.asyncEager
        ? `Package["core-runtime"]._awaitModule(module, require("./${internal}"));\n`
        : `module.exports = require("./${internal}").${key};\n`,
    });
    wrapper.deps = { [`./${internal}`]: { dynamic: false, possiblySpurious: false } };
    slot.sourceProcessor = null;
  }
}

function reviewedDevelopmentGroup(plans, app, InputFile) {
  // BabelCompiler also merges the application SWC settings into package
  // compilation. These files live outside each package's source root.
  if (!app?.sourceRoot || ['.swcrc', 'swc.config.js', 'swc.config.ts'].some(file =>
    readAndWatchFile(app.unibuild.watchSet, files.pathJoin(app.sourceRoot, file)))) return false;
  const { reviewedEntryCompiler } = require('./rspack-server-target');
  const providers = new Set();
  for (const { slots } of plans) {
    for (const slot of slots) {
      const { inputResource, sourceProcessor } = slot;
      if (slot.hmrAvailable() || inputResource.sourceMap || sourceProcessor.userPlugin?.afterLink ||
          Object.keys(inputResource.fileOptions).some(key => key !== 'mainModule' && key !== 'lazy')) {
        return false;
      }
      providers.add(sourceProcessor.isopack);
    }
    // Every reviewed input is at its package root. Watch missing controls
    // there too, so creating or deleting one invalidates a warm target.
    if (!defaultCompilerControls(new InputFile(slots[0]))) return false;
  }
  return Array.from(providers).every(reviewedEntryCompiler);
}

export async function tryRspackPackages(batches, { include, mode }, processor, InputFile) {
  const browser = processor.arch === 'web.browser';
  const registry = browser ? reviewedBrowser : reviewed;
  const tag = browser ? 'rspackBrowserPackages' : 'rspackPackages';
  const fallback = (name, reason) => Console.info(`[${tag}] ${name}: Meteor (${reason})`);
  const byName = new Map(batches.map(batch => [batch.unibuild.pkg.name, batch]));
  // Rspack can hot-update app chunks. Meteor's package HMR also resets
  // Reify setters and needs a separate replacement contract.
  if (browser && byName.has('hot-module-replacement')) {
    include.forEach(name => fallback(name, 'Meteor package HMR'));
    return;
  }
  const plans = [];
  for (const name of include) {
    if (!registry.has(name)) fallback(name, 'outside pilot');
    else if (!byName.has(name)) fallback(name, 'not in this target');
    else if (!byName.has('rspack')) fallback(name, 'no Rspack integration');
    else {
      const plan = planPackage(byName.get(name), registry.get(name), byName.get('core-runtime'), fallback);
      if (plan) plans.push(plan);
    }
  }
  if (!plans.length) return;
  const reject = reason => plans.forEach(({ name }) => fallback(name, reason));
  // During a watch session, switch the requested group together, including
  // when a local package edit invalidates just one of its members.
  const development = processor.buildMode === 'development';
  if (development && (plans.length !== include.length ||
      !reviewedDevelopmentGroup(plans, batches.find(b => !b.unibuild.pkg.name), InputFile))) {
    return reject('unreviewed development group or compiler');
  }
  const appRequire = createRequire(join(files.convertToOSPath(processor.sourceRoot), 'package.json'));
  // The tool process survives rebuilds. Do not rely on require's cached
  // manifest when the application changes its compiler installation.
  const manifest = '@rspack/core/package.json';
  const { version } = development
    ? JSON.parse(files.readFile(files.convertToStandardPath(appRequire.resolve(manifest)), 'utf8'))
    : appRequire(manifest);
  if (version !== '2.2.7') return reject('unverified Rspack version');
  // Load before reuse so a broken compiler installation is never a cache hit.
  // The tool rewrites ordinary import() expressions to require().
  const nativeImport = new Function('url', 'return import(url)');
  const engine = await nativeImport(pathToFileURL(appRequire.resolve('@rspack/core')).href);
  if (development && engine.rspackVersion !== version) return reject('changed Rspack installation');
  const key = createHash('sha256').update(JSON.stringify({
    arch: processor.arch, buildMode: processor.buildMode, mode, version,
    entries: plans.map(({ name, spec, slots }) => ({
      name, spec, processor: slots[0].sourceProcessor.isopack.version,
    })),
  })).digest('hex');
  const cache = processor.linkerCacheDir &&
    files.pathJoin(processor.linkerCacheDir, `rspack-packages-${key}.json`);
  let results;
  if (cache) {
    try {
      results = files.readJSONOrNull(cache);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  const reused = matches(plans, results);
  if (!reused) {
    results = await Profile.time(`${tag}.compile`, () =>
      compilePackageTarget(engine.rspack, plans, { browser }));
    if (!matches(plans, results)) return reject('unreviewed output');
    if (cache) await files.writeFileAtomically(cache, JSON.stringify(results));
  }
  // Validate all output before changing any slot. Shadow never publishes it.
  if (mode === 'shadow') return reject('shadow match');
  plans.forEach((plan, i) => {
    install(plan, results[i]);
    Console.info(`[${tag}] ${plan.name}: Rspack ${version} (${reused ? 'cached' : 'compiled'} target)`);
  });
}
