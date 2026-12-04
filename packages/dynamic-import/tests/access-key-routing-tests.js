"use strict";

const path = require("node:path");
const { startServer } = require("./access-key-test-server.js");

Tinytest.addAsync("dynamic-import - server access key selects server modules", async test => {
  const server = startServer(Assets.absoluteFilePath("server.js"));
  const response = await server.post({ "a.js": 1 }, { key: server.key });

  test.equal(response.status, 200);
  test.equal(response.body, { "a.js": path.join("/app/server/dynamic", "a.js") });
});

Tinytest.addAsync("dynamic-import - requests without a matching server key select browser modules", async test => {
  const serverFile = Assets.absoluteFilePath("server.js");
  const server = startServer(serverFile);
  const otherKey = startServer(serverFile).key;

  for (const [description, query] of [
    ["missing key", {}],
    ["empty key", { key: "" }],
    ["another server's key", { key: otherKey }],
    ["truncated key", { key: server.key.slice(0, -1) }],
    ["array instead of a string", { key: [server.key] }],
  ]) {
    const response = await server.post({ "a.js": 1 }, query);
    test.equal(response, {
      status: 200,
      body: { "a.js": path.join("/app/web.browser/dynamic", "a.js") },
    }, description);
  }
});

Tinytest.addAsync("dynamic-import - before fetch checks the validated batch before serving it", async test => {
  const server = startServer(Assets.absoluteFilePath("server.js"));
  const calls = [];
  const registration = server.onBeforeFetch(async (req, res, { moduleIds, platform }) => {
    await Promise.resolve();
    calls.push({ ids: Array.from(moduleIds), platform });
    res.writeHead(401);
    res.end(JSON.stringify("denied"));
  });

  test.equal((await server.post({ "page.js": 0 })).status, 400);
  const tree = { imports: { "public.js": 1, "staff.js": 1 } };
  test.equal(await server.post(tree), { status: 401, body: "denied" });
  test.equal(calls, [{ ids: ["/imports/public.js", "/imports/staff.js"], platform: "web.browser" }]);
  registration.stop();
  test.equal((await server.post(tree)).status, 200);
});
