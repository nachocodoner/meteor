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

selftest.define('modules - do not replay a commonjs parent of an async esm dependency', async () => {
  const s = new Sandbox();
  await s.init();
  await s.createApp('myapp', 'package-tests');
  s.cd('myapp');
  s.append('.meteor/packages', '\nwith-main-module\n');
  const pkg = 'packages/with-main-module';
  const dir = `${pkg}/node_modules/async-graph`;
  s.mkdir(`${pkg}/node_modules`);
  s.mkdir(dir);
  s.write(`${dir}/package.json`, JSON.stringify({
    name: 'async-graph', version: '1.0.0', type: 'module', main: 'parent.cjs',
  }));
  s.write(`${dir}/leaf.js`, `
    export const url = import.meta.url;
    export const value = await Promise.resolve(42);
  `);
  s.write(`${dir}/parent.cjs`, `
    globalThis.calls = (globalThis.calls || 0) + 1;
    console.log("commonjs call " + globalThis.calls);
    module.exports = require("./leaf.js");
  `);
  s.write(`${pkg}/package.js`, `
    Package.describe({ name: 'with-main-module', version: '0.0.1' });
    Package.onUse(api => {
      api.use('ecmascript', 'server');
      api.mainModule('with-main-module.js', 'server');
    });
  `);
  s.write(`${pkg}/with-main-module.js`, `
    import 'async-graph';
    console.log('unexpected success');
  `);
  const manifest = JSON.parse(s.read('package.json'));
  manifest.dependencies['async-graph'] = `file:${dir}`;
  s.write('package.json', JSON.stringify(manifest));
  const install = s.run('npm', '--prefix', '.', 'install', '--ignore-scripts');
  install.waitSecs(60);
  await install.expectExit(0);
  const run = s.run('--once');
  run.waitSecs(90);
  await run.match('commonjs call 1');
  await run.expectExit(1);
  // Synchronous boot errors and async queue errors use different streams.
  selftest.expectTrue(run.outputLog.get().some(line =>
    line.text.includes('ERR_REQUIRE_ASYNC_MODULE')));
  run.forbidAll('commonjs call 2');
  run.forbidAll('unexpected success');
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
