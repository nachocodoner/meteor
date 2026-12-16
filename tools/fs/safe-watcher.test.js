const path = require("node:path").posix;

const mockUnsubscribe = jest.fn(async () => {});
const mockSubscribe = jest.fn(async () => ({ unsubscribe: mockUnsubscribe }));
const mockWatchFile = jest.fn();
const mockUnwatchFile = jest.fn();
let mockIsCheckout = false;
let mockFastWatchPaths = true;

jest.mock(
  "@parcel/watcher",
  () => ({
    __esModule: true,
    default: { subscribe: mockSubscribe },
  }),
  { virtual: true },
);

jest.mock("./safe-watcher-legacy", () => ({
  watch: jest.fn(),
  addWatchRoot: jest.fn(),
  closeAllWatchers: jest.fn(),
}));

jest.mock("../tool-env/profile", () => ({
  Profile: (_name, fn) => fn,
}));

jest.mock("../tool-env/meteor-config", () => ({
  getMeteorConfig: () => ({ modern: { watcher: true, fastWatchPaths: mockFastWatchPaths } }),
}));

jest.mock("./files", () => ({
  statOrNull: (filePath) => ({
    isDirectory: () => !filePath.endsWith(".js"),
  }),
  lstat: () => ({ isSymbolicLink: () => false }),
  toPosixPath: (filePath) => filePath,
  convertToOSPath: (filePath) => filePath,
  pathRelative: path.relative,
  watchFile: mockWatchFile,
  unwatchFile: mockUnwatchFile,
  pathResolve: path.resolve,
  pathDirname: path.dirname,
  pathJoin: path.join,
  getHomeDir: () => "/home/tester",
  getCurrentToolsDir: () => "/checkout",
  inCheckout: () => mockIsCheckout,
}));

const originalWarehouseDir = process.env.METEOR_WAREHOUSE_DIR;

const safeWatcher = require("./safe-watcher.ts");

const flushPromises = () => new Promise((resolve) => setImmediate(resolve));
const activeWatchers = [];

const watch = (filePath, callback = jest.fn()) => {
  const watcher = safeWatcher.watch(filePath, callback);
  activeWatchers.push(watcher);
  return watcher;
};

beforeEach(() => {
  mockIsCheckout = false;
  mockFastWatchPaths = true;
  delete process.env.METEOR_WAREHOUSE_DIR;
  mockSubscribe.mockClear();
  mockUnsubscribe.mockClear();
  mockWatchFile.mockClear();
  mockUnwatchFile.mockClear();
});

afterEach(async () => {
  activeWatchers.splice(0).forEach((watcher) => watcher.close());
  await safeWatcher.closeAllWatchers();
});

afterAll(async () => {
  try {
    await safeWatcher.closeAllWatchers();
  } finally {
    if (originalWarehouseDir === undefined) {
      delete process.env.METEOR_WAREHOUSE_DIR;
    } else {
      process.env.METEOR_WAREHOUSE_DIR = originalWarehouseDir;
    }
  }
});

test("ignores default package warehouse roots and watches app files", async () => {
  const appCallback = jest.fn();
  watch("/home/tester/.meteor/packages/ddp-client/3.3.0/os/client.js");
  watch("/home/tester/.meteor/packages-from-server/example.com/ddp-client/3.3.0/os/client.js");
  watch("/app/imports/main.js", appCallback);

  await flushPromises();

  expect(mockSubscribe).toHaveBeenCalledTimes(1);
  expect(mockSubscribe.mock.calls[0][0]).toBe("/app/imports");
  expect(mockWatchFile).not.toHaveBeenCalled();

  const parcelCallback = mockSubscribe.mock.calls[0][1];
  parcelCallback(null, [{ path: "/app/imports/main.js", type: "update" }]);
  expect(appCallback).toHaveBeenCalledWith("change");
});

test("ignores the checkout warehouse and watches checkout package sources", async () => {
  mockIsCheckout = true;

  watch("/checkout/.meteor/packages/ddp-client/3.3.0/os/client.js");
  watch("/checkout/.meteor/packages-from-server/example.com/ddp-client/3.3.0/os/client.js");
  watch("/checkout/packages/ddp-client/client/client.js");

  await flushPromises();

  expect(mockSubscribe).toHaveBeenCalledTimes(1);
  expect(mockSubscribe.mock.calls[0][0]).toBe("/checkout/packages/ddp-client/client");
  expect(mockWatchFile).not.toHaveBeenCalled();
});

test("a file subscription does not hide directory membership changes", async () => {
  const dir = "/app/config";
  const file = `${dir}/.babelrc`;
  // WatchSet watches the parent of a missing file. Optimistic reads can
  // subscribe to the exact path even before it exists.
  const parent = jest.fn();
  const exact = jest.fn();
  watch(dir, parent);
  watch(file, exact);
  await flushPromises();
  const dispatch = mockSubscribe.mock.calls[0][1];
  dispatch(null, [
    { path: file, type: "create" },
    { path: file, type: "update" },
    { path: file, type: "delete" },
  ]);
  expect(exact.mock.calls).toEqual([["change"], ["change"], ["delete"]]);
  expect(parent.mock.calls).toEqual([["change"], ["change"]]);

  parent.mockClear();
  dispatch(null, [{ path: `${dir}/other.js`, type: "create" }]);
  expect(parent).toHaveBeenCalledTimes(1);
});

test("honors METEOR_WAREHOUSE_DIR and watches local packages", async () => {
  mockIsCheckout = true;
  process.env.METEOR_WAREHOUSE_DIR = "/custom/warehouse";

  watch("/custom/warehouse/packages/ddp-client/3.3.0/os/client.js");
  watch("/custom/warehouse/packages-from-server/example.com/ddp-client/3.3.0/os/client.js");
  watch("/app/packages/local-package/client/client.js");

  await flushPromises();

  expect(mockSubscribe).toHaveBeenCalledTimes(1);
  expect(mockSubscribe.mock.calls[0][0]).toBe("/app/packages/local-package/client");
  expect(mockWatchFile).not.toHaveBeenCalled();
});

test.each([true, false])("warehouse overrides and linked packages (fastWatchPaths: %s)", async fast => {
  mockFastWatchPaths = fast;
  const cwd = `/workspace-${fast}`;
  const npm = `${cwd}/node_modules`;
  const link = `${npm}/linked`;
  const files = require("./files");
  jest.spyOn(process, "cwd").mockReturnValue(cwd);
  jest.spyOn(files, "lstat").mockImplementation(p => ({ isSymbolicLink: () => p === link }));
  try {
    watch(npm);
    watch(`${npm}/plain/index.js`);
    watch(link);
    watch(`${link}/main.js`);
    watch(`${link}-other/main.js`);
    watch(`${cwd}/imports/node_modules/local/main.js`);
    watch(`${cwd}/.meteor/local/modern/main.js`);
    watch("/home/tester/.meteor/packages-local/foo.js");
    process.env.METEOR_WAREHOUSE_DIR = "/cache";
    watch("/cache/packages/a/main.js");
    delete process.env.METEOR_WAREHOUSE_DIR;
    watch("/cache/packages/a/main.js");
    await flushPromises();
    expect(mockWatchFile.mock.calls.map(([p]) => p)).toEqual([link, `${link}/main.js`]);
    expect(mockSubscribe.mock.calls.map(([p]) => p)).toEqual([
      `${cwd}/imports/node_modules/local`,
      `${cwd}/.meteor/local/modern`,
      "/home/tester/.meteor/packages-local",
      "/cache/packages/a",
    ]);
  } finally {
    jest.restoreAllMocks();
  }
});
