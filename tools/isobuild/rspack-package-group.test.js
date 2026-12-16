const { analyzePackageGroup } = require('./rspack-package-group');

// Model the boundary after ImportScanner has resolved the installed modules.
// The ordinary compiler's observed edges are deliberately independent of the
// source text: an injected dependency must keep the original compiler output.
function counter(reader = `function late() { import { read } from "meteor/counter"; return read(); }`) {
  const files = [];
  const resourceSlots = [];
  function add(path, source, imports = []) {
    const file = {
      absModuleId: `/node_modules/meteor/counter/${path}`,
      lazy: !!files.length, sourcePath: path,
      deps: Object.fromEntries(imports.map(id => [id, {}])),
    };
    files.push(file);
    resourceSlots.push({
      sourceProcessor: { isopack: { name: 'ecmascript' } },
      inputResource: { path, data: Buffer.from(source) },
      jsOutputResources: [file],
    });
  }
  add('main.js', `export { read } from "./reader.js";`, ['./reader.js']);
  add('reader.js', `
    import { current } from './barrel.js';
    export function read() { return [current, require('./lazy.js').read()]; }
  `, ['./barrel.js', './lazy.js']);
  add('barrel.js', `export { x as current } from './state.js';`, ['./state.js']);
  add('state.js', `import './reader.js'; export let x = 0; export function step() { ++x; }`, ['./reader.js']);
  add('lazy.js', `import { x } from './state.js'; export function read() { return x; }`, ['./state.js']);
  return new Map([
    ['counter', { mainModule: files[0], files, batch: { useMeteorInstall: true, resourceSlots } }],
    ['consumer', {
      files: [{ sourcePath: 'consumer.js', deps: { 'meteor/counter': {} } }],
      batch: {
        unibuild: { uses: [{ package: 'counter' }] },
        resourceSlots: [{ inputResource: { path: 'consumer.js', data: Buffer.from(reader) } }],
      },
    }],
  ]);
}

test('follows a mutable internal binding through a barrel, cycle and lazy reader', () => {
  const map = counter();
  const group = analyzePackageGroup(map, 'counter');
  expect(group.files.sort()).toEqual(['barrel.js', 'lazy.js', 'main.js', 'reader.js', 'state.js']);
  expect(group.mutable.sort()).toEqual(['barrel.js:current', 'state.js:x']);
  expect(group.readers).toEqual(['consumer']);
  map.get('counter').files[0].deps['./injected.js'] = {};
  expect(analyzePackageGroup(map, 'counter').reason).toMatch(/scanner disagrees/);
});

test('rejects a public alias of a mutable binding and deep legacy readers', () => {
  const map = counter();
  const main = map.get('counter').batch.resourceSlots[0].inputResource;
  main.data = Buffer.from(`export { current as value } from './barrel.js';`);
  map.get('counter').files[0].deps = { './barrel.js': {} };
  expect(analyzePackageGroup(map, 'counter').reason).toMatch(/mutable.*value/);
  const deep = counter();
  deep.get('consumer').files[0].deps['meteor/counter/state'] = {};
  expect(analyzePackageGroup(deep, 'counter').reason).toMatch(/deep reader/);
});

test('keeps unresolved module access on Meteor even if the scanner reports no deep edge', () => {
  const map = counter(`export function late(id) { return require(id); }`);
  expect(analyzePackageGroup(map, 'counter').reason).toMatch(/unresolved reader/);
});
