// The traditional boot chain uses the transpiled debug.ts pause location.
const lifecycle = require("./server-lifecycle.js");
exports.validPid = lifecycle.validPid;
exports.monitorParent = lifecycle.monitorParent;
exports.waitForDebugger = function () {
  return lifecycle.waitForDebugger(require("./debug").pause);
};
