const { resolveModernConfig } = require('../../tool-env/modern-config');
const {
  supportsServerModules,
} = require('../../../npm-packages/meteor-rspack/plugins/ServerModulesPlugin');

test('native output requires a separate application opt-in and respects rollback', () => {
  const saved = process.env.METEOR_MODERN;
  try {
    delete process.env.METEOR_MODERN;
    const config = { rspackServerModules: true };
    expect(resolveModernConfig(config).rspackServerModules).toBe(true);
    for (const setting of [
      true, false, {}, { rspackServerEntry: 'auto' }, { ...config, transpiler: false },
      { rspackServerModules: 'true' }, { rspackServerModules: false },
    ]) {
      expect(resolveModernConfig(setting).rspackServerModules).toBeUndefined();
    }
    process.env.METEOR_MODERN = '{"rspackServerModules":false}';
    expect(resolveModernConfig(config).rspackServerModules).toBeUndefined();
  } finally {
    if (saved === undefined) delete process.env.METEOR_MODERN;
    else process.env.METEOR_MODERN = saved;
  }
});

test('unsupported build modes and custom output keep the conventional server', () => {
  const env = { serverModules: true, isBuild: true, isServer: true, isProduction: true };
  expect(supportsServerModules(env, {}, null)).toBe(true);
  for (const change of [
    { serverModules: false }, { isProduction: false }, { isClient: true, isServer: false },
    { isTestLike: true }, { isDebug: true }, { isRun: true }, { isBlazeEnabled: true },
  ]) {
    expect(supportsServerModules({ ...env, ...change })).toBeFalsy();
  }
  expect(supportsServerModules(env, { externals: ['custom'] }, null)).toBe(false);
  expect(supportsServerModules(env, {}, { plugins: [{}] })).toBe(false);
});
