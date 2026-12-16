// Whole-target experiment, independent of the mixed package pilot. This is a
// qualification for exact installed application graphs. Changing even one lazy
// input, binding owner, entry, asset or source map requires a new review.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, posix } from 'node:path';
import * as files from '../fs/files';
import { Console } from '../console/console';

const digest = value => createHash('sha256').update(value).digest('hex');
// Unibuild.toJSON omits lazy files from packages that don't use modules.
// Cold builds have extra unreachable files and different plugin bytes
// (CRLF in react-fast-refresh). Check each complete combination, rather
// than ignoring lazy files or normalizing arbitrary plugin source.
const coldPlugins = {
  ecmascript: '370c4235c0f9cc300ad4d6d7e90dd3c4f37b1a4e26230dc3936ac0a70e47d17d',
  typescript: '79e26f8ffc662ef393b61fbfa9c472f080cceeb3ed63bd170b3907aa5983b1b2',
};
const cachedPlugins = {
  ecmascript: '6dd3651ce2027399debe5612e576e921b7166b25fd51a4f1f7c07f2a7f243ad2',
  typescript: '12405d88a4df6036db10bc263852a031ff2ef284b72a64f7463706f00666af0e',
};
const serverKit = {
  manifest: 'f0d790502c19eb5db50e424d65612629c694528d4692fe5692c498326b4c7f91',
  lock: '049e25127e09fd4a0266c6c30063878a9bd927d055d748e66fa0c80d3cc855ca',
  modulesLock: 'd9b06b28ba2c7ff7a087c8eb5c64de964f322d7181ce3fb182f101de8b82eccf',
};
// Keep project, input and output identities together. A recognized plugin
// pair or a subset of a known graph is insufficient to qualify a target.
const reviews = [
  { // Original Mongo + DDP graph with its own Rspack configuration.
    batches: 70,
    cold: '648351390b1110710c2980d448bc55d6281170e9f27633cacb42f0dbf1583f70',
    cached: 'dda615a1e2291c085c48f5ebd0277d5144aff2881169f3639ea4f8fcccfce95c',
    app: '4ce25c7fff5f1f6482a468e249e5c81811799e54e4494bd410debd152d251cb1',
    appLock: '53b1aafa6d0d9432baed8db6b85a55c7a5cdabee848dbf3352ff983d8f697973',
    config: '6c75c8a1de7e9978ec01088e6c789b1922a94d8757b8c9df66e36a45e19e096e',
    output: '8503cabac7ace76890c8ec86538a354b3474ccfce41cb263dac02663c0c0f2e1',
  },
  { // Same application with the packaged native server output.
    batches: 70,
    cold: '072454dd003fa7020fec84be1cf988f84029045c3f810e0e165e7e8f5f6dbbb5',
    cached: '1aeafe4bcd13df5ffb6c58da9674bc9d55e103d91a60cad3309bff64407a6a91',
    app: '4ce25c7fff5f1f6482a468e249e5c81811799e54e4494bd410debd152d251cb1',
    appLock: '11db667dedbf84b9a2d67fc0f69d90c64207c59bc3e8c04e650d01fc9a09ecd8',
    config: '4134039b9fb7485c7886f99c62d3bf5f795e6e8a388fa5b0602b133c86c58473',
    output: 'cef216e5c4557a2ab110192bbf86f4d9631c46a467645996a101168487964072',
  },
  { // tools/e2e-tests/apps/tla: the app precedes facts-base in the queue.
    batches: 47,
    cold: '8af516b5928674638ac653ba701d0591a18146f44f672978c112df6b392527fa',
    cached: '29a1bafb0197e2b20bef0bff8a6c5e842594ae176c643ad56fcc86fa8df4731b',
    app: 'e67dab9471c8e3ced547f67bbb409cfc30e79a0534eca281880ff0111084a7db',
    appLock: '5dad917a0c9cb71ddb6465ead54c1686586425c9e8d432edd99c57356563e56a',
    config: '30d03ba1fd61b4acafa2f0e1cbb7c59a08137b5800260029b419e8d95d8b30dd',
    output: '8caac7cecd1fea62bfe705a147743c3a812ff1ddb158fa76d5b6ffb53c0b150f',
  },
];

