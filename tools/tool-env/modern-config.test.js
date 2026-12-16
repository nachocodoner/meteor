const { resolveModernConfig } = require('./modern-config');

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
