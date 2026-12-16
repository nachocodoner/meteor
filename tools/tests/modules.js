var selftest = require('../tool-testing/selftest.js');
var Sandbox = selftest.Sandbox;
import { getUrl } from '../utils/http-helpers.js';

var MONGO_LISTENING = {
  stdout: ' [initandlisten] waiting for connections on port',
};

selftest.define('modules - scan relative imports of an external npm dependency', async function () {
  const assert = require('node:assert/strict');
  const files = require('../fs/files');
  const { sha1 } = require('../fs/watch');
  const ImportScanner = require('../isobuild/import-scanner').default;
  const scanner = new ImportScanner({
    sourceRoot: files.mkdtemp('module-imports'),
    bundleArch: 'web.browser',
    nodeModulesPaths: [files.pathJoin(files.getDevBundle(), 'lib', 'node_modules')],
    extensions: ['.js', '.json'],
  });
  const data = Buffer.from('require("@meteorjs/reify/lib/runtime");');
  await scanner.addInputFiles([{ type: 'js', sourcePath: 'main.js', data, hash: sha1(data) }]);
  await scanner.scanImports();

  const ids = scanner.getOutputFiles().map(file => file.absModuleId);
  for (const name of ['index.js', 'utils.js']) {
    const id = `/node_modules/@meteorjs/reify/lib/runtime/${name}`;
    assert.ok(ids.includes(id), `Missing browser module ${id}`);
  }
});

async function startRun(sandbox) {
  var run = sandbox.run();
  await run.match('myapp');
  await run.match('proxy');
  await run.tellMongo(MONGO_LISTENING);
  run.waitSecs(20);
  await run.match('MongoDB');
  return run;
}

selftest.define('modules - test legacy app', async function() {
  // Enable legacy transpiler for testing as babel compiler is used.
  const currentMeteorModern = process.env.METEOR_MODERN;
  process.env.METEOR_MODERN = '{ "transpiler": false }';

  const s = new Sandbox();
  await s.init();

  // Make sure we use the right "env" section of .babelrc.
  s.set('NODE_ENV', 'development');

  // For meteortesting:mocha to work we must set test browser driver
  // See https://github.com/meteortesting/meteor-mocha
  s.set('TEST_BROWSER_DRIVER', 'puppeteer');

  await s.createApp('modules-test-app', 'modules');
  await s.cd('modules-test-app', async function() {
    const run = s.run(
      'test',
      '--once',
      '--full-app',
      '--driver-package',
      // Not running with the --full-app option here, in order to exercise
      // the normal `meteor test` behavior.
      "meteortesting:mocha"
    );

    run.waitSecs(60);
    await run.match('App running at');
    await run.match('SERVER FAILURES: 0');
    await run.match('CLIENT FAILURES: 0');
    await run.expectExit(0);
  });

  process.env.METEOR_MODERN = currentMeteorModern;
});

selftest.define('modules - test modern app', async function() {
  const s = new Sandbox();
  await s.init();

  // Make sure we use the right "env" section of .babelrc.
  s.set('NODE_ENV', 'development');

  // For meteortesting:mocha to work we must set test browser driver
  // See https://github.com/meteortesting/meteor-mocha
  s.set('TEST_BROWSER_DRIVER', 'puppeteer');

  await s.createApp('modules-modern-test-app', 'modules-modern');
  await s.cd('modules-modern-test-app', async function() {
    const run = s.run(
        'test',
        '--once',
        '--full-app',
        '--driver-package',
        // Not running with the --full-app option here, in order to exercise
        // the normal `meteor test` behavior.
        "meteortesting:mocha"
    );

    run.waitSecs(60);
    await run.match('App running at');
    await run.match('SERVER FAILURES: 0');
    await run.match('CLIENT FAILURES: 0');
    await run.expectExit(0);
  });
});

