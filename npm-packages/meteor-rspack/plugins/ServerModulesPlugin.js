const { createHash } = require('node:crypto');

// Node loads the application and its lazy chunks as ES modules. Preserve the
// existing server-rspack.js contract: Meteor waits for this module's promise.
// The scope belongs to the installed application, never to the process.
const scope = `export let require, Npm, Assets;
export function start(load, npm, assets) {
  if (require) throw new Error("Server entry already started");
  require = load;
  Npm = npm;
  Assets = assets;
  return import("./server.mjs");
}
`;

class ServerModulesPlugin {
  constructor(bridge, directory) {
    this.bridge = bridge;
    this.directory = directory;
  }

  apply(compiler) {
    const { BannerPlugin, Compilation, sources } = compiler.webpack;
    const name = 'ServerModulesPlugin';
    const scopePath = `${this.directory}/scope.mjs`;
    const bridge = `const url = Npm.require("node:url").pathToFileURL(Assets.absoluteFilePath(${JSON.stringify(scopePath)}));
module.exports = import(url.href).then(scope => scope.start(require, Npm, Assets));
`;
    new BannerPlugin({
      banner: 'import { require, Npm, Assets } from "./scope.mjs";',
      raw: true,
      test: /\.mjs$/,
    }).apply(compiler);
    compiler.hooks.thisCompilation.tap(name, compilation => {
      // Rspack 2.2.7 reuses the minified map when only input locations
      // change. Include the incoming map in the per-chunk minimizer key.
      // The default minimizer discards this trailing comment.
      if (compiler.options.cache && compiler.options.optimization.minimize) {
        compilation.hooks.processAssets.tap({
          name, stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE - 1,
        }, () => {
          for (const { name: file, source } of compilation.getAssets()) {
            if (!file.startsWith(`${this.directory}/`) || !file.endsWith('.mjs')) continue;
            const map = source.map();
            if (!map) continue;
            const key = createHash('sha256').update(JSON.stringify(map)).digest('hex');
            compilation.updateAsset(file, new sources.ConcatSource(source, `\n/* map:${key} */`));
          }
        });
      }
      compilation.hooks.processAssets.tap({
        name, stage: Compilation.PROCESS_ASSETS_STAGE_REPORT,
      }, () => {
        compilation.emitAsset(scopePath, new sources.RawSource(scope));
        compilation.emitAsset(this.bridge, new sources.RawSource(bridge));
      });
    });
  }
}

function sourceURL({ resourcePath }) {
  const file = resourcePath.replaceAll('\\', '/');
  const source = file.startsWith('./') ? file.slice(2) : `generated/rspack/${file}`;
  return `meteor://💻app/${source}`;
}

// Use only the default production integration. Custom loaders, output and
// external resolution may need CommonJS or a different chunk layout.
function supportsServerModules(env, ...configs) {
  return env.serverModules === true && env.isBuild && env.isProduction &&
    env.isServer && !env.isClient && !env.isTestLike && !env.isTest &&
    !env.isNative && !env.isDebug && !env.isRun && !env.isAngularEnabled &&
    !env.isBlazeEnabled && !env.isBundleVisualizerEnabled &&
    configs.every(config => !config || Object.keys(config).length === 0);
}

module.exports = { ServerModulesPlugin, sourceURL, supportsServerModules };
