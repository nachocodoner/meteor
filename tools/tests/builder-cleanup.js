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
  await first.write("Chunks/old.js", { data });
  // Reserving a path does not guarantee a file was ever created.
  first.reserve("unused");
  await first.complete();

  const next = new Builder({ outputPath, previousBuilder: first, forceInPlaceBuild: true });
  await next.init();
  assert.ok(next.usePreviousWrite("app/keep.js", first.writtenHashes["app/keep.js"]));
  await next.write("app/rename.js", { data: Buffer.from("new") });
  await next.write("chunks/new.js", { data });
  await next.complete();

  const read = path => files.readFile(files.pathJoin(outputPath, path), "utf8");
  assert.equal(read("app/keep.js"), "keep");
  assert.equal(read("app/rename.js"), "new");
  assert.ok(!files.exists(files.pathJoin(outputPath, "app/removed")));
  assert.ok(!files.exists(files.pathJoin(outputPath, "app/keep.js.map")));
  assert.equal(files.readdir(files.pathJoin(outputPath, "app")).length, 2);
  assert.deepEqual(files.readdir(files.pathJoin(outputPath, "chunks")), ["new.js"]);
  assert.ok(!files.exists(files.pathJoin(outputPath, "Chunks/old.js")));
});

define("builder - in-place updates can change files to directories and back", async () => {
  const outputPath = files.pathJoin(files.mkdtemp("builder-types-"), "out");
  const first = new Builder({ outputPath });
  const data = Buffer.from("data");
  await first.init();
  await first.write("assets/was-a-file", { data });
  await first.write("assets/reserved", { data });
  first.reserve("assets/unused");
  await first.complete();

  const next = new Builder({ outputPath, previousBuilder: first, forceInPlaceBuild: true });
  await next.init();
  await next.write("assets/was-a-file/child", { data });
  next.reserve("assets/reserved/child");
  next.reserve("assets/unused/child");
  await next.complete();
  assert.equal(files.readFile(files.pathJoin(outputPath, "assets/was-a-file/child"), "utf8"), "data");
  assert.ok(files.stat(files.pathJoin(outputPath, "assets/reserved")).isDirectory());

  const last = new Builder({ outputPath, previousBuilder: next, forceInPlaceBuild: true });
  await last.init();
  await last.write("assets/was-a-file", { data });
  await last.complete();
  assert.equal(files.readFile(files.pathJoin(outputPath, "assets/was-a-file"), "utf8"), "data");
  // The directory-to-file writer disposes of a renamed scratch tree asynchronously.
  for (const name of ["reserved", "unused"]) {
    assert.ok(!files.exists(files.pathJoin(outputPath, "assets", name)));
  }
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
  await next.copyDirectory({ from: src, to: "modules", symlink: true });
  await next.complete();
  assert.ok(files.lstat(files.pathJoin(outputPath, "modules")).isSymbolicLink());
  assert.equal(files.readFile(files.pathJoin(src, "index.js"), "utf8"), "source");

  const last = new Builder({ outputPath, previousBuilder: next, forceInPlaceBuild: true });
  await last.init();
  await last.write("modules/index.js", { data: Buffer.from("new") });
  await last.complete();
  assert.ok(files.lstat(files.pathJoin(outputPath, "modules")).isDirectory());
  assert.equal(files.readFile(files.pathJoin(outputPath, "modules/index.js"), "utf8"), "new");
  assert.equal(files.readFile(files.pathJoin(src, "index.js"), "utf8"), "source");
});
