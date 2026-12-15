const path = require("path");
const { shouldCache, wrapToolCompiler } = require("./tool-runtime-cache");
const root = path.resolve(__dirname, "../..");

// Enable the Reify module runtime: Module.prototype.{link,export,...}.
// The same runtime.js code is used by server code (see boot.js).
require("../static-assets/server/runtime.js")({
  wrapCompiler: shouldCache() ? (compile, version) =>
    wrapToolCompiler(root, compile, version) : undefined,
});
