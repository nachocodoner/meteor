// Shared by bootstrap (before Babel registration), CLI and project reloads.
// Keep this module CommonJS and independent of the tool filesystem wrappers.
const DEFAULT_MODERN = {
  transpiler: true,
  minifier: true,
  webArchOnly: true,
  watcher: true,
  cordova: true,
  fastDependencyCopy: true,
  toolRuntimeCache: true,
  externalServerMaps: true,
  coalesceWatchEvents: true,
  fastWatchPaths: true,
  singlePassNpmSources: true,
};

// Keep the direct API's default (false) distinct from the project default.
const normalizeDefaults = (r = false) => Object.fromEntries(
  Object.entries(DEFAULT_MODERN).map(([k, def]) => [
    k,
    r === true
      ? def
      : r === false || r?.[k] === false
        ? false
        : typeof r?.[k] === 'object'
          ? { ...r[k] }
          : def,
  ]),
);

function packageSelection(pilot) {
  if ((pilot?.mode === 'shadow' || pilot?.mode === 'auto') &&
      Array.isArray(pilot.include) && pilot.include.length &&
      pilot.include.every(name => typeof name === 'string' && name.length)) {
    return { mode: pilot.mode, include: [...new Set(pilot.include)] };
  }
}

function normalizeModernConfig(r = false) {
  const config = normalizeDefaults(r);
  if (r?.skipPlainJsReify === true) config.skipPlainJsReify = true;
  if (config.transpiler === true &&
      (r?.rspackServerTarget === 'shadow' || r?.rspackServerTarget === 'auto')) {
    config.rspackServerTarget = r.rspackServerTarget;
  }
  if (config.transpiler === true && r?.rspackServerModules === true) {
    config.rspackServerModules = true;
  }
  if (r?.rspackServerEntry === 'shadow' || r?.rspackServerEntry === 'auto') {
    config.rspackServerEntry = r.rspackServerEntry;
  }
  const server = packageSelection(r?.rspackPackages);
  if (server) {
    if (r.rspackPackages.development === true && config.transpiler === true) server.development = true;
    config.rspackPackages = server;
  }
  const browser = packageSelection(r?.rspackBrowserPackages);
  if (browser && config.transpiler === true) config.rspackBrowserPackages = browser;
  return config;
}

function resolveModernConfig(configured) {
  const raw = process.env.METEOR_MODERN;
  const forced = raw && raw !== 'undefined' ? JSON.parse(raw) : undefined;
  return normalizeModernConfig(forced ?? configured ?? true);
}

module.exports = { normalizeModernConfig, resolveModernConfig };
