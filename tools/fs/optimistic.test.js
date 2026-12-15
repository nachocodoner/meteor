const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Withhold notifications to simulate a rebuild triggered elsewhere in the app.
// Keep the real filesystem, ignore matcher, and optimistic cache in this test.
jest.mock("./safe-watcher", () => ({
  watch: () => ({ close() {} }),
}));

jest.mock("../tool-env/profile", () => ({
  Profile: (_name, fn) => fn,
}));

jest.mock("./files", () => ({
  pathSep: path.sep,
  pathBasename: path.basename,
  pathDirname: path.dirname,
  pathIsAbsolute: path.isAbsolute,
  pathJoin: path.join,
  statOrNull: (filePath) => {
    try {
      return fs.statSync(filePath);
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  },
  lstat: fs.lstatSync,
  readFile: fs.readFileSync,
  readdir: fs.readdirSync,
  dependOnPath: () => {},
  findAppDir: () => null,
}));

const {
  dirtyNodeModulesDirectory,
  optimisticReadMeteorIgnore,
  optimisticReadFileWithHash,
} = require("./optimistic.ts");
const files = require("./files");

let appDir;
let ignorePath;

// Show which files are ignored directly, without negating matcher results.
const ignoredFiles = () => {
  // The source scanner passes the path found in its current directory listing.
  const listedPath = fs.readdirSync(appDir).includes(".meteorignore") ? ignorePath : null;
  const rules = optimisticReadMeteorIgnore(listedPath, "legacy.js", "root.js");
  return ["c.js", "d.js", "legacy.js", "root.js"].filter((file) => rules.ignores(file));
};

beforeEach(() => {
  appDir = fs.mkdtempSync(path.join(os.tmpdir(), "meteor-ignore-cache-"));
  ignorePath = path.join(appDir, ".meteorignore");
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(appDir, { recursive: true, force: true });
});

test("drops deleted .meteorignore rules before its watcher notifications arrive", () => {
  fs.writeFileSync(ignorePath, "c.*");
  expect(ignoredFiles()).toEqual(["c.js", "legacy.js", "root.js"]);

  fs.unlinkSync(ignorePath);
  // Changes elsewhere can start a scan before this file or directory is polled.
  expect(ignoredFiles()).toEqual(["legacy.js", "root.js"]);
});

test("reads newly created .meteorignore files and still observes content edits", () => {
  expect(ignoredFiles()).toEqual(["legacy.js", "root.js"]);

  fs.writeFileSync(ignorePath, "c.*");
  expect(ignoredFiles()).toEqual(["c.js", "legacy.js", "root.js"]);

  fs.writeFileSync(ignorePath, "d.*");
  expect(ignoredFiles()).toEqual(["d.js", "legacy.js", "root.js"]);
});

test("does no ignore-file I/O when the listing contains no .meteorignore", () => {
  const stat = jest.spyOn(files, "statOrNull");
  const read = jest.spyOn(files, "readFile");

  expect(ignoredFiles()).toEqual(["legacy.js", "root.js"]);
  expect(stat).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

test("handles an ignore file deleted after the directory was listed", () => {
  fs.writeFileSync(ignorePath, "c.*");
  expect(ignoredFiles()).toEqual(["c.js", "legacy.js", "root.js"]);

  fs.unlinkSync(ignorePath);
  const rules = optimisticReadMeteorIgnore(ignorePath, "legacy.js", "root.js");
  expect(rules.ignores("c.js")).toBe(false);
  expect(rules.ignores("legacy.js")).toBe(true);
  expect(rules.ignores("root.js")).toBe(true);
});


test("does not reuse a matcher after its environment patterns change", () => {
  const before = optimisticReadMeteorIgnore(null, "user.js", "root.js");
  expect(before.ignores("root.js")).toBe(true);

  const after = optimisticReadMeteorIgnore(null, "other.js", "root.js !root.js");
  expect(after.ignores("root.js")).toBe(false);
  expect(after.ignores("user.js")).toBe(false);
  expect(after.ignores("other.js")).toBe(true);
  expect(before.ignores("root.js")).toBe(true);
});

test("npm source bytes and their hash share one read and invalidate together", () => {
  const { createHash } = require("node:crypto");
  const dir = path.join(appDir, "node_modules");
  const nested = path.join(dir, "a", "node_modules");
  const file = path.join(nested, "b", "index.ts");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const read = jest.spyOn(files, "readFile");

  const edits = [
    [null, "one\r\n"],
    [nested, "two\r\n"],
    [dir, ""],
  ];
  for (const [changed, text] of edits) {
    fs.writeFileSync(file, text);
    if (changed) dirtyNodeModulesDirectory(changed);
    read.mockClear();
    const expected = {
      contents: Buffer.from(text),
      hash: createHash("sha1").update(text).digest("hex"),
    };
    expect(optimisticReadFileWithHash(file)).toEqual(expected);
    expect(optimisticReadFileWithHash(file)).toEqual(expected);
    expect(read).toHaveBeenCalledTimes(1);
  }

  fs.unlinkSync(file);
  dirtyNodeModulesDirectory(dir);
  expect(() => optimisticReadFileWithHash(file)).toThrow(expect.objectContaining({ code: "ENOENT" }));
});
