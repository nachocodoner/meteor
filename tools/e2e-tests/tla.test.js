import fs from 'fs-extra';
import path from 'node:path';
import execa from 'execa';
import {
  buildMeteorApp,
  cleanupTempDir,
  killMeteorProcess,
  killProcessByPort,
  restoreFiles,
  runMeteorApp,
  runMeteorCommand,
  runMeteorTests,
  setupMeteorApp,
  snapshotFiles,
  waitForMeteorOutput,
} from './helpers';
import { connectInspector, getInspectorWebSocketUrl } from './inspector';
import { checkDebugging, sourcePosition } from './source-map-helpers';

const { linkLocalRspack } = require('./scripts/link-rspack');

describe('Regressions / tla /', () => {
  const port = 3145;
  const inspectorPort = 9275;
  const queueEnv = {
    METEOR_MODERN: JSON.stringify({ rspackServerEntry: 'auto' }),
    MONGO_URL: 'mongodb://127.0.0.1:27017/unused',
  };
  let tempDir;
  let meteorProcess;

  beforeAll(async () => {
    ({ tempDir } = await setupMeteorApp('tla', {
      tempDirSegments: ['private'],
    }));
    expect(tempDir.split(/[\\/]/)).toContain('private');
    await linkLocalRspack(tempDir);
  });

  afterAll(async () => {
    await killProcessByPort(port);
    await cleanupTempDir(tempDir);
  });

  beforeEach(async () => {
    await killProcessByPort(port);
  });

  afterEach(async () => {
    await killMeteorProcess(meteorProcess);
    meteorProcess = null;
  });

  test('"meteor run" waits for server TLA dependencies', async () => {
    const result = await runMeteorApp(tempDir, port, {
      waitForOutput: '[tla] startup hook ran',
      skipWaitOn: true,
    });
    meteorProcess = result.meteorProcess;

    const output = result.outputLines.join('\n');
    const settledIndex = output.indexOf('[tla] async-dep settled');
    const mainIndex = output.indexOf('[tla] server main loaded: ready');
    const startupIndex = output.indexOf('[tla] startup hook ran');

    expect(settledIndex).toBeGreaterThanOrEqual(0);
    expect(mainIndex).toBeGreaterThan(settledIndex);
    expect(startupIndex).toBeGreaterThan(mainIndex);
  });

  test('the development queue waits for the rebuilt server and respects compiler overrides', async () => {
    const dep = path.join(tempDir, 'server/async-dep.js');
    const babelrc = path.join(tempDir, '.babelrc');
    const files = await snapshotFiles(tempDir, ['server/async-dep.js', '.babelrc']);
    const linked = () => fs.readFile(
      path.join(tempDir, '.meteor/local/build/programs/server/app/app.js'), 'utf8',
    );
    const inspect = async (contents) => {
      const url = await getInspectorWebSocketUrl(inspectorPort);
      const inspector = await connectInspector(url);
      try {
        await inspector.send('Debugger.enable');
        const { script } = await checkDebugging(
          inspector, null, 'queueProbe', 'server/async-dep.js', contents,
          { checkException: false },
        );
        expect(script.url).toMatch(/\/main-dev\/server-rspack\.cjs$/);
        // Node supplies the mapped stack in the exception description.
        const { exceptionDetails } = await inspector.send('Runtime.evaluate', {
          expression: 'queueProbe.fail()',
        });
        const { line, column } = sourcePosition(contents, 'new Error');
        expect(exceptionDetails.exception.description).toContain(
          `async-dep.js:${line}:${column + 1}`,
        );
        return url;
      } finally {
        inspector.close();
      }
    };
    const source = files.get(dep).content + `
      globalThis.queueProbe = {
        probe(input) {
          const adjusted = input + 1;
          const doubled = adjusted * 2;
          return doubled;
        },
        fail() { throw new Error('queue failure'); }
      };
    `;
    try {
      await fs.writeFile(dep, source);
      const result = await runMeteorApp(tempDir, port, {
        commandOptions: [`--inspect=${inspectorPort}`],
        env: queueEnv,
        waitForOutput: '=> App running at',
        skipWaitOn: true,
      });
      meteorProcess = result.meteorProcess;
      const { outputLines } = result;
      const checkOrder = (from, value) => {
        const output = outputLines.slice(from).join('\n');
        expect(output.match(/\[tla\] async-dep top-level/g)).toHaveLength(1);
        expect(output).toMatch(new RegExp(
          `async-dep settled[\\s\\S]+server main loaded: ${value}[\\s\\S]+startup hook ran`,
        ));
      };
      checkOrder(0, 'ready');
      expect(await linked()).toContain('._awaitModule(');
      const initialInspector = await inspect(source);
      const startIndex = outputLines.length;
      const edited = '\n\n' + source.replace("'ready'", "'rebuilt'");
      await fs.writeFile(dep, edited);
      await waitForMeteorOutput(outputLines, '[tla] startup hook ran', { startIndex, meteorProcess });
      checkOrder(startIndex, 'rebuilt');
      expect(await linked()).toContain('._awaitModule(');
      expect(await inspect(edited)).not.toBe(initialInspector);

      // Changing only the compiler contract must retire the cached handoff.
      const override = outputLines.length;
      await fs.writeFile(babelrc, '{}');
      await waitForMeteorOutput(outputLines, '[tla] startup hook ran', {
        startIndex: override, meteorProcess,
      });
      checkOrder(override, 'rebuilt');
      const fallback = await linked();
      expect(fallback).toContain('module.wrapAsync(');
      expect(fallback).not.toContain('._awaitModule(');
    } finally {
      await killMeteorProcess(meteorProcess);
      meteorProcess = null;
      await restoreFiles(files);
    }
  });

  test('the development queue reports a rejected dependency once without running startup', async () => {
    const dep = path.join(tempDir, 'server/async-dep.js');
    const original = await fs.readFile(dep, 'utf8');
    try {
      await fs.writeFile(dep, original.replace(
        "console.log('[tla] async-dep settled');", "throw new Error('dependency failed');",
      ));
      const result = await runMeteorCommand('run', ['--once', '--port', String(port)], tempDir, {
        captureOutput: true,
        env: queueEnv,
        execaOptions: { reject: false, timeout: 120000 },
      });
      meteorProcess = result.meteorProcess;
      const { exitCode, stdout, stderr } = await meteorProcess;
      expect(exitCode).toBe(1);
      expect(stdout).toContain('[rspackServerEntry] queued development server bundle');
      expect(stdout.match(/async-dep top-level/g)).toHaveLength(1);
      expect(stdout).not.toMatch(/server main loaded|startup hook ran/);
      expect(stderr).toMatch(/Error: dependency failed[\s\S]+async-dep\.js:7:7/);
    } finally {
      await fs.writeFile(dep, original);
    }
  });

  test('"meteor test --full-app --once" runs tests below a private path segment', async () => {
    const result = await runMeteorTests(tempDir, port, {
      commandOptions: ['--full-app', '--once'],
      checkTestResults: true,
      testClient: false,
    });
    meteorProcess = result.meteorProcess;

    const output = result.outputLines.join('\n');
    expect(output).toContain('[tla] async-dep settled');
    expect(output).toContain('[tla] app test loaded');
    expect(output).toMatch(/\b1 passing\b/);
    expect(output).not.toMatch(/\b0 passing\b/);
    expect(output).not.toContain(
      'ReferenceError: __rspackBundle is not defined',
    );
  });

  test('the production queue waits for the Rspack entry and propagates rejection once', async () => {
    const file = path.join(tempDir, 'server/main.js');
    const original = await fs.readFile(file, 'utf8');
    let buildOutputDir;
    try {
      await fs.appendFile(file, `
        Meteor.startup(() => process.exit(0));
        await Promise.resolve();
        if (process.env.REJECT_ENTRY) throw new Error('entry failed');
      `);
      ({ buildOutputDir } = await buildMeteorApp(tempDir, {
        commandOptions: ['--directory', '--server-only'],
        env: { METEOR_MODERN: JSON.stringify({ rspackServerEntry: 'auto' }) },
      }));
      const cwd = path.join(buildOutputDir, 'bundle');
      const server = path.join(cwd, 'programs/server');
      const script = await fs.readFile(path.join(server, 'app/app.js'), 'utf8');
      expect(script).toContain('._awaitModule(');
      expect(script).not.toContain('module.wrapAsync(');
      await execa('npm', ['--prefix', server, 'install'], { cwd: server });
      const start = reject => execa(process.execPath, ['main.js'], {
        cwd, timeout: 30000, reject: false,
        env: { PORT: String(port), ROOT_URL: `http://localhost:${port}`, REJECT_ENTRY: reject },
      });
      const ok = await start('');
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout).toMatch(/async-dep settled[\s\S]+server main loaded: ready[\s\S]+startup hook ran/);
      const failed = await start('1');
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr).toContain('Error: entry failed');
      expect(failed.stdout.match(/async-dep top-level/g)).toHaveLength(1);
      expect(failed.stdout).not.toContain('startup hook ran');
    } finally {
      await fs.writeFile(file, original);
      if (buildOutputDir) await cleanupTempDir(buildOutputDir);
    }
  });

  test('installed native chunks retain Meteor scope and fail once at the original source', async () => {
    const main = path.join(tempDir, 'server/main.js');
    const dep = path.join(tempDir, 'server/async-dep.js');
    const lazy = path.join(tempDir, 'server/lazy.js');
    const asset = path.join(tempDir, 'private/owner.txt');
    const snapshot = await snapshotFiles(tempDir, [
      'server/main.js', 'server/async-dep.js', 'server/lazy.js', 'private/owner.txt',
    ]);
    let buildOutputDir;
    const build = async () => {
      ({ buildOutputDir } = await buildMeteorApp(tempDir, {
        commandOptions: ['--directory', '--server-only', '--format=esm'],
        env: { METEOR_MODERN: JSON.stringify({ rspackServerModules: true }) },
      }));
      const cwd = path.join(buildOutputDir, 'bundle');
      const server = path.join(cwd, 'programs/server');
      const { load } = await fs.readJson(path.join(server, 'program.json'));
      const { assets } = load.find(item => item.path === 'app/app.js');
      const maps = Object.keys(assets).filter(name => name.endsWith('.mjs.map'));
      const sources = new Map();
      for (const name of maps) {
        const map = await fs.readJson(path.join(server, assets[name]));
        map.sources.forEach((source, i) => sources.set(source, map.sourcesContent[i]));
      }
      expect(sources.get('meteor://💻app/server/async-dep.js')).toBe(await fs.readFile(dep, 'utf8'));
      expect(sources.get('meteor://💻app/server/lazy.js')).toBe(await fs.readFile(lazy, 'utf8'));
      return { cwd, server };
    };
    try {
      await fs.outputFile(asset, 'application');
      await fs.writeFile(lazy, [
        "import { Meteor } from 'meteor/meteor';",
        "console.log('lazy evaluation');",
        "const owner = await Assets.getTextAsync('owner.txt');",
        "if (process.env.REJECT_LAZY) throw new Error('lazy failure');",
        "export const result = [owner, Meteor === Package.meteor.Meteor, Npm.require('node:path').basename('/a/b')];",
      ].join('\n'));
      await fs.appendFile(main, `
        Meteor.startup(async () => {
          console.log('request lazy module');
          const first = await import('./lazy');
          const second = await import('./lazy');
          console.log('lazy result', JSON.stringify([...first.result, first === second]));
          process.exit(0);
        });
      `);
      await build();
      await cleanupTempDir(buildOutputDir);
      buildOutputDir = null;
      // The edit leaves minified JS unchanged. A cache hit must not return
      // the previous source positions or text with it.
      await fs.writeFile(dep, '\n\n' + snapshot.get(dep).content);
      const { cwd, server } = await build();
      await execa('npm', ['--prefix', server, 'install'], { cwd: server });
      // Observe actual imports. An eager bundle can also defer evaluating
      // the lazy body until startup, but it never asks Node for a chunk.
      const hook = `import { registerHooks } from 'node:module';
        registerHooks({ load(url, context, next) {
          const result = next(url, context);
          if (url.includes('/build-chunks/') && url.endsWith('.mjs')) {
            console.log('loaded native', result.format);
          }
          return result;
        }});`;
      const start = reject => execa(process.execPath, [
        '--import=data:text/javascript,' + encodeURIComponent(hook), 'index.mjs',
      ], {
        cwd, timeout: 30000, reject: false,
        env: { PORT: String(port), ROOT_URL: `http://localhost:${port}`, REJECT_LAZY: reject },
      });
      const ok = await start('');
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout).toMatch(/async-dep settled[\s\S]+server main loaded: ready[\s\S]+startup hook ran/);
      expect(ok.stdout).toMatch(/request lazy module\s+loaded native module\s+lazy evaluation/);
      expect(ok.stdout).toContain('lazy result ["application",true,"b",true]');
      expect(ok.stdout.match(/lazy evaluation/g)).toHaveLength(1);
      const failed = await start('1');
      expect(failed.exitCode).toBe(1);
      expect(failed.stderr).toMatch(/Error: lazy failure[\s\S]+server\/lazy\.js:4:/);
      expect(failed.stdout.match(/lazy evaluation/g)).toHaveLength(1);
      expect(failed.stdout).not.toContain('lazy result');
    } finally {
      await restoreFiles(snapshot);
      if (buildOutputDir) await cleanupTempDir(buildOutputDir);
    }
  });
});
