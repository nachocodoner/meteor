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
  const run = source => compiler.processOneFileForTarget({
    getSourceHash: () => source,
    getPackageName: () => 'example',
    getPathInPackage: () => 'main.js',
    getFileOptions: () => ({}),
    getArch: () => 'os.linux.x86_64',
    error,
  }, source);
  return { run, error, parse, compile, babel, dependencies };
}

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
