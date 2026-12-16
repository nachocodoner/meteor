const { createHash } = require('node:crypto');

// Rspack 2.2 can reuse a minimized chunk and its old map when a source
// edit changes only locations. Include the incoming map in the minimizer's
// input, without invalidating the module cache or changing the emitted JS.
class PersistentSourceMapsPlugin {
  apply(compiler) {
    const { cache, devtool, optimization } = compiler.options;
    // At apply time Rspack has not filled in its default minimizers yet.
    // Only the default SWC minimizer is known to discard the comment.
    if (cache?.type !== 'persistent' || optimization.minimizer != null ||
        !['source-map', 'hidden-source-map'].includes(devtool)) return;

    const { Compilation, sources } = compiler.webpack;
    const name = 'PersistentSourceMapsPlugin';
    compiler.hooks.thisCompilation.tap(name, compilation => {
      if (!compiler.options.optimization.minimize) return;
      compilation.hooks.processAssets.tap({
        name, stage: Compilation.PROCESS_ASSETS_STAGE_OPTIMIZE_SIZE - 1,
      }, () => {
        // Do not touch copied assets or unrelated files emitted by plugins.
        const files = new Set();
        for (const chunk of compilation.chunks) {
          for (const file of chunk.files) {
            if (/\.[cm]?js$/.test(file)) files.add(file);
          }
        }
        for (const file of files) {
          const asset = compilation.getAsset(file);
          if (!asset || asset.info.minimized) continue;
          const map = asset.source.map();
          if (!map) continue;
          const key = createHash('sha256').update(JSON.stringify(map)).digest('hex');
          compilation.updateAsset(file, new sources.ConcatSource(asset.source, `\n/* map:${key} */`));
        }
      });
    });
  }
}

module.exports = { PersistentSourceMapsPlugin };
