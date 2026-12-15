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
  first.reserve("reserved");
  await first.complete();
  // An unexpected directory at a reserved file path is not a stale tree.
  files.mkdir_p(files.pathJoin(outputPath, "reserved"));
  files.writeFile(files.pathJoin(outputPath, "reserved/untracked"), "other");

  const next = new Builder({ outputPath, previousBuilder: first, forceInPlaceBuild: true });
  await next.init();
  assert.ok(next.usePreviousWrite("app/keep.js", first.writtenHashes["app/keep.js"]));
  await next.write("app/rename.js", { data: Buffer.from("new") });
  await next.write("chunks/new.js", { data });
  await next.complete();

  const read = path => files.readFile(files.pathJoin(outputPath, path), "utf8");
  assert.equal(read("app/keep.js"), "keep");
  assert.equal(read("app/rename.js"), "new");
  assert.equal(read("reserved/untracked"), "other");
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

if (process.platform !== "win32") define("builder - directory copies replace old file links without writing through them", async () => {
  const root = files.mkdtemp("builder-copy-link-");
  const outputPath = files.pathJoin(root, "out");
  const from = files.pathJoin(root, "from");
  const target = files.pathJoin(root, "workspace.js");
  files.writeFile(target, "source");
  files.mkdir_p(from);
  files.writeFile(files.pathJoin(from, "index.js"), "copy");
  const first = new Builder({ outputPath });
  await first.init();
  await first.write("app/index.js", { symlink: target });
  await first.complete();

  const next = new Builder({ outputPath, previousBuilder: first, forceInPlaceBuild: true });
  await next.init();
  await next.copyDirectory({ from, to: "app" });
  await next.complete();
  assert.equal(files.readFile(target, "utf8"), "source");
  assert.ok(files.lstat(files.pathJoin(outputPath, "app/index.js")).isFile());
  assert.equal(files.readFile(files.pathJoin(outputPath, "app/index.js"), "utf8"), "copy");
});

if (process.platform !== "win32") define("builder - case-renamed package directories detach previous links", async () => {
  const root = files.mkdtemp("builder-link-case-");
  const outputPath = files.pathJoin(root, "out");
  const from = files.pathJoin(root, "workspace");
  files.mkdir_p(from);
  const first = new Builder({ outputPath });
  await first.init();
  await first.copyDirectory({ from, to: "Package", symlink: true });
  await first.complete();

  const next = new Builder({ outputPath, previousBuilder: first, forceInPlaceBuild: true });
  await next.init();
  await next.write("package/new.js", { data: Buffer.from("new") });
  await next.complete();
  assert.deepEqual(files.readdir(from), []);
  assert.ok(files.lstat(files.pathJoin(outputPath, "package")).isDirectory());
  assert.equal(files.readFile(files.pathJoin(outputPath, "package/new.js"), "utf8"), "new");
});
