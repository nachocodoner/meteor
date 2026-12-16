"use strict";

// Keep the runtime on the original entry point. Build plugins can load
// ./compiler directly without replacing the host's live binding registry.
const compiler = require("./compiler.js");
require("@meteorjs/reify/lib/runtime").enable(module.constructor.prototype);

exports.getDefaultOptions = compiler.getDefaultOptions;
exports.getMinifierOptions = compiler.getMinifierOptions;
exports.getMinimumModernBrowserVersions = compiler.getMinimumModernBrowserVersions;
exports.parse = compiler.parse;
exports.compile = compiler.compile;
exports.minify = compiler.minify;
exports.setCacheDir = compiler.setCacheDir;

exports.runtime = // Legacy name; prefer installRuntime.
exports.installRuntime = function installRuntime() {
  return require("./runtime.js");
};

exports.defineHelpers = function defineHelpers() {
  return require("meteor-babel-helpers");
};
