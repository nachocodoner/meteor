// Compile the selected package entries together from Meteor's resource
// slots, without importing the app or changing its loaders or startup order.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function compilePackageTarget(rspack, plans, { browser = false } = {}) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'meteor-package-'));
  try {
    const entry = {};
    const paths = new Set();
    for (const { name, inputs } of plans) {
      mkdirSync(join(dir, name));
      for (const [file, input] of inputs) {
        // Only reviewed literal paths, with the bytes from the selected
        // unibuild (which might be a versioned Isopack, not a local package).
        writeFileSync(join(dir, name, file), input.data);
        paths.add(`${name}/${file}`);
      }
      const [main, helper] = inputs.keys();
      if (helper) {
        writeFileSync(join(dir, name, 'entry.js'),
          `export * as main from './${main}';\nexport * as helper from './${helper}';\n`);
        entry[name] = `./${name}/entry.js`;
      } else {
        // An eager file may use top-level await without any import/export
        // declarations. Select the ESM parser without editing its source.
        writeFileSync(join(dir, name, 'package.json'), '{"type":"module"}');
        entry[name] = `./${name}/${main}`;
      }
    }

    const output = join(dir, 'out');
    const stats = await new Promise((resolve, reject) => {
      rspack({
        context: dir, entry, target: browser ? ['web', 'es2015'] : 'node', mode: 'production',
        devtool: 'hidden-source-map',
        output: {
          path: output, filename: '[name].js',
          library: { type: 'commonjs2' },
          devtoolModuleFilenameTemplate({ resourcePath }) {
            const file = resourcePath.replace(/^\.\//, '');
            return `${paths.has(file) ? 'packages' : 'generated'}/${file}`;
          },
        },
        module: { rules: [{
          test: /\.js$/, loader: 'builtin:swc-loader',
          options: { swcrc: false, jsc: { target: browser ? 'es2015' : 'es2022' } },
        }] },
        // Each entry must be independently loadable by Meteor's package
        // queue. The reviewed graphs have no shared or split chunks.
        optimization: { minimize: false, splitChunks: false, runtimeChunk: false },
      }, (err, result) => err ? reject(err) : resolve(result));
    });
    if (stats.hasErrors()) throw new Error(stats.toString({ all: false, errors: true }));
    return plans.map(({ name }) => ({
      data: readFileSync(join(output, name + '.js'), 'utf8'),
      sourceMap: JSON.parse(readFileSync(join(output, name + '.js.map'), 'utf8')),
    }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