// A local build plugin can change without a version bump. Fingerprint the
// actual plugin images selected by Isobuild before bypassing either handler.
function compilerDigest({ name, plugins }) {
  const image = plugins?.[`compile-${name}`]?.os;
  if (!image || Object.keys(plugins).length !== 1 ||
      Object.keys(plugins[`compile-${name}`]).length !== 1) return null;
  return digest(JSON.stringify(image.jsToLoad.map(item =>
    [item.targetPath, digest(item.source)])));
}

// Development can also link modules-runtime with a narrower install.js
// banner. Match the complete cold and cached images without stripping
// comments or admitting these variants into the production target.
const developmentCompilers = new Set([
  coldPlugins.ecmascript,
  cachedPlugins.ecmascript,
  '5b393bc485eb052c19b6db69f40c04f79ac69d70c7f052c83663d7e48bb3b396',
  '36f736398b49e7d51af1389354b24d10ecfd09256443dcaabaee30696038a68f',
]);

export function reviewedEntryCompiler(provider) {
  return provider.name === 'ecmascript' && developmentCompilers.has(compilerDigest(provider));
}

function knownPlugins(batches, profile) {
  const providers = new Set();
  for (const batch of batches) {
    for (const slot of batch.resourceSlots) {
      if (slot.sourceProcessor) providers.add(slot.sourceProcessor.isopack);
    }
  }
  return Array.from(providers).every(provider =>
    compilerDigest(provider) === profile[provider.name]);
}

