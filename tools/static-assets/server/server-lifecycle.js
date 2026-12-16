// Shared by boot.js and esm-loader.mjs. This file must also run before
// installing any module hooks, so keep it plain CommonJS.
exports.validPid = function (pid) {
  // Keep the historical support for non-decimal PIDs.
  return !isNaN(+pid);
};

exports.monitorParent = function (parentPid) {
  if (!parentPid) return;
  if (!exports.validPid(parentPid)) {
    console.error("METEOR_PARENT_PID must be a valid process ID.");
    process.exit(1);
  }

  // Like the original boot.js check this detects a dead parent, but not a
  // hung one or a PID that was already reused.
  setInterval(function () {
    try {
      process.kill(parentPid, 0);
    } catch (error) {
      console.error("Parent process is dead! Exiting.");
      process.exit(1);
    }
  }, 3000);
};

exports.waitForDebugger = function (pause) {
  const start = Date.now();
  const waitLimitMinutes = 5;
  const pollIntervalMs = 500;
  const pauseThresholdMs = 50;

  // A debugger statement only pauses after a client has attached. Keep the
  // event loop alive in the meantime, but allow unattended runs to continue.
  return new Promise(resolve => {
    function poll() {
      const before = Date.now();
      if (before - start > waitLimitMinutes * 60 * 1000) {
        console.error(`Debugger did not attach after ${waitLimitMinutes} minutes; continuing.`);
        return resolve();
      }
      pause();
      if (Date.now() - before > pauseThresholdMs) {
        resolve();
      } else {
        setTimeout(poll, pollIntervalMs);
      }
    }
    setTimeout(poll, pollIntervalMs);
  });
};