selftest.define('modules - wait for a compiled package main before synchronous readers', async () => {
  const s = new Sandbox();
  await s.init();
  await s.createApp('myapp', 'package-tests');
  s.cd('myapp');
  s.write('.meteor/packages', 'meteor-base\nmodules\nwith-main-module\n');
  const pkg = 'packages/with-main-module';
  s.write(`${pkg}/package.js`, `
    Package.describe({ name: 'with-main-module', version: '0.0.1' });
    Package.onUse(api => {
      api.use('modules', 'server');
      api.addFiles('ordinary.js', 'server');
      api.mainModule('with-main-module.js', 'server');
    });
  `);
  // Node modules can export a thenable as data, without asking Meteor to
  // wait. Reading its then property would change the startup contract.
  s.write(`${pkg}/ordinary.js`, `
    module.exports = { get then() { throw new Error('ordinary export awaited'); } };
  `);
  s.write(`${pkg}/with-main-module.js`, `
    console.log('compiled main started');
    Package['core-runtime']._awaitModule(module, new Promise((resolve, reject) => {
      setImmediate(() => {
        if (process.env.REJECT_MAIN) reject(new Error('compiled main failed'));
        else resolve({ value: 42 });
      });
    }));
  `);
  s.mkdir('server');
  s.write('server/main.js', `
    const api = require('meteor/with-main-module');
    if (api !== Package['with-main-module'] || api.value !== 42) {
      throw new Error('unsettled or duplicated package');
    }
    console.log('synchronous reader ready');
    process.exit(0);
  `);
  const success = s.run('--once');
  success.waitSecs(90);
  await success.match('compiled main started');
  await success.match('synchronous reader ready');
  await success.expectExit(0);

  s.set('REJECT_MAIN', '1');
  const failure = s.run('--once');
  failure.waitSecs(90);
  await failure.match('compiled main started');
  await failure.matchErr('compiled main failed');
  await failure.expectExit(1);
  failure.forbidAll('synchronous reader ready');
});

selftest.define('modules - unimported lazy files', async function() {
  const s = new Sandbox();
  await s.init();

  await s.createApp('myapp', 'app-with-unimported-lazy-file');
  await s.cd('myapp', async function() {
    const run = s.run('--once');
    run.waitSecs(30);
    await run.expectExit(1);
    run.forbid("This file shouldn't be loaded");
  });
});

// Checks that `import X from 'meteor/package'` will import (and re-export) the
// mainModule if one exists, otherwise will simply export Package['package'].
// Overlaps with compiler-plugin.js's "install-packages.js" code.
selftest.define('modules - import chain for packages', async () => {
  // Enable legacy transpiler for testing as babel compiler is used.
  const currentMeteorModern = process.env.METEOR_MODERN;
  process.env.METEOR_MODERN = '{ "webArchOnly": false }';

  const s = new Sandbox({ fakeMongo: true });
  await s.init();

  await s.createApp('myapp', 'package-tests');
  s.cd('myapp');

  s.write(
    '.meteor/packages',
    ['meteor-base', 'modules', 'with-add-files', 'with-main-module', ''].join(
      '\n'
    )
  );

  s.write(
    'main.js',
    [
      "var packageNameA = require('meteor/with-add-files').name;",
      "var packageNameB = require('meteor/with-main-module').name;",
      '',
      "console.log('with-add-files: ' + packageNameA);",
      "console.log('with-main-module: ' + packageNameB);",
      '',
    ].join('\n')
  );

  const run = await startRun(s);

  run.waitSecs(30);

  // On the server, we just check that importing *works*, not *how* it works
  await run.match('with-add-files: with-add-files');
  await run.match('with-main-module: with-main-module');

  // On the client, we just check that install() is called correctly
  await checkModernAndLegacyUrls('/packages/modules.js', body => {
    selftest.expectTrue(body.includes('\ninstall("with-add-files");'));
    selftest.expectTrue(
      body.includes(
        '\ninstall("with-main-module", ' +
          '"meteor/with-main-module/with-main-module.js");'
      )
    );
  });

  await run.stop();

  process.env.METEOR_MODERN = currentMeteorModern;
});

async function checkModernAndLegacyUrls(path, test) {
  if (!path.startsWith('/')) {
    path = '/' + path;
  }
  test(await getUrl('http://localhost:3000' + path));
  test(await getUrl('http://localhost:3000/__browser.legacy' + path));
}