function matchesFile(root, path, expected) {
  try {
    return digest(files.readFile(files.pathJoin(root, path))) === expected;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

function knownProject(root, batches, InputFile, reviewed) {
  const manifest = files.pathJoin(root, 'package.json');
  const pkg = files.readJSONOrNull(manifest);
  if (!pkg?.meteor) return false;
  delete pkg.meteor.modern;
  // These control files are not JS resources. A new package .babelrc, for
  // example, can change the compiler contract without changing the plan.
  // Follow the same package boundaries as the actual plugin.
  for (const batch of batches) {
    for (const slot of batch.resourceSlots) {
      if (!slot.sourceProcessor) continue;
      const input = new InputFile(slot);
      const local = input.findControlFile('package.json');
      if ((local && local !== manifest) || input.findControlFile('.babelrc') ||
          input.findControlFile('tsconfig.json') || input.findControlFile('.swcrc')) {
        return false;
      }
    }
  }
  const overrides = [
    'swc.config.js', 'swc.config.ts', 'rspack.config.cjs', 'rspack.config.mjs',
    'rspack.config.ts', 'rspack.config.override.js',
  ];
  if (overrides.some(path => files.statOrNull(files.pathJoin(root, path)))) return false;
  const modules = batches.find(b => b.unibuild.pkg.name === 'modules');
  const dirs = Object.values(modules.unibuild.nodeModulesDirectories || {});
  return digest(JSON.stringify(pkg)) === reviewed.app &&
    matchesFile(root, 'rspack.config.js', reviewed.config) &&
    matchesFile(root, 'package-lock.json', reviewed.appLock) &&
    dirs.length === 1 && matchesFile(dirs[0].sourcePath, '.npm-shrinkwrap.json', serverKit.modulesLock);
}

function describe(batch) {
  const { unibuild: u } = batch;
  return {
    name: u.pkg.name || null, version: u.pkg.version, kind: u.kind,
    devOnly: !!u.pkg.devOnly,
    install: batch.meteorInstallOptions, imports: batch.importedSymbolToPackageName,
    exports: u.declaredExports, uses: u.uses, implies: u.implies,
    resources: batch.resourceSlots.map(({ inputResource: r, sourceProcessor }) => ({
      file: r.path, type: r.type, options: r.fileOptions,
      processor: sourceProcessor?.isopack.name, version: sourceProcessor?.isopack.version,
      digest: digest(r.data),
    })),
  };
}

export function tryServerTarget(batches, processor, mode, InputFile) {
  const skip = reason => Console.info(`[rspackServerTarget] Meteor (${reason})`);
  if (process.platform !== 'darwin' || process.arch !== 'x64' ||
      processor.arch !== 'os.osx.x86_64' || process.version !== 'v26.15.0' ||
      !reviews.some(r => r.batches === batches.length) ||
      !batches.some(b => b.unibuild.pkg.name === 'rspack') ||
      batches.some(b => b.resourceSlots.some(slot =>
        !['asset', 'source'].includes(slot.inputResource.type) ||
        !Buffer.isBuffer(slot.inputResource.data) || slot.inputResource.sourceMap ||
        slot.sourceProcessor?.userPlugin?.afterLink))) {
    skip('unsupported target');
    return;
  }
  const plan = batches.map(describe);
  const inputs = digest(JSON.stringify(plan));
  const reviewed = reviews.find(r => r.batches === plan.length &&
    (r.cold === inputs || r.cached === inputs));
  if (!reviewed) {
    skip(`unreviewed inputs ${inputs}`);
    return;
  }
  const plugins = inputs === reviewed.cold ? coldPlugins : cachedPlugins;
  if (!knownPlugins(batches, plugins) ||
      !knownProject(processor.sourceRoot, batches, InputFile, reviewed)) {
    skip('unreviewed plugin, project configuration or npm dependencies');
    return;
  }

  // Validate the dependency kit before selecting a writer without Reify.
  const kit = files.pathJoin(files.getDevBundle(), 'etc');
  const manifest = files.readFile(files.pathJoin(kit, 'package.json'));
  const lock = files.readFile(files.pathJoin(kit, 'npm-shrinkwrap.json'));
  if (digest(manifest) !== serverKit.manifest || digest(lock) !== serverKit.lock) {
    skip('unreviewed server dependencies');
    return;
  }
  const app = createRequire(join(files.convertToOSPath(processor.sourceRoot), 'package.json'));
  const swc = app('@swc/core');
  if (swc.version !== '1.16.2' || app('@rspack/core/package.json').version !== '2.2.7') {
    skip('unreviewed compiler');
    return;
  }

  const { compile, emit } = require('./server-swc');
  const packages = new Map();
  const index = new Map();
  const reached = new Set();
  for (const [i, pkg] of plan.entries()) {
    if (pkg.devOnly) continue;
    packages.set(pkg.name, pkg);
    pkg.files = [];
    pkg.globals = new Set(pkg.exports.map(e => e.name));
    for (const [j, resource] of pkg.resources.entries()) {
      if (resource.type === 'asset') continue;
      const { file: path, options = {}, processor } = resource;
      const file = {
        id: pkg.name ? `${pkg.name}/${path}` : path,
        slot: batches[i].resourceSlots[j], owner: pkg.name, processor,
        eager: pkg.name ? !options.lazy : !!options.mainModule,
        bare: options.bare, dependencies: new Map(),
      };
      if (options.mainModule) pkg.main = file;
      index.set(file.id, file);
      pkg.files.push(file);
      if (file.eager) reached.add(file);
    }
  }

  // Follow SWC's emitted reads, including deep imports, in the selected
  // virtual file tree. A type-only import must not evaluate a lazy file.
  for (const file of reached) {
    const pkg = packages.get(file.owner);
    compile(file, swc, pkg.globals);
    for (const id of file.requires) {
      if (id.startsWith('meteor/')) {
        const [, owner, ...deep] = id.split('/');
        if (!deep.length || !packages.has(owner)) continue;
      } else if (!id.startsWith('.')) continue;
      const path = id.startsWith('.')
        ? posix.join(posix.dirname(file.id), id)
        : id.slice('meteor/'.length);
      const target = index.get(path) || index.get(path + '.js') ||
        index.get(path + '.ts') || index.get(path + '/index.js');
      if (!target) {
        skip(`unresolved ${file.id}: ${id}`);
        return;
      }
      file.dependencies.set(id, target);
      reached.add(target);
    }
  }

  const aliases = Array.from(packages.values()).filter(pkg => pkg.name).map(pkg => {
    const main = pkg.main ? ', ' + JSON.stringify('meteor/' + pkg.main.id) : '';
    return `install(${JSON.stringify(pkg.name)}${main});`;
  }).join('\n');
  const output = new Map();
  for (const pkg of plan) {
    output.set(pkg.name, { files: pkg.devOnly ? [] : [emit(pkg, reached, aliases)] });
  }
  const fingerprint = digest(JSON.stringify(Array.from(output, ([name, { files }]) =>
    [name, files.map(file => [file.servePath, file.hash])])));
  if (fingerprint !== reviewed.output) {
    skip(`unreviewed code or map ${fingerprint}`);
    return;
  }
  if (mode === 'auto') {
    Console.info(`[rspackServerTarget] verified ${reached.size} modules in ${packages.size} entries`);
    return { entries: output, manifest, lock };
  }
  skip('shadow match');
}
