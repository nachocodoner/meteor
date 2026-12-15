import assert from "node:assert/strict";
import files from "../fs/files";
import ImportScanner from "../isobuild/import-scanner";
import { define } from "../tool-testing/selftest";

define("import scanner - combine lazy plugin maps and notice map-only changes", async () => {
  const sourceRoot = files.mkdtemp("plugin-output-");
  async function combine(source) {
    const scanner = new ImportScanner({ sourceRoot, bundleArch: "os", extensions: [".js"] });
    const first = {
      type: "js", sourcePath: "joined.js", data: Buffer.from("first();"),
      sourceMap: Promise.resolve(null),
    };
    const second = {
      type: "js", sourcePath: "joined.js", data: Buffer.from("second();"),
      sourceMap: Promise.resolve({ version: 3, sources: [source], names: [], mappings: "AAAA" }),
    };
    await scanner.addInputFiles([first, second]);
    return first;
  }

  const before = await combine("before.ts");
  assert.equal(before.data.toString(), "first();\n\nsecond();");
  assert.deepEqual(before.sourceMap.sources, ["before.ts"]);
  assert.equal(before.sourceMap.mappings, ";;AAAA");
  const after = await combine("after.ts");
  assert.deepEqual(before.data, after.data);
  assert.deepEqual(after.sourceMap.sources, ["after.ts"]);
  assert.notEqual(before.hash, after.hash);
});
