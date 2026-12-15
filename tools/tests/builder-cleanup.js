import assert from "node:assert/strict";
import files from "../fs/files";
import Builder from "../isobuild/builder";
import { define } from "../tool-testing/selftest";

define("builder - in-place cleanup keeps reused outputs and removes stale siblings", async () => {
  const root = files.mkdtemp("builder-cleanup-");
  const outputPath = files.pathJoin(root, "output");
  const first = new Builder({ outputPath });
  await first.init();
  const data = Buffer.from("keep");
  await first.write("app/keep.js", { data });
  await first.write("app/removed/chunk.js", { data });
  await first.write("app/keep.js.map", { data });
  await first.write("app/Rename.js", { data });
  // Reserving a path does not guarantee a file was ever created.
  first.reserve("unused");
  await first.complete();

  const next = new Builder({ outputPath, previousBuilder: first, forceInPlaceBuild: true });
  await next.init();
  assert.ok(next.usePreviousWrite("app/keep.js", first.writtenHashes["app/keep.js"]));
  await next.write("app/rename.js", { data: Buffer.from("new") });
  await next.complete();

  const read = path => files.readFile(files.pathJoin(outputPath, path), "utf8");
  assert.equal(read("app/keep.js"), "keep");
  assert.equal(read("app/rename.js"), "new");
  assert.ok(!files.exists(files.pathJoin(outputPath, "app/removed")));
  assert.ok(!files.exists(files.pathJoin(outputPath, "app/keep.js.map")));
  assert.equal(files.readdir(files.pathJoin(outputPath, "app")).length, 2);
});

if (process.platform !== "win32") define("builder - cleanup never follows a replacement directory link", async () => {
  const root = files.mkdtemp("builder-link-cleanup-");
  const outputPath = files.pathJoin(root, "output");
  const src = files.pathJoin(root, "src");
  files.mkdir_p(src);
  files.writeFile(files.pathJoin(src, "index.js"), "source");
  const first = new Builder({ outputPath });
  await first.init();
  await first.write("modules/index.js", { data: Buffer.from("old") });
  await first.complete();

  const next = new Builder({ outputPath, previousBuilder: first, forceInPlaceBuild: true });
  await next.init();
  await files.rm_recursive(files.pathJoin(outputPath, "modules"));
  await next.copyDirectory({ from: src, to: "modules", symlink: true });
  await next.complete();
  assert.ok(files.lstat(files.pathJoin(outputPath, "modules")).isSymbolicLink());
  assert.equal(files.readFile(files.pathJoin(src, "index.js"), "utf8"), "source");
});
