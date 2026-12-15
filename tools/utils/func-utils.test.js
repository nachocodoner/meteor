const { coalesce } = require("./func-utils.ts");

beforeEach(() => jest.useFakeTimers());
afterEach(() => jest.useRealTimers());

test("coalesces a burst at the first deadline and accepts subsequent changes", async () => {
  const check = jest.fn();
  const notify = coalesce(100, check);
  notify();
  await jest.advanceTimersByTimeAsync(80);
  notify();
  notify();
  expect(check).not.toHaveBeenCalled();
  await jest.advanceTimersByTimeAsync(20);
  expect(check).toHaveBeenCalledTimes(1);

  notify();
  await jest.advanceTimersByTimeAsync(100);
  expect(check).toHaveBeenCalledTimes(2);
});

test("changes during inspection request one follow-up, independently per path", async () => {
  const check = jest.fn().mockImplementationOnce(() => {
    notify();
    notify();
  });
  const notify = coalesce(100, check);
  const other = jest.fn();
  coalesce(100, other)();
  notify();
  await jest.advanceTimersByTimeAsync(100);
  expect(check).toHaveBeenCalledTimes(2);
  expect(other).toHaveBeenCalledTimes(1);
});

test("the legacy watcher can still schedule separate inspections", async () => {
  const check = jest.fn();
  const notify = coalesce(100, check, undefined, false);
  notify();
  notify();
  await jest.advanceTimersByTimeAsync(100);
  expect(check).toHaveBeenCalledTimes(2);
});
