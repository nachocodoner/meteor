import path from 'path';
import fs from 'fs-extra';
import {
  setupMeteorApp,
  runMeteorCommand,
  waitForMeteorOutput,
  killMeteorProcess,
  killProcessByPort,
  cleanupTempDir,
  buildMeteorApp,
  runBuiltApp,
} from './helpers';
import {
  browserInspector,
  checkBreakpoint,
  checkDebugging,
  checkEmittedMap,
  expectOriginal,
  fixtureSource,
  functionMap,
  hasSource,
  sourcePosition,
} from './source-map-helpers';
import { connectInspector, getInspectorWebSocketUrl } from './inspector';

const { linkLocalRspack } = require('./scripts/link-rspack');
const PORT = 3170;
const RSPACK_PORT = 18170;
const INSPECTOR_PORT = 9270;
const fixture = path.join(__dirname, 'apps/source-maps');
const legacyUserAgent =
  'Mozilla/5.0 (Windows NT 6.1; Trident/7.0; rv:11.0) like Gecko';

describe('Regressions / Source Maps /', () => {
  let appDir;
  let meteorProcess;
  let buildOutputDir;
  let builtApp;
  const contexts = [];

  beforeEach(async () => {
    await killProcessByPort([PORT, RSPACK_PORT, INSPECTOR_PORT]);
    ({ tempDir: appDir } = await setupMeteorApp('source-maps', {
      tempDirSegments: ['meteor source maps ü'],
    }));
  });

  afterEach(async () => {
    for (const context of contexts.splice(0)) await context.close();
    if (builtApp) await builtApp.stop();
    await killMeteorProcess(meteorProcess);
    await killProcessByPort([PORT, RSPACK_PORT, INSPECTOR_PORT]);
    if (appDir) await cleanupTempDir(appDir);
    if (buildOutputDir) await cleanupTempDir(buildOutputDir);
    meteorProcess = null;
    builtApp = null;
    buildOutputDir = null;
  });

  async function enableRspack() {
    await runMeteorCommand('add', ['rspack'], appDir, { checkExitCode: true });
    if (process.env.NPM_LINK_RSPACK !== 'false') await linkLocalRspack(appDir);
  }

  async function startApp(args = []) {
    const result = await runMeteorCommand(
      'run',
      ['--port', String(PORT), ...args],
      appDir,
      {
        captureOutput: true,
        env: {
          RSPACK_DEVSERVER_PORT: String(RSPACK_PORT),
          MONGO_URL: 'mongodb://127.0.0.1:27017/unused',
        },
      },
    );
    meteorProcess = result.meteorProcess;
    await waitForMeteorOutput(result.outputLines, '=> App running at', {
      meteorProcess,
    });
    return result.outputLines;
  }

  test('maps browser breakpoints, stepping and exceptions, including lazy code and rebuilds', async () => {
    await enableRspack();
    await startApp();
    const clients = [];
    const eagerPath = 'imports/probe.ts';
    const lazyPath = 'imports/lazy.ts';
    let eager = await fs.readFile(path.join(fixture, eagerPath), 'utf8');
    let lazy = await fs.readFile(path.join(fixture, lazyPath), 'utf8');

    async function checkClient({ page, context, inspector }, initial = true) {
      const eagerMap = await checkDebugging(
        inspector,
        context.request,
        'sourceMapProbe',
        eagerPath,
        eager,
      );
      if (initial)
        expect(await page.evaluate(() => typeof globalThis.sourceMapLazy)).toBe(
          'undefined',
        );
      await page.evaluate(() => sourceMapProbe.loadLazy());
      const lazyMap = await checkDebugging(
        inspector,
        context.request,
        'sourceMapLazy',
        lazyPath,
        lazy,
      );
      if (initial)
        expect(lazyMap.script.scriptId).not.toBe(eagerMap.script.scriptId);
    }

    for (const legacy of [false, true]) {
      const context = await browser.newContext(
        legacy ? { userAgent: legacyUserAgent } : {},
      );
      contexts.push(context);
      const page = await context.newPage();
      const inspector = browserInspector(
        await context.newCDPSession(page),
        context.request,
      );
      await inspector.send('Debugger.enable');
      await page.goto(`http://localhost:${PORT}/`);
      await page.waitForFunction(() => globalThis.sourceMapProbe);
      expect(
        await page.evaluate(() => __meteor_runtime_config__.isModern),
      ).toBe(!legacy);
      const client = { page, context, inspector };
      clients.push(client);
      await checkClient(client);
    }

    // Shift original line numbers so stale maps cannot accidentally pass.
    eager = '\n\n' + eager.replace("'initial'", "'rebuilt'");
    lazy = '\n\n\n' + lazy.replace('input + 3', 'input + 4');
    await fs.writeFile(path.join(appDir, lazyPath), lazy);
    await fs.writeFile(path.join(appDir, eagerPath), eager);
    for (const client of clients) {
      await client.page.waitForFunction(
        () => globalThis.sourceMapProbe?.revision === 'rebuilt',
        null,
        { timeout: 60000 },
      );
      await checkClient(client, false);
      await client.inspector.close();
    }
  }, 600000);

  async function startCheckPackage(selection = false) {
    const pkg = 'packages/check';
    const file = path.join(appDir, pkg, 'match.js');
    await fs.copy(path.resolve(__dirname, '../..', pkg), path.join(appDir, pkg));
    await fs.appendFile(path.join(appDir, '.meteor/packages'), '\ncheck\n');
    const filename = path.join(appDir, 'package.json');
    const config = await fs.readJson(filename);
    config.meteor.modern = { webArchOnly: false, rspackBrowserPackages: selection };
    await fs.writeJson(filename, config);
    await enableRspack();
    await startApp();
    return { file, original: await fs.readFile(file, 'utf8') };
  }

  async function openCheckClient(legacy) {
    const context = await browser.newContext(legacy ? { userAgent: legacyUserAgent } : {});
    contexts.push(context);
    const page = await context.newPage();
    const inspector = browserInspector(await context.newCDPSession(page), context.request);
    await inspector.send('Debugger.enable');
    await page.goto(`http://localhost:${PORT}/`);
    await page.waitForFunction(() => globalThis.sourceMapProbe);
    expect(await page.evaluate(() => __meteor_runtime_config__.isModern)).toBe(!legacy);
    return { page, inspector };
  }

  async function inspectCheck(inspector, contents) {
    const { script, map } = await functionMap(inspector, 'Package.check.check');
    const source = fixtureSource(map, 'packages/check/match.js', contents);
    expect(source).toBe('meteor://💻app/packages/check/match.js');
    await checkBreakpoint(inspector, {
      script, map, source,
      start: sourcePosition(contents, 'currentArgumentChecker.getOrNull'),
      next: sourcePosition(contents, 'if (argChecker)'),
      expression: "Package.check.check('probe', String)",
      async onPause([frame]) {
        const { result } = await inspector.send('Debugger.evaluateOnCallFrame', {
          callFrameId: frame.callFrameId, expression: 'value',
        });
        expect(result.value).toBe('probe');
      },
    });
    const { exceptionDetails } = await inspector.send('Runtime.evaluate', {
      expression: "Package.check.check({x:'bad'}, {x:Number})",
    });
    const [format, caller] = exceptionDetails.stackTrace.callFrames.filter(
      frame => frame.scriptId === script.scriptId,
    );
    expectOriginal(map, format, source, sourcePosition(contents, 'new Match.Error'));
    const call = sourcePosition(contents, 'throw format(result)');
    expectOriginal(map, caller, source, { line: call.line, column: call.column + 'throw '.length });
    const { scriptSource } = await inspector.send('Debugger.getScriptSource', {
      scriptId: script.scriptId,
    });
    return { script, scriptSource };
  }

  test('refreshes watched package maps when the browser script is identical', async () => {
    const { file, original } = await startCheckPackage();
    const clients = [];
    for (const legacy of [false, true]) {
      const { page, inspector } = await openCheckClient(legacy);
      const before = await inspectCheck(inspector, original);
      await page.evaluate(() => { globalThis.oldPackage = true; });
      clients.push({ page, inspector, before });
    }

    const shifted = '\n\n' + original;
    await fs.writeFile(file, shifted);
    for (const { page, inspector, before } of clients) {
      // Do not reload manually: a stale manifest leaves the old program open.
      await page.waitForFunction(
        () => globalThis.sourceMapProbe && !globalThis.oldPackage,
        null, { timeout: 60000 },
      );
      const after = await inspectCheck(inspector, shifted);
      expect(after.scriptSource).toBe(before.scriptSource);
      expect(after.script.url).not.toBe(before.script.url);
      expect(after.script.sourceMapURL).not.toBe(before.script.sourceMapURL);
      await inspector.close();
    }
  }, 600000);

  test('a delegated browser package survives lazy app HMR and falls back on edit', async () => {
    const lazyPath = 'imports/lazy.ts';
    const lazy = await fs.readFile(path.join(appDir, lazyPath), 'utf8') + `
      import { check, Match } from 'meteor/check';
      import { isPlainObject } from 'meteor/check/isPlainObject';
      globalThis.lazyCheck = { check, Match, isPlainObject, probe, fail };
      globalThis.activations = (globalThis.activations || 0) + 1;
      if (import.meta.webpackHot) import.meta.webpackHot.accept();
    `;
    await fs.writeFile(path.join(appDir, lazyPath), lazy);
    const { file, original } = await startCheckPackage({ mode: 'auto', include: ['check'] });
    const { page, inspector } = await openCheckClient(false);
    const before = await inspectCheck(inspector, original);
    expect(before.scriptSource).toContain('__rspack_graph.js');
    for (const target of ['web.browser.legacy', 'server']) {
      const script = path.join(appDir, '.meteor/local/build/programs', target, 'packages/check.js');
      expect(await fs.readFile(script, 'utf8')).not.toContain('__rspack_graph.js');
    }

    expect(await page.evaluate(() => typeof globalThis.lazyCheck)).toBe('undefined');
    await page.evaluate(() => { globalThis.pageState = Package.check.check; });
    async function checkLazy(contents, activations) {
      expect(await page.evaluate(async () => {
        await sourceMapProbe.loadLazy();
        const first = sourceMapLazy;
        await sourceMapProbe.loadLazy();
        const { check, Match, isPlainObject } = lazyCheck;
        return {
          same: first === sourceMapLazy && check === pageState && Match === Package.check.Match &&
            isPlainObject === require('meteor/check/isPlainObject').isPlainObject,
          count: globalThis.activations,
        };
      })).toEqual({ same: true, count: activations });
      await checkDebugging(inspector, null, 'lazyCheck', lazyPath, contents);
    }
    await checkLazy(lazy, 1);
    const changed = '\n\n' + lazy.replace('input + 3', 'input + 4');
    await fs.writeFile(path.join(appDir, lazyPath), changed);
    await page.waitForFunction(() => globalThis.lazyCheck?.probe(5) === 18);
    await checkLazy(changed, 2);

    const shifted = '\n\n' + original;
    await fs.writeFile(file, shifted);
    await page.waitForFunction(() => globalThis.sourceMapProbe && !globalThis.pageState);
    expect((await inspectCheck(inspector, shifted)).scriptSource).not.toContain('__rspack_graph.js');
    await inspector.close();
  }, 600000);

  test.each(['Meteor', 'Meteor with external maps', 'Rspack'])(
    'maps %s server breakpoints, stepping and stack traces to original TypeScript',
    async (bundler) => {
      if (bundler === 'Rspack') await enableRspack();
      const external = bundler === 'Meteor with external maps';
      if (external) {
        const filename = path.join(appDir, 'package.json');
        const pkg = await fs.readJson(filename);
        pkg.meteor.modern = { transpiler: false };
        await fs.writeJson(filename, pkg);
      }
      await startApp([`--inspect=${INSPECTOR_PORT}`]);
      const inspector = await connectInspector(
        await getInspectorWebSocketUrl(INSPECTOR_PORT),
      );
      try {
        await inspector.send('Debugger.enable');
        const contents = await fs.readFile(
          path.join(fixture, 'server/probe.ts'),
          'utf8',
        );
        const { script } = await checkDebugging(
          inspector,
          null,
          'sourceMapProbe',
          'server/probe.ts',
          contents,
          {
            // Babel records the multiply instruction at the end of its left
            // operand; SWC records the beginning. Keep both expectations exact.
            stepToken: bundler === 'Rspack' ? 'adjusted *' : ' * 2',
            // Meteor installs source-map-support; test its mapped stack below.
            checkException: false,
          },
        );
        if (external) {
          expect(script.url).toMatch(/^file:/);
          expect(script.sourceMapURL).toMatch(/^[^/]+\.map$/);
        } else if (bundler === 'Meteor') {
          expect(script.sourceMapURL).toMatch(/^data:/);
        }
        const response = await fetch(
          `http://localhost:${PORT}/source-map-probe`,
        );
        const body = await response.json();
        expect(body.value).toBe(12);
        expect(body.stack).toContain('server/probe.ts:10:9');
      } finally {
        inspector.close();
      }
    },
    300000,
  );

  test('maps installed package breakpoints and stacks across a warm compiler fallback', async () => {
    const pkg = 'packages/force-ssl-common';
    const main = `${pkg}/force_ssl_common.js`;
    const helper = `${pkg}/forwarded.js`;
    // Use a local copy so a source-only edit can disqualify the reviewed
    // package without changing the checkout or clearing the linker cache.
    await fs.copy(path.resolve(__dirname, '../..', pkg), path.join(appDir, pkg));
    await fs.appendFile(path.join(appDir, '.meteor/packages'), '\nforce-ssl-common\n');
    const filename = path.join(appDir, 'package.json');
    const config = await fs.readJson(filename);
    config.meteor.modern = {
      rspackPackages: { mode: 'auto', include: ['force-ssl-common'] },
    };
    await fs.writeJson(filename, config);
    await enableRspack();

    const mainText = await fs.readFile(path.join(appDir, main), 'utf8');
    const caller = sourcePosition(mainText, 'forwarded(req)');
    async function checkPackage(helperText, delegated) {
      ({ buildOutputDir } = await buildMeteorApp(appDir, {
        commandOptions: ['--directory'],
      }));
      builtApp = await runBuiltApp(buildOutputDir, {
        port: PORT,
        mongoUrl: 'mongodb://127.0.0.1:27017/unused',
        env: { NODE_OPTIONS: `--inspect=127.0.0.1:${INSPECTOR_PORT}` },
      });
      const inspector = await connectInspector(
        await getInspectorWebSocketUrl(INSPECTOR_PORT),
      );
      try {
        await inspector.send('Debugger.enable');
        const fn = "Package['force-ssl-common'].isSslConnection";
        const { script, map } = await functionMap(inspector, fn);
        // A silent fallback on the first build would mask broken package maps.
        const { scriptSource } = await inspector.send('Debugger.getScriptSource', {
          scriptId: script.scriptId,
        });
        expect(scriptSource.includes('__rspack_graph.js')).toBe(delegated);
        const source = fixtureSource(map, 'forwarded.js', helperText);
        const entry = fixtureSource(map, 'force_ssl_common.js', mainText);
        expect(source).toBe(`meteor://💻app/${helper}`);
        expect(entry).toBe(`meteor://💻app/${main}`);

        // Leave out connection to trigger a real exception in the helper
        // after inspecting the argument and stepping over the first statement.
        const { result } = await checkBreakpoint(inspector, {
          script,
          map,
          source,
          start: sourcePosition(helperText, 'headers || {}'),
          next: sourcePosition(helperText, 'connection.encrypted'),
          expression: `(() => {
            try { ${fn}({ headers: { probe: 'inspected' } }); }
            catch (error) { return error.stack; }
          })()`,
          async onPause([frame, parent]) {
            expectOriginal(map, parent.location, entry, caller);
            const local = await inspector.send('Debugger.evaluateOnCallFrame', {
              callFrameId: frame.callFrameId,
              expression: 'req.headers.probe',
            });
            expect(local.result.value).toBe('inspected');
          },
        });
        const thrown = sourcePosition(helperText, 'encrypted ?');
        expect(result.value).toContain(
          `${helper}:${thrown.line}:${thrown.column + 1}`,
        );
        expect(result.value).toContain(
          `${main}:${caller.line}:${caller.column + 1}`,
        );
      } finally {
        inspector.close();
      }
    }

    const original = await fs.readFile(path.join(appDir, helper), 'utf8');
    await checkPackage(original, true);
    await builtApp.stop();
    builtApp = null;
    await cleanupTempDir(buildOutputDir);
    buildOutputDir = null;
    const shifted = '\n\n' + original;
    await fs.writeFile(path.join(appDir, helper), shifted);
    await checkPackage(shifted, false);
  }, 600000);

  test('keeps installed package maps and exports distinct in a shared server target', async () => {
    const packages = ['force-ssl-common', 'check'];
    await fs.appendFile(path.join(appDir, '.meteor/packages'), `\n${packages.join('\n')}\n`);
    const filename = path.join(appDir, 'package.json');
    const config = await fs.readJson(filename);
    config.meteor.modern = { rspackPackages: { mode: 'auto', include: packages } };
    await fs.writeJson(filename, config);
    await fs.appendFile(path.join(appDir, 'server/main.ts'), `
      import { check, Match } from 'meteor/check';
      import { isSslConnection } from 'meteor/force-ssl-common';
      globalThis.packageProbe = { check, Match, isSslConnection };
    `);
    await enableRspack();
    ({ buildOutputDir } = await buildMeteorApp(appDir, { commandOptions: ['--directory'] }));
    builtApp = await runBuiltApp(buildOutputDir, {
      port: PORT,
      mongoUrl: 'mongodb://127.0.0.1:27017/unused',
      env: { NODE_OPTIONS: `--inspect=127.0.0.1:${INSPECTOR_PORT}` },
    });
    const inspector = await connectInspector(await getInspectorWebSocketUrl(INSPECTOR_PORT));
    try {
      await inspector.send('Debugger.enable');
      for (const [fn, source] of [
        ['check', 'packages/check/match.js'],
        ['isSslConnection', 'packages/force-ssl-common/force_ssl_common.js'],
      ]) {
        const { script, map } = await functionMap(inspector, `packageProbe.${fn}`);
        const { scriptSource } = await inspector.send('Debugger.getScriptSource', {
          scriptId: script.scriptId,
        });
        expect(scriptSource).toContain('__rspack_graph.js');
        const original = await fs.readFile(path.resolve(__dirname, '../..', source), 'utf8');
        expect(fixtureSource(map, source, original)).toBe(`meteor://💻app/${source}`);
      }
      const { result } = await inspector.send('Runtime.evaluate', {
        expression: `(() => {
          const api = globalThis.packageProbe;
          if (api.check !== check || check !== Package.check.check ||
              api.Match !== Match || Match !== Package.check.Match ||
              api.isSslConnection !== Package['force-ssl-common'].isSslConnection) return false;
          try { api.check({ id: 1 }, null); }
          catch (error) {
            return error instanceof Match.Error && error.sanitizedError instanceof Meteor.Error &&
              error.message.includes('{"id":1}');
          }
          return false;
        })()`,
      });
      expect(result.value).toBe(true);
    } finally {
      inspector.close();
    }
  }, 600000);

  test('a watched package group falls back together and restores its original maps', async () => {
    const packages = ['force-ssl-common', 'check', 'reload-safetybelt'];
    const pkg = 'packages/force-ssl-common';
    const helper = `${pkg}/forwarded.js`;
    await fs.copy(path.resolve(__dirname, '../..', pkg), path.join(appDir, pkg));
    const original = await fs.readFile(path.join(appDir, helper), 'utf8');
    const belt = await fs.readFile(path.resolve(__dirname, '../../packages/reload-safetybelt/safetybelt.js'), 'utf8');
    await fs.appendFile(path.join(appDir, '.meteor/packages'), `\n${packages.join('\n')}\n`);
    const filename = path.join(appDir, 'package.json');
    const config = await fs.readJson(filename);
    config.meteor.modern = {
      rspackPackages: { mode: 'auto', include: packages, development: true },
    };
    await fs.writeJson(filename, config);
    await fs.appendFile(path.join(appDir, 'server/main.ts'), `
      import { check } from 'meteor/check';
      import { isSslConnection } from 'meteor/force-ssl-common';
      globalThis.watchedGroup = {
        check, isSslConnection,
        scripts: Object.values(Package.webapp.WebAppInternals.additionalStaticJs),
      };
    `);
    await enableRspack();
    const lines = await startApp([`--inspect=${INSPECTOR_PORT}`]);
    const sessions = new Set();
    async function observe(contents, delegated, edit) {
      if (edit) {
        const startIndex = lines.length;
        await edit();
        await waitForMeteorOutput(lines, 'Meteor server restarted', { startIndex, meteorProcess });
      }
      const url = await getInspectorWebSocketUrl(INSPECTOR_PORT);
      expect(sessions.has(url)).toBe(false);
      sessions.add(url);
      const inspector = await connectInspector(url);
      try {
        await inspector.send('Debugger.enable');
        const { map } = await functionMap(inspector, 'watchedGroup.isSslConnection');
        expect(fixtureSource(map, helper, contents)).toBe(`meteor://💻app/${helper}`);
        const { result } = await inspector.send('Runtime.evaluate', {
          expression: `(() => {
            if (watchedGroup.check !== Package.check.check ||
                watchedGroup.isSslConnection !== Package['force-ssl-common'].isSslConnection ||
                !watchedGroup.scripts.includes(${JSON.stringify(belt)})) return false;
            try { watchedGroup.isSslConnection({}); }
            catch (error) { return error.stack; }
          })()`,
        });
        const thrown = sourcePosition(contents, 'encrypted ?');
        expect(result.value).toContain(`${helper}:${thrown.line}:${thrown.column + 1}`);
        for (const name of packages) {
          const file = path.join(appDir, '.meteor/local/build/programs/server/packages', `${name}.js`);
          expect((await fs.readFile(file, 'utf8')).includes('__rspack_graph.js')).toBe(delegated);
        }
      } finally {
        inspector.close();
      }
    }

    const shifted = '\n\n' + original;
    const control = path.join(appDir, pkg, '.babelrc');
    await observe(original, true);
    await observe(shifted, false, () => fs.writeFile(path.join(appDir, helper), shifted));
    await observe(original, true, () => fs.writeFile(path.join(appDir, helper), original));
    await observe(original, false, () => fs.writeFile(control, '{}'));
    await observe(original, true, () => fs.unlink(control));
  }, 600000);

  async function checkBuild(
    mode,
    transpiler,
    { keepRspackCache = false } = {},
  ) {
    if (transpiler === 'SWC') {
      const filename = path.join(appDir, 'package.json');
      const pkg = await fs.readJson(filename);
      pkg.meteor.modern = { transpiler: { verbose: true } };
      await fs.writeJson(filename, pkg, { spaces: 2 });
    }
    await enableRspack();
    // --server-only emits the Cordova web program without requiring an SDK.
    // Native debugger/device validation remains a separate acceptance check.
    await fs.appendFile(path.join(appDir, '.meteor/platforms'), 'android\n');
    const firstBuild = await buildMeteorApp(appDir, {
      commandOptions: [
        '--directory',
        '--server-only',
        ...(mode === 'debug' ? ['--debug'] : []),
      ],
    });
    buildOutputDir = firstBuild.buildOutputDir;
    if (transpiler === 'SWC') {
      // A silent fallback to Babel would not exercise SWC map composition.
      expect(
        firstBuild.processResult.outputLines.some((line) =>
          /Used.*SWC.*client-rspack\.js.*web\.browser\.legacy/.test(line),
        ),
      ).toBe(true);
    }

    async function checkBuildMaps() {
      const contents = await fs.readFile(
        path.join(appDir, 'imports/probe.ts'),
        'utf8',
      );
      const programs = path.join(buildOutputDir, 'bundle/programs');
      for (const arch of ['web.browser', 'web.browser.legacy', 'web.cordova']) {
        const programDir = path.join(programs, arch);
        const { manifest } = await fs.readJson(
          path.join(programDir, 'program.json'),
        );
        let checked = 0;
        for (const entry of manifest.filter(
          (entry) => entry.type === 'js' && entry.sourceMap,
        )) {
          const raw = await fs.readJson(path.join(programDir, entry.sourceMap));
          if (hasSource(raw, 'imports/probe.ts')) {
            checkEmittedMap(
              raw,
              await fs.readFile(path.join(programDir, entry.path), 'utf8'),
              'imports/probe.ts',
              contents,
              'source map eager failure',
            );
            checked++;
          }
        }
        // The standard production minifier does not emit maps. Debug builds
        // must preserve the composed Rspack -> Meteor mappings for every target.
        if (mode === 'debug' && checked === 0) {
          throw new Error(`Missing original TypeScript map in ${arch}`);
        }
      }

      // Rspack's hidden production maps still need accurate mappings, even when
      // Meteor's final minifier discards the browser map. Check the generated
      // code alongside each map rather than accepting a self-consistent map.
      const maps = [];
      async function collectMaps(dir) {
        for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
          const filename = path.join(dir, entry.name);
          if (entry.isDirectory()) await collectMaps(filename);
          else if (entry.name.endsWith('.map')) maps.push(filename);
        }
      }
      await collectMaps(path.join(appDir, '_build'));
      await collectMaps(path.join(appDir, 'public/build-chunks'));
      const hiddenChecked = { eager: 0, lazy: 0, server: 0 };
      for (const filename of maps) {
        const raw = await fs.readJson(filename);
        for (const [kind, sourcePath] of [
          ['eager', 'imports/probe.ts'],
          ['lazy', 'imports/lazy.ts'],
          ['server', 'server/probe.ts'],
        ]) {
          if (hasSource(raw, sourcePath)) {
            checkEmittedMap(
              raw,
              await fs.readFile(filename.slice(0, -4), 'utf8'),
              sourcePath,
              await fs.readFile(path.join(appDir, sourcePath), 'utf8'),
              `source map ${kind} failure`,
            );
            hiddenChecked[kind]++;
          }
        }
      }
      expect(hiddenChecked.eager).toBeGreaterThan(0);
      expect(hiddenChecked.lazy).toBeGreaterThan(0);
      expect(hiddenChecked.server).toBeGreaterThan(0);
    }

    await checkBuildMaps();
    if (mode === 'debug') {
      // Change only source locations: Rspack emits identical JavaScript,
      // so a cache keyed only by that JavaScript would retain a stale map.
      const generatedPath = path.join(
        appDir,
        '_build/main-prod/client-rspack.js',
      );
      const before = await fs.readFile(generatedPath, 'utf8');
      const originalPath = path.join(appDir, 'imports/probe.ts');
      await fs.writeFile(
        originalPath,
        '\n\n' + (await fs.readFile(originalPath, 'utf8')),
      );
      const cache = path.join(appDir, 'node_modules/.cache/rspack');
      const serverPath = path.join(appDir, '_build/main-prod/server-rspack.js');
      let serverBefore;
      if (keepRspackCache) {
        expect(await fs.pathExists(cache)).toBe(true);
        serverBefore = await fs.readFile(serverPath, 'utf8');
        // Move the server message checked by checkEmittedMap, keeping the
        // Error constructor (and its installed stack trace) on the same line.
        const probe = path.join(appDir, 'server/probe.ts');
        const source = await fs.readFile(probe, 'utf8');
        const shifted = source.replace('new Error(', 'new Error(\n\n    ');
        expect(shifted).not.toBe(source);
        await fs.writeFile(probe, shifted);
      } else {
        // Isolate Meteor's compiler and linker caches in the other cases.
        await fs.remove(cache);
      }
      await cleanupTempDir(buildOutputDir);
      ({ buildOutputDir } = await buildMeteorApp(appDir, {
        commandOptions: ['--directory', '--server-only', '--debug'],
      }));
      expect(await fs.readFile(generatedPath, 'utf8')).toBe(before);
      if (keepRspackCache) {
        expect(await fs.readFile(serverPath, 'utf8')).toBe(serverBefore);
      }
      // Identical JavaScript must now map to the shifted original lines and
      // embed the updated source contents, even with Meteor's caches still warm.
      await checkBuildMaps();
    }

    builtApp = await runBuiltApp(buildOutputDir, {
      port: PORT,
      mongoUrl: 'mongodb://127.0.0.1:27017/unused',
    });
    const response = await fetch(`http://localhost:${PORT}/source-map-probe`);
    // Rspack minifies the constructor to Error(...), mapped to the identifier
    // at column 13 rather than the original `new` at column 9.
    expect((await response.json()).stack).toContain('server/probe.ts:10:13');
    for (const legacy of [false, true]) {
      const context = await browser.newContext(
        legacy ? { userAgent: legacyUserAgent } : {},
      );
      contexts.push(context);
      const page = await context.newPage();
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(`http://localhost:${PORT}/`);
      try {
        await page.waitForFunction(() => globalThis.sourceMapProbe);
      } catch (error) {
        throw new Error(
          `${legacy ? 'Legacy' : 'Modern'} browser failed to start: ${errors.join('\n')}`,
          { cause: error },
        );
      }
      expect(
        await page.evaluate(() => __meteor_runtime_config__.isModern),
      ).toBe(!legacy);
      expect(await page.evaluate(() => sourceMapProbe.probe(5))).toBe(12);
      await page.evaluate(() => sourceMapProbe.loadLazy());
      expect(await page.evaluate(() => sourceMapLazy.probe(5))).toBe(16);
    }
  }

  test.each([
    ['debug', 'Babel'],
    ['debug', 'SWC'],
    ['production', 'Babel'],
  ])(
    '%s build preserves emitted mappings for modern, legacy and Cordova clients with %s',
    (mode, transpiler) => checkBuild(mode, transpiler),
    600000,
  );

  test(
    'updates source locations with a warm Rspack persistent cache',
    () => checkBuild('debug', 'Babel', { keepRspackCache: true }),
    600000,
  );
});
