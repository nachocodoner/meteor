"use strict";

const { EventEmitter } = require("node:events");
const { readFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const vm = require("node:vm");

function startServer(serverFile) {
  const requireFromServer = createRequire(serverFile);
  const packageExports = {};
  let handler;
  let clientKey;

  vm.runInNewContext(readFileSync(serverFile, "utf8"), {
    exports: packageExports,
    Buffer,
    Math,
    console: { error() {} },
    dynamicImportInfo: {
      "web.browser": { dynamicRoot: "/app/web.browser/dynamic" },
      server: { dynamicRoot: "/app/server/dynamic" },
    },
    Package: {
      webapp: {
        WebAppInternals: {
          meteorInternalHandlers: { use(url, fn) { handler = fn; } },
        },
        WebApp: { categorizeRequest: () => ({ arch: "web.browser" }) },
      },
    },
    require(name) {
      switch (name) {
        case "fs":
          return { readFileSync: file => file };
        case "./client.js":
          return { setSecretKey(key) { clientKey = key; } };
        case "./security.js":
          return {};
        case "meteor/meteor":
          return { Meteor: { startup: fn => fn(), isDevelopment: true } };
        case "meteor/inter-process-messaging":
          return { onMessage() {} };
        default:
          return requireFromServer(name);
      }
    },
  });

  async function post(tree, query = {}) {
    const { promise, resolve } = Promise.withResolvers();
    const request = Object.assign(new EventEmitter(), {
      method: "POST",
      headers: {},
      query,
    });
    const response = {
      setHeader() {},
      writeHead(status) { this.status = status; },
      end(body) {
        this.writableEnded = true;
        resolve({ status: this.status, body: body && JSON.parse(body) });
      },
    };
    handler(request, response);
    request.emit("data", Buffer.from(JSON.stringify(tree)));
    request.emit("end");
    return promise;
  }

  return { key: clientKey, post, onBeforeFetch: packageExports.onBeforeFetch };
}

module.exports = { startServer };
