// The app compiler has already finished when the server's resource slots
// become available. Compile the selected package entries together, without
// importing the app or changing its loaders, aliases or startup order.
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export async function compilePackageTarget(rspack, plans) {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), 'meteor-package-'));
  try {
    const entry = {};
    const paths = new Set();
    for (const { name, inputs, spec } of plans) {
      mkdirSync(join(dir, name));
      for (const [file, input] of inputs) {
        // Only reviewed literal paths, with the bytes from the selected
        // unibuild (which might be a versioned Isopack, not a local package).
        writeFileSync(join(dir, name, file), input.data);
        paths.add(`${name}/${file}`);
      }
      const [main, helper] = inputs.keys();
      if (spec?.group) {
        // Do not import every namespace eagerly: a helper can be required
        // only inside a callback. Each public Meteor path enters the same
        // module cache, including deep imports and circular dependencies.
        const accessors = Array.from(inputs.keys(), (file, i) =>
          `export const load${i} = () => require('./${file}');\n`);
        writeFileSync(join(dir, name, 'entry.js'), accessors.join(''));
        entry[name] = `./${name}/entry.js`;
      } else if (helper) {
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
        context: dir, entry, target: 'node', mode: 'production',
        externals: Object.assign({}, ...plans.map(plan => plan.spec?.externals)),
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
          options: { swcrc: false, jsc: { target: 'es2022' } },
        }] },
        // Each entry must be independently loadable by Meteor's package
        // queue. The reviewed graphs have no shared or split chunks.
        // Numeric IDs can collide across entries. Rspack then assigns them
        // in traversal order, changing the artifact when a neighbor is added.
        optimization: { moduleIds: 'named', minimize: false, splitChunks: false, runtimeChunk: false },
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
