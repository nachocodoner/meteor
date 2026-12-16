const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const swc = require('@swc/core');

const filename = path.resolve(__dirname, '../../../packages/babel-compiler/babel-compiler.js');
const script = new vm.Script(fs.readFileSync(filename, 'utf8'), { filename });

// Use the package's real per-file dispatch and SWC. Control the two other
// compiler boundaries to distinguish parsing, transformation and retry.
function setup(modern = { transpiler: true }) {
  const parse = jest.fn();
  const compile = jest.fn((code, options) => {
    options.parse(code);
    return { code };
  });
  const babel = jest.fn(() => ({ code: 'babel output', map: {} }));
  const dependencies = {
    json5: JSON,
    '@meteorjs/swc-core': swc,
    '@meteorjs/reify/lib/compiler': { compile },
    '@meteorjs/reify/lib/parsers/acorn': { parse },
  };
  const context = {
    process, SyntaxError,
    Plugin: { getMeteorConfig: () => ({ modern }) },
    Npm: { require: name => dependencies[name] || require(name) },
    Meteor: { isFibersDisabled: true },
    Babel: { getDefaultOptions: () => ({}), compile: babel },
  };
  script.runInNewContext(context);
  const compiler = new context.BabelCompiler();
  const error = jest.fn();
  const run = (source, overrides) => compiler.processOneFileForTarget({
    getSourceHash: () => source,
    getPackageName: () => 'example',
    getPathInPackage: () => 'main.js',
    getFileOptions: () => ({}),
    getArch: () => 'os.linux.x86_64',
    error,
    ...overrides,
  }, source);
  return { run, error, parse, compile, babel, dependencies };
}

test('identical files keep their own SWC source maps across packages and paths', () => {
  const { run } = setup();
  const source = 'module.exports = 42;';
  const first = run(source);
  const second = run(source, { getPackageName: () => 'other' });
  const third = run(source, { getPathInPackage: () => 'copy.js' });

  // The linker also needs to invalidate a cached map when the JS is unchanged.
  expect(new Set([first.hash, second.hash, third.hash]).size).toBe(3);
  expect(run(source).hash).toBe(first.hash);
  for (const [result, path] of [
    [first, 'packages/example/main.js'],
    [second, 'packages/other/main.js'],
    [third, 'packages/example/copy.js'],
  ]) {
    expect(result.sourceMap.sources).toEqual([path]);
    expect(result.sourceMap.file).toBe(path + '.map');
  }
});

test('a plugin can compose a map and resubmit generated JS for the same input', () => {
  const { run } = setup();
  const input = {
    getPathInPackage: () => 'main.coffee',
    getSourceHash: () => 'same-coffee-source',
  };
  const first = run('module.exports = 1;', input);
  // CoffeeScript rewrites this entry before composing its own source map.
  first.sourceMap.sources[0] = '/main.coffee.js';
  const cached = run('module.exports = 1;', input);
  expect(cached.sourceMap.sources).toEqual(['packages/example/main.coffee']);
  const changed = run('module.exports = 2;', input);
  expect(changed.data).toContain('module.exports = 2');
  expect(changed.hash).not.toBe(first.hash);
});

test('cached SWC output respects the top-level await mode', () => {
  const { run, compile } = setup();
  compile.mockImplementation((code, options) => ({
    code: options.topLevelAwait ? 'wrapped' : 'unwrapped',
  }));
  const source = 'export const x = await Promise.resolve(7);';
  expect(run(source, { supportsTopLevelAwait: true }).data).toBe('wrapped');
  expect(run(source, { supportsTopLevelAwait: false }).data).toBe('unwrapped');
});

test('a missing SWC map cannot produce a cache hit on the next build', () => {
  const { run, dependencies, error, babel } = setup();
  dependencies['@meteorjs/swc-core'] = {
    transformSync: jest.fn(swc.transformSync).mockReturnValueOnce({ code: '42;', map: null }),
  };
  expect(run('42;')).toBeNull();
  expect(error).toHaveBeenCalledTimes(1);
  expect(run('42;').sourceMap.sources).toEqual(['packages/example/main.js']);
  expect(babel).not.toHaveBeenCalled();
});

test('unsupported syntax can still select Babel at either parser', () => {
  const { run, parse, error } = setup();
  expect(run('function f() { import x from "x"; return x; }').data).toBe('babel output');
  parse.mockImplementationOnce(() => { throw new SyntaxError('unsupported'); });
  expect(run('export const x = 1;').data).toBe('babel output');
  expect(error).not.toHaveBeenCalled();
});

test('compiler failures do not publish Babel output or force subsequent builds onto Babel', () => {
  const { run, parse, compile, babel, error } = setup();
  const source = 'export const x = 1;';
  for (const [fail, fault] of [
    [parse, Object.assign(new Error('read failed'), { code: 'EIO' })],
    [compile, new SyntaxError('transform failed')],
  ]) {
    fail.mockImplementationOnce(() => { throw fault; });
    expect(run(source)).toBeNull();
    expect(error.mock.lastCall[0]).toBe(fault);
  }
  expect(run(source).data).toContain('export const x');
  expect(babel).not.toHaveBeenCalled();
});

test('an explicitly selected Babel compiler runs once even on failure', () => {
  const { run, babel, error } = setup({ transpiler: false });
  const fault = new Error('plugin failed');
  babel.mockImplementationOnce(() => { throw fault; });
  expect(run('const x = 1;')).toBeNull();
  expect(error.mock.lastCall[0]).toBe(fault);
  expect(babel).toHaveBeenCalledTimes(1);
});

test('a native plugin failure is not an unsupported syntax diagnostic', () => {
  const { run, babel, error, dependencies } = setup();
  const fault = Object.assign(new Error('failed to load wasm plugin'), { code: 'GenericFailure' });
  dependencies['@meteorjs/swc-core'] = { transformSync() { throw fault; } };
  expect(run('const x = 1;')).toBeNull();
  expect(error.mock.lastCall[0]).toBe(fault);
  expect(babel).not.toHaveBeenCalled();
});

test('plain SWC output can skip loading Reify but module syntax and hashbangs still need it', () => {
  const { run, dependencies, error } = setup({ transpiler: true, skipPlainJsReify: true });
  const fault = new Error('compiler missing');
  Object.defineProperty(dependencies, '@meteorjs/reify/lib/compiler', {
    get() { throw fault; },
  });
  const result = run('module.exports = 42;');
  expect(result).not.toBeNull();
  expect(result.data).toContain('module.exports = 42');
  expect(result.sourceMap.sources).toEqual(['packages/example/main.js']);
  expect(error).not.toHaveBeenCalled();

  for (const source of [
    'export let value = 0;',
    'module.exports = () => import("x");',
    'await Promise.resolve();',
    '#!/usr/bin/env node\nmodule.exports = 42;',
  ]) {
    expect(run(source)).toBeNull();
    expect(error.mock.lastCall[0]).toBe(fault);
  }
});
