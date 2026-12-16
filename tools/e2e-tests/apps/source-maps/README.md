# Source map regression fixture

`source-maps.test.js` uses this small TypeScript app to check the debugging acceptance criteria in [#14655](https://github.com/meteor/meteor/issues/14655#issuecomment-5717955850). It runs against the checkout under test, so the same assertions can be used before and after a source-map optimization.

The tests compare source paths and embedded source contents with these files, set breakpoints using original line and column positions, step to the next statement, and map browser exception frames back to the exact `new Error` token. They also load a separate lazy chunk and repeat the browser checks after a rebuild that shifts the original line numbers. A separate source-map consumer (`@jridgewell/trace-mapping`) checks the generated mappings independently of Meteor's consumer. Build checks locate a known error-message literal in the emitted JavaScript and verify its original line and column.

The browser package case adds two blank lines to a local copy of `check`. Both open programs must refresh automatically and receive new script and map URLs despite identical JavaScript. Breakpoints and steps must resolve to the shifted source. This case uses ordinary Meteor package compilation, without package HMR.

The opt-in `rspackBrowserPackages` case delegates `check` only on the modern web target. A lazy TypeScript chunk imports the package and a deep helper. Repeated imports share one namespace. An accepted Rspack update must preserve page state and package identity, evaluate the edited module once and expose its new debugger locations. Editing the package itself must restore ordinary compilation and refresh the page. Both package cases check a local argument and the two mapped `Match.Error` frames.

The installed-package test copies `force-ssl-common` into the temporary app and opts into the `rspackPackages` pilot. It checks that the installed production server actually loaded the delegated graph. Node Inspector must resolve both original `meteor://💻app/packages/force-ssl-common/` URLs, hit a breakpoint in `forwarded.js`, expose the request argument, and step to the next statement. The caller and both frames of the resulting error must point to the original files and positions. Adding two blank lines makes the helper ineligible. A second build with warm caches must use Meteor's compiler and show the shifted source and positions.

The shared-target case loads `check` alongside `force-ssl-common`. Inspector must find both delegated implementations in their own package maps. The app's imports must agree with the Meteor registry and the `check` and `Match` globals. An invalid value exercises both EJSON formatting and the Meteor error type.

The watched case adds `reload-safetybelt` and sets `rspackPackages.development: true`. It checks that app code sees the asynchronous asset on every start. Editing the local helper or creating its `.babelrc` must return the entire group to Meteor. Restoring the file or removing the control must reselect the group. Inspector reconnects to each new server process to check module identity, current sources and the exception location.

Legacy debug builds exercise both Babel and SWC. The fixture installs `@swc/helpers` and executes the built legacy program to verify that the final transform keeps its helpers available at runtime. A second build inserts blank lines into the original TypeScript while leaving the generated Rspack JavaScript byte-identical; the final maps must contain the updated source text and positions. This keeps Meteor's compiler and linker caches warm, clearing only Rspack's persistent cache to isolate the handoff between the bundlers.

`updates source locations with a warm Rspack persistent cache` keeps both caches. It shifts the client source and the server error message without changing either generated script. The maps must embed the new TypeScript and resolve the message literals to their new positions. The server error constructor stays on its original line so the installed stack check is independent. This catches stale output from Rspack's minimizer before Meteor reads the map.

Both modern and legacy browser programs run in Chromium; a legacy user agent selects the legacy program and the test verifies that selection. This validates the legacy build pipeline, not compatibility with an actual old browser. Debug and production builds also emit the Cordova web program with `--server-only`, without installing a native SDK. The standard production minifier currently discards final browser maps, so production checks cover application startup and the Rspack maps that are emitted on disk rather than requiring missing maps.

The fixture uses a path containing spaces and Unicode characters. Map loading accepts inline, HTTP and file URLs, so tests do not prescribe whether server maps must be embedded or external. Browser maps are loaded when scripts are reported, as a debugger frontend would do, including the maps for HMR updates. Server coverage includes both Meteor and Rspack, and the existing `meteor self-test "source maps"` additionally checks tool and build-plugin stack traces.

Run from the repository root:

```sh
npm run test:e2e -- --runInBand --runTestsByPath source-maps.test.js
./meteor self-test "source maps" --retries 0
npm run test:e2e:groups:audit
```

The suite is included in the `regressions` E2E group. Chromium's debugger protocol supplies the generated locations; these tests do not automate the DevTools Sources UI. Windows and macOS runs, remote/container map retrieval, native Cordova debugging, and manual DevTools source selection remain platform acceptance checks. The 400 × 400 baseline/candidate output comparison, larger stress workloads, peak process-tree RSS, and build-time measurements remain separate from this deterministic correctness suite.
