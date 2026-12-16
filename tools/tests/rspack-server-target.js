import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { SourceMapConsumer } from 'source-map';
import * as files from '../fs/files';
import * as selftest from '../tool-testing/selftest';
import { randomPort } from '../utils/utils';

selftest.define('Rspack server bridge rejects extra work and maps the handoff', async () => {
  const { compileServerEntry } = require('../isobuild/rspack-server-entry');
  const path = '_build/main-prod/server-meteor.js';
  const build = source => compileServerEntry({ path, data: Buffer.from(source) });
  const load = "var __rspackBundle = require('./server-rspack.js');";
  const wait = 'await Promise.resolve(__rspackBundle);';
  const lazy = "function lazyExternalImports1() { require('meteor/check'); }";
  const source = `${load}\n  ${wait} ${lazy}`;
  for (const edit of [
    `${source}\nstart();`, `${load}\nstart();\n${wait}`,
    source.replace('resolve', 'reject'), source.replace('server-rspack', 'custom'),
    source.replace("'meteor/check'", 'readId()'), source.replace('require(', 'await load('),
    source.replace("require('meteor/check')", 'register()'), source + '{',
  ]) {
    assert.equal(build(edit), null, edit);
  }
  const { data, sourceMap, hash } = build(source);
  assert.ok(data.endsWith(lazy));
  assert.notEqual(build('\n' + source).hash, hash);
  await SourceMapConsumer.with(sourceMap, null, map => {
    assert.equal(map.sourceContentFor(path), source);
    for (const token of ['Package', 'function']) {
      const column = data.split('\n')[1].indexOf(token);
      const original = map.originalPositionFor({ line: 2, column });
      assert.equal(original.source, path);
      assert.equal(original.line, 2);
      assert.equal(original.column, source.split('\n')[1].indexOf(token === 'Package' ? 'await' : token));
    }
  });
});

selftest.define('Rspack server target falls back before processing an unreviewed app', async () => {
  const s = new selftest.Sandbox();
  await s.init();
  await s.createApp('app', 'esm-format-npm-dep');
  s.cd('app');
  // This app has a namespaced package, no Rspack and no installed SWC.
  s.set('METEOR_MODERN', JSON.stringify({ rspackServerTarget: 'auto' }));
  const build = s.run('build', '--format=esm', '--server-only', '--directory', '../out');
  build.waitSecs(180);
  await build.match('[rspackServerTarget] Meteor (unsupported target)');
  await build.expectExit(0);
  const bundle = files.pathJoin(s.home, 'out', 'bundle');
  const server = files.pathJoin(bundle, 'programs', 'server');
  const pkg = files.readJSONOrNull(files.pathJoin(server, 'package.json'));
  const lock = files.readJSONOrNull(files.pathJoin(server, 'npm-shrinkwrap.json'));
  assert.ok(pkg.dependencies['@meteorjs/reify']);
  assert.ok(lock.packages['node_modules/@meteorjs/reify']);
  const port = randomPort();
  const run = new selftest.Run(files.convertToStandardPath(process.execPath), {
    args: [files.convertToOSPath(files.pathJoin(bundle, 'index.mjs'))],
    env: { PORT: String(port), ROOT_URL: `http://localhost:${port}` },
  });
  run.waitSecs(60);
  await run.match('NPM_DEP_OK --x');
  await run.stop();
});

selftest.define('SWC server image preserves live reads, async identity and caller positions', async () => {
  const { compile, emit } = require('../isobuild/server-swc');
  const s = new selftest.Sandbox();
  await s.init();
  s.write('package.json', JSON.stringify({
    private: true, dependencies: { '@swc/core': '1.16.2', install: '0.13.0' },
  }));
  const npm = s.run('npm', '--prefix', files.convertToOSPath(s.home), 'install', '--no-audit');
  npm.waitSecs(120);
  await npm.expectExit(0);
  const app = createRequire(files.convertToOSPath(files.pathJoin(s.home, 'package.json')));
  const swc = app('@swc/core');
  const meteorInstall = app('install').makeInstaller();
  const Package = new (require('../../packages/core-runtime/package-registry').PackageRegistry)();
  const runtime = 'core-runtime';
  const queue = files.readFile(files.pathJoin(
    files.getCurrentToolsDir(), 'packages', runtime, 'load-js-image.js'
  ), 'utf8');

  function image(name, sources) {
    const globals = new Set();
    const modules = Object.entries(sources).map(([path, source], i) => {
      const file = {
        id: `${name}/${path}`, owner: name, eager: i === 0, dependencies: new Map(),
        processor: name === runtime ? null : path.endsWith('.ts') ? 'typescript' : 'ecmascript',
        slot: { inputResource: { data: Buffer.from(source) } },
      };
      compile(file, swc, globals);
      return file;
    });
    const [main, leaf] = modules;
    if (leaf) main.dependencies.set('./state.ts', leaf);
    const result = emit({
      name, globals, files: modules, main, exports: [], imports: {},
      install: name === runtime ? null : { extensions: ['.js', '.ts'] },
    }, new Set(modules), '');
    const code = result.data.toString();
    assert.doesNotMatch(code, /__reifyAsyncModule|_requireAsSync|module\.(?:link|runSetters|wrapAsync)\(/);
    new Function('Package', 'meteorInstall', code)(Package, meteorInstall);
    return { code, map: result.sourceMap };
  }
  image(runtime, { 'load-js-image.js': queue });
  const call = 'export function advance() { step(); return read(); }';
  const { code, map } = image('sample', {
    'main.js': [
      `import { step } from './state.ts';`,
      `export function read() { import { current as value } from './state.ts'; return value; }`,
      'await Promise.resolve();', call,
    ].join('\n'),
    'state.ts': 'export let current: number = 0; await Promise.resolve(); export function step() { ++current; }',
  });
  assert.equal(Package.sample, undefined);
  await Package[runtime].waitUntilAllLoaded();
  const load = meteorInstall({});
  assert.equal(load('/node_modules/meteor/sample/main.js'), Package.sample);
  const state = load('/node_modules/meteor/sample/state.ts');
  assert.equal(Package.sample.read(), 0);
  assert.equal(Package.sample.advance(), 1);
  state.step();
  assert.equal(Package.sample.read(), 2);

  // Match the identifier on both sides of the generated ")(" call boundary.
  const lines = code.split('\n');
  const row = lines.findIndex(line => line.includes('.step)('));
  assert.ok(row >= 0);
  await SourceMapConsumer.with(map, null, consumer => {
    const close = lines[row].indexOf(')(');
    for (const column of [close, close + 1]) {
      const original = consumer.originalPositionFor({ line: row + 1, column });
      assert.equal(original.source, 'meteor://💻app/packages/sample/main.js');
      assert.equal(original.line, 4);
      assert.equal(original.column, call.indexOf('step'));
    }
  });
});
