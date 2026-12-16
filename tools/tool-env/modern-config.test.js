const { normalizeModernConfig, resolveModernConfig } = require('./modern-config');

test('browser and server package selection roll back independently', () => {
  const server = { mode: 'auto', include: ['check'], development: true };
  const browser = { mode: 'shadow', include: ['check'] };
  const select = (rspackPackages, rspackBrowserPackages, transpiler = true) =>
    normalizeModernConfig({ rspackPackages, rspackBrowserPackages, transpiler });
  expect(select(server, browser)).toMatchObject({
    rspackPackages: server, rspackBrowserPackages: browser,
  });
  expect(select(false, browser).rspackPackages).toBeUndefined();
  expect(select(false, browser).rspackBrowserPackages).toEqual(browser);
  expect(select(server, false).rspackPackages).toEqual(server);
  for (const setting of [
    normalizeModernConfig(true), select(server), select(server, false),
    select(server, true), select(server, browser, false), select(server, browser, {}),
  ]) {
    expect(setting.rspackBrowserPackages).toBeUndefined();
  }
});

test('watched packages need their own opt-in and the default modern compiler', () => {
  const saved = process.env.METEOR_MODERN;
  const pilot = { mode: 'auto', include: ['check'] };
  const selected = { rspackPackages: { ...pilot, development: true } };
  try {
    delete process.env.METEOR_MODERN;
    expect(resolveModernConfig(selected).rspackPackages).toEqual(selected.rspackPackages);
    for (const setting of [
      { rspackPackages: pilot },
      { rspackPackages: { ...pilot, development: 'true' } },
      { ...selected, transpiler: false },
      { ...selected, transpiler: { excludePackages: ['check'] } },
    ]) {
      expect(resolveModernConfig(setting).rspackPackages).toEqual(pilot);
    }
    process.env.METEOR_MODERN = '{"rspackPackages":false}';
    expect(resolveModernConfig(selected).rspackPackages).toBeUndefined();
  } finally {
    if (saved === undefined) delete process.env.METEOR_MODERN;
    else process.env.METEOR_MODERN = saved;
  }
});

test('whole-server compilation requires an explicit mode, including on reload', () => {
  const saved = process.env.METEOR_MODERN;
  const selected = { rspackServerTarget: 'auto' };
  try {
    delete process.env.METEOR_MODERN;
    for (const setting of [
      undefined, true, false, {}, { rspackServerTarget: true },
      { rspackServerTarget: 'unknown' }, { ...selected, transpiler: false },
      { rspackServerEntry: 'auto' }, { rspackPackages: { mode: 'auto', include: ['check'] } },
    ]) {
      expect(resolveModernConfig(setting).rspackServerTarget).toBeUndefined();
    }
    expect(resolveModernConfig(selected).rspackServerTarget).toBe('auto');
    process.env.METEOR_MODERN = '{"rspackServerTarget":"shadow"}';
    expect(resolveModernConfig(selected).rspackServerTarget).toBe('shadow');
    for (const forced of ['true', 'false', '{"rspackServerTarget":false}']) {
      process.env.METEOR_MODERN = forced;
      expect(resolveModernConfig(selected).rspackServerTarget).toBeUndefined();
    }
  } finally {
    if (saved === undefined) delete process.env.METEOR_MODERN;
    else process.env.METEOR_MODERN = saved;
  }
});
