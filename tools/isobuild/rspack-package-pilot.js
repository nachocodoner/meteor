// Production server experiment. Only complete, reviewed graphs are eligible.
// Neither a package name nor a successful compilation proves compatibility.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as files from '../fs/files';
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
    digest: '701a9e1df8523d2b74de94d511e8bf0c67c2e2e4febdbc1e65c3da617060c8fc',
  }],
  ['binary-heap', {
    group: true,
    version: '1.0.14',
    dependencies: ['meteor', 'id-map', 'ecmascript'],
    exports: ['MaxHeap', 'MinHeap', 'MinMaxHeap'],
    imports: { IdMap: 'id-map' },
    sources: [
      ['binary-heap.js', 'f0d4fb8fcda6a5bf3af6e3fbad0a498b880905b5f31e449a3ee0d3ad579cc50b'],
      ['max-heap.js', 'e9ff7e263aae94782a68c372c7bd6fdb33b8f3caa2b989fc1469cd5ef0d7c0c1'],
      ['min-heap.js', 'e8e47aba455e104377e68e7337dadc83b06cac945ceabd1f0550af2a038baad0'],
      ['min-max-heap.js', 'a31b0ba27840053634acb367119d5cc6ba09fd1a33eca63b47c3911243720cea'],
    ],
    digest: 'ba5dac602f50a5d9da1b64ce25861caa48c59afb805f45b54bb3aa685e5dd2ea',
  }],
]);

function fallback(name, reason) {
  Console.info(`[rspackPackages] ${name}: Meteor (${reason})`);
}

function supportsAsyncEntries(runtime) {
  // An old core-runtime silently proceeds to the next package. Until the
  // queue protocol has a released version, verify the selected source.
  const slot = runtime?.resourceSlots.find(s => s.inputResource.path === 'load-js-image.js');
  return slot && !slot.sourceProcessor && slot.inputResource.type === 'source' &&
    createHash('sha256').update(slot.inputResource.data).digest('hex') ===
      '170fcd8718247cd3599f7aadb6908b2e6c4eacb4424043f6bb76d7af6f258fb2';
}

function planPackage(batch, spec, runtime) {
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

function install({ slots, spec }, { data, sourceMap }, scanned) {
  const graph = slots[0].addJavaScript({
    data, sourceMap, hash: spec.digest,
    path: internal, sourcePath: internal, mainModule: false, lazy: true,
  });
  // Use only the exact edges of a verified artifact.
  graph.deps = Object.create(null);
  for (const id of Object.keys(spec.externals || {})) {
    graph.deps[id] = { dynamic: false, possiblySpurious: false };
  }
  const replacements = [];
  for (const [index, slot] of slots.entries()) {
    const key = spec.group ? `load${index}()` : index === 0 ? 'main' : 'helper';
    const wrapper = slot.addJavaScript({
      data: spec.asyncEager
        ? `Package["core-runtime"]._awaitModule(module, require("./${internal}"));\n`
        : `module.exports = require("./${internal}").${key};\n`,
    });
    wrapper.deps = { [`./${internal}`]: { dynamic: false, possiblySpurious: false } };
    if (!scanned) {
      slot.sourceProcessor = null;
    } else {
      // Reuse the scanner's actual IDs, import status and install group.
      // Its source watches still belong to the original resources.
      const { absModuleId, imported, meteorInstallOptions } = slot.jsOutputResources[0];
      Object.assign(wrapper, { absModuleId, imported, meteorInstallOptions });
      replacements.push(wrapper);
    }
  }
  if (scanned) {
    const { absModuleId, meteorInstallOptions } = replacements[0];
    Object.assign(graph, {
      absModuleId: absModuleId.slice(0, absModuleId.lastIndexOf('/') + 1) + internal,
      imported: 'static', meteorInstallOptions,
    });
    scanned.mainModule = replacements[0];
    scanned.files = [graph, ...replacements];
  }
}

// Until the compiler can provide a complete graph earlier, let the ordinary
// plugins and scanner finish for these groups. A veto retains their output
// without a second compilation or plugin invocation.
function finishGroups(map, inspect, staged) {
  const { analyzePackageGroup } = require('./rspack-package-group');
  for (const name of inspect) {
    const result = analyzePackageGroup(map, name);
    Console.info(`[rspackGroup] ${name}: ${JSON.stringify(result)}`);
    const candidate = staged.get(name);
    if (!candidate) continue;
    const { plan, artifact } = candidate;
    if (result.reason || result.files.length !== plan.inputs.size ||
        result.files.some(file => !plan.inputs.has(file))) {
      fallback(name, result.reason || 'different scanner graph');
      continue;
    }
    install(plan, artifact, map.get(name));
    Console.info(`[rspackPackages] ${name}: Rspack (verified group)`);
  }
}

export async function tryRspackPackages(batches, { include, mode }, processor) {
  const byName = new Map(batches.map(batch => [batch.unibuild.pkg.name, batch]));
  const plans = [];
  const staged = new Map();
  const inspect = include.filter(name => byName.has(name) &&
    (reviewed.get(name)?.group || (mode === 'shadow' && !reviewed.has(name))));
  if (inspect.length) {
    batches.find(b => !b.unibuild.pkg.name).finishRspackGroups =
      map => finishGroups(map, inspect, staged);
  }
  for (const name of include) {
    if (!reviewed.has(name)) fallback(name, 'outside pilot');
    else if (!byName.has(name)) fallback(name, 'not in this target');
    else if (!byName.has('rspack')) fallback(name, 'no Rspack integration');
    else {
      const plan = planPackage(byName.get(name), reviewed.get(name), byName.get('core-runtime'));
      if (plan) plans.push(plan);
    }
  }
  if (!plans.length) return;
  const reject = reason => plans.forEach(({ name }) => fallback(name, reason));
  const appRequire = createRequire(join(files.convertToOSPath(processor.sourceRoot), 'package.json'));
  const version = appRequire('@rspack/core/package.json').version;
  if (version !== '2.2.7') return reject('unverified Rspack version');
  // Load before reuse so a broken compiler installation is never a cache hit.
  // The tool rewrites ordinary import() expressions to require().
  const nativeImport = new Function('url', 'return import(url)');
  const engine = await nativeImport(pathToFileURL(appRequire.resolve('@rspack/core')).href);
  const key = createHash('sha256').update(JSON.stringify({
    arch: processor.arch, mode, version,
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
    results = await Profile.time('rspackPackages.compile', () =>
      compilePackageTarget(engine.rspack, plans));
    if (!matches(plans, results)) return reject('unreviewed output');
    if (cache) await files.writeFileAtomically(cache, JSON.stringify(results));
  }
  // Validate all output before changing any slot. Shadow never publishes it.
  if (mode === 'shadow') return reject('shadow match');
  plans.forEach((plan, i) => {
    if (plan.spec.group) {
      staged.set(plan.name, { plan, artifact: results[i] });
      return;
    }
    install(plan, results[i]);
    Console.info(`[rspackPackages] ${plan.name}: Rspack ${version} (${reused ? 'cached' : 'compiled'} target)`);
  });
}
