"use strict";

// The main test runner already installs the runtime. Exercise the compiler
// in a fresh process, like a plugin with its own copy of this package.
const assert = require("assert");
// Meteor supplies module.resolve before loading Babel.
module.constructor.prototype.resolve = function (id) {
  return module.constructor._resolveFilename(id, this);
};
const originalRequire = module.require;
const compiler = require("../compiler.js");
const source = 'function read() { import { value } from "./state"; return value; }';
const options = compiler.getDefaultOptions({
  nodeMajorVersion: parseInt(process.versions.node, 10)
});
options.filename = "reader.js";
options.sourceMaps = true;
const result = compiler.compile(source, options, false);

assert.ok(result.code.includes(".link("));
assert.ok(result.map.mappings);
assert.deepStrictEqual(result.map.sources, ["reader.js"]);
assert.strictEqual(module.link, undefined);
assert.strictEqual(module.require, originalRequire);

// Explicitly loading the package root still installs the runtime.
const babel = require("../index.js");
assert.strictEqual(typeof module.link, "function");
assert.strictEqual(babel.compile, compiler.compile);
assert.strictEqual(babel.installRuntime, babel.runtime);
