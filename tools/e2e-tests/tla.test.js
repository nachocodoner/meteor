import fs from 'fs-extra';
import path from 'node:path';
import execa from 'execa';
import {
  buildMeteorApp,
  cleanupTempDir,
  killMeteorProcess,
  killProcessByPort,
  runMeteorApp,
  runMeteorTests,
  setupMeteorApp,
} from './helpers';

const { linkLocalRspack } = require('./scripts/link-rspack');

describe('Regressions / tla /', () => {
  const port = 3145;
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
});
