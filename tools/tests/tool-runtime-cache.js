import { execFileSync } from "node:child_process";
import files from "../fs/files";
import Builder from "../isobuild/builder";
import { define } from "../tool-testing/selftest";

define("tool runtime - only retry syntax errors from the parser", () => {
  // The runtime installs process-wide Node hooks. Test a real require in
  // isolation, including the side effect that a failed compile must prevent.
  const cwd = files.convertToOSPath(files.mkdtemp("runtime-parser-"));
  execFileSync(process.execPath, ["-e", `
    const assert = require("node:assert/strict");
    const req = require("node:module").createRequire(process.argv[1]);
    const compiler = req("@meteorjs/reify/lib/compiler");
    const acorn = req("@meteorjs/reify/lib/parsers/acorn");
    const io = Object.assign(new Error("parser read failed"), { code: "EIO" });
    const transform = new SyntaxError("transform failed");
    const sourceFile = "export const value = ++globalThis.runs;";
    require("node:fs").writeFileSync("entry.js", sourceFile);
    let failure, attempts;
    const compile = compiler.compile;
    compiler.compile = (source, options) => {
      if (source === sourceFile && ++attempts === 1 && failure === transform) throw transform;
      return compile(source, options);
    };
    const parse = acorn.parse;
    acorn.parse = source => {
      if (source !== sourceFile) return parse(source);
      if (failure === io) throw io;
      throw new SyntaxError("unsupported syntax");
    };
    require(process.argv[1])();
    globalThis.runs = 0;
    for (failure of [io, transform, null]) {
      attempts = 0;
      if (failure) {
        assert.throws(() => require("./entry"), e => e === failure);
        assert.equal(globalThis.runs, 0);
      } else {
        assert.equal(require("./entry").value, 1);
      }
      assert.equal(attempts, 1);
    }
  `, require.resolve("../static-assets/server/runtime.js")], {
    cwd, env: { ...process.env, NODE_OPTIONS: "" },
  });
});

define("tool runtime cache - packaged bootstrap can load modern options", async () => {
  // The published tool transpiles even the files loaded before install-babel.
  // Exercise that output in a fresh process with no module.link installed yet.
  const outputPath = files.pathJoin(files.mkdtemp("tool-bootstrap-"), "tool");
  const builder = new Builder({ outputPath });
  await builder.init();
  await builder.copyTranspiledModules([
    "tools/tool-env/install-babel.js",
    "tools/tool-env/install-reify.js",
    "tools/tool-env/install-runtime.js",
    "tools/tool-env/source-map-retriever-stack.js",
    "tools/tool-env/modern-config.js",
    "tools/tool-env/tool-runtime-cache.js",
    "tools/static-assets/server/runtime.js",
    "tools/cli/dev-bundle.js",
    "tools/cli/dev-bundle-links.js",
    "tools/cli/convert-to-os-path.js",
  ], { sourceRootDir: files.getCurrentToolsDir(), needToTranspile: true });
  await builder.complete();

  const env = {
    ...process.env,
    METEOR_MODERN: '{"transpiler":{"excludeApp":true}}',
    NODE_PATH: files.convertToOSPath(files.pathJoin(files.getDevBundle(), "lib/node_modules")),
  };
  delete env.METEOR_TOOL_ENABLE_REIFY_RUNTIME_CACHE;
  delete env.NODE_OPTIONS;
  execFileSync(process.execPath, ["-e", `
    const assert = require("node:assert/strict");
    require("./tools/tool-env/install-babel");
    const { resolveModernConfig } = require("./tools/tool-env/modern-config");
    assert.deepEqual(resolveModernConfig().transpiler, { excludeApp: true });
    assert.equal(require("./tools/tool-env/tool-runtime-cache").shouldCache(), true);
  `], { cwd: files.convertToOSPath(outputPath), env });
});
