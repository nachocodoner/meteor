// Native entry for `meteor build --format=esm`. Node imports the linked
// scripts without installing a Node Module.prototype hook. Meteor's module
// system still owns package registration, live bindings and async settlement.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import lifecycle from './server-lifecycle.js';

const require = createRequire(import.meta.url);

// modules-runtime passes a complete virtual ID to useNode, for example
// /node_modules/meteor/test:npm-dep/node_modules/left-pad/index.js. Keep
// the owner and any nested node_modules segments, even for delayed loads.
function createNpmRequire(serverDir) {
  function npmRequire(id) {
    return require(npmRequire.resolve(id));
  }
  npmRequire.resolve = id => require.resolve(
    id.startsWith('/') ? path.join(serverDir, 'npm', id.replace(/:/g, '_')) : id
  );
  return npmRequire;
}

// Npm.require, in contrast, takes a package name relative to the declaring
// load item. Never retry a failed module evaluation in another directory.
function createNpm(serverDir, item) {
  const dirs = item.node_modules;
  const roots = typeof dirs === 'string' ? [dirs] :
    Object.keys(dirs || {}).filter(dir => !dirs[dir].local);
  roots.push('node_modules');

  function resolve(name, error) {
    if (isBuiltin(name) || path.isAbsolute(name)) return require.resolve(name);
    name = name.replace(/\\/g, '/');
    const parts = name.split('/');
    const pkg = parts.slice(0, name.startsWith('@') ? 2 : 1).join('/');
    for (const root of roots) {
      const base = path.resolve(serverDir, root);
      if (fs.statSync(path.join(base, pkg), { throwIfNoEntry: false })) {
        return require.resolve(path.join(base, name));
      }
    }
    throw error || Object.assign(new Error('Cannot find module ' + JSON.stringify(name)), {
      code: 'MODULE_NOT_FOUND',
    });
  }

  function load(name, error) {
    return require(resolve(name, error));
  }
  load.resolve = resolve;
  return { require: load };
}

function createAssets(serverDir, { assets }) {
  function absoluteFilePath(assetPath) {
    if (process.platform === 'win32') assetPath = assetPath.replace(/\\/g, '/');
    assetPath = assetPath.normalize('NFC');
    if (!assets || !Object.hasOwn(assets, assetPath)) {
      throw new Error('Unknown asset: ' + assetPath);
    }
    return path.join(serverDir, assets[assetPath]);
  }

  function getAsset(assetPath, encoding, callback) {
    if (!callback) {
      return new Promise((resolve, reject) => {
        getAsset(assetPath, encoding, (err, data) => err ? reject(err) : resolve(data));
      });
    }
    const done = Package.meteor.Meteor.bindEnvironment((err, data) => {
      callback(err, data && !encoding ? new Uint8Array(data) : data);
    }, error => console.log('Exception in callback of getAsset', error.stack));
    let file;
    try {
      file = absoluteFilePath(assetPath);
    } catch (error) {
      done(error);
      return;
    }
    fs.readFile(file, encoding, done);
  }

  return {
    getTextAsync: (assetPath, callback) => getAsset(assetPath, 'utf8', callback),
    getBinaryAsync: (assetPath, callback) => getAsset(assetPath, undefined, callback),
    absoluteFilePath,
    getServerDir: () => serverDir,
  };
}

export async function boot(serverDir) {
  const programJson = JSON.parse(fs.readFileSync(path.join(serverDir, 'program.json'), 'utf8').normalize('NFC'));
  const configJson = JSON.parse(fs.readFileSync(path.join(serverDir, 'config.json'), 'utf8'));
  const programsDir = path.dirname(serverDir);
  const starJson = JSON.parse(fs.readFileSync(path.join(programsDir, '..', 'star.json'), 'utf8'));

  globalThis.__meteor_bootstrap__ = {
    startupHooks: [],
    serverDir,
    configJson,
    isFibersDisabled: true,
  };
  globalThis.__meteor_runtime_config__ = {
    meteorRelease: configJson.meteorRelease,
    gitCommitHash: starJson.gitCommitHash,
  };
  if (!process.env.APP_ID) process.env.APP_ID = configJson.appId;
  globalThis.__METEOR_ASYNC_LOCAL_STORAGE ??= new AsyncLocalStorage();
  process.setSourceMapsEnabled(true);

  const npmRequire = createNpmRequire(serverDir);
  const dynamicImportInfo = { server: { dynamicRoot: path.join(serverDir, 'dynamic') } };
  const clientArchs = configJson.clientArchs || Object.keys(configJson.clientPaths || {});
  for (const arch of clientArchs) {
    dynamicImportInfo[arch] = { dynamicRoot: path.join(programsDir, arch, 'dynamic') };
  }

  // The actual file selected by Meteor owns these bindings. A process-wide
  // cursor (even around queue()) cannot scope a function called by the app.
  const deferred = process.env.METEOR_INSPECT_BRK ? [] : null;
  for (const item of programJson.load) {
    const { default: register } = await import(pathToFileURL(path.join(serverDir, item.path)).href);
    const args = [createNpm(serverDir, item), createAssets(serverDir, item)];
    if (item.path === 'packages/modules-runtime.js') {
      args.push(npmRequire, (name, fn) => fn);
    } else if (item.path === 'packages/dynamic-import.js') {
      args.push(undefined, undefined, dynamicImportInfo);
    }
    if (deferred) deferred.push({ register, args });
    else register.apply(globalThis, args);
  }
  if (deferred) {
    // Let Inspector discover the scripts and maps before any package runs.
    await lifecycle.waitForDebugger(function pause() {
      debugger;
    });
    for (const { register, args } of deferred) register.apply(globalThis, args);
  }

  const ready = globalThis.Package?.['core-runtime']?.waitUntilAllLoaded();
  if (ready) await ready;
  while (globalThis.__meteor_bootstrap__.startupHooks.length) {
    await globalThis.__meteor_bootstrap__.startupHooks.shift()();
  }
  globalThis.__meteor_bootstrap__.startupHooks = null;

  const mains = [];
  if ('main' in globalThis) mains.push(globalThis.main);
  for (const { main } of Object.values(globalThis.Package || {})) {
    if (typeof main === 'function' && main !== globalThis.main) mains.push(main);
  }
  if (mains.length !== 1) {
    process.stderr.write(mains.length
      ? 'Program has more than one main() function?\n'
      : 'Program has no main() function.\n');
    process.exit(1);
  }
  const exitCode = await mains[0].call({}, process.argv.slice(2));
  if (exitCode !== 'DAEMON') process.exit(exitCode);
  lifecycle.monitorParent(process.env.METEOR_PARENT_PID);
  return { serverDir, programJson, configJson };
}
