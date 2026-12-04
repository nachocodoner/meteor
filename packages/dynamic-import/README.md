This package implements the `Module.prototype.dynamicImport(id)` runtime
API needed for fetching modules dynamically from the server, so that those
modules don't have to be included in the initial JavaScript bundle.

With this package installed, supporting the [dynamic `import(...)`
proposal](https://github.com/tc39/proposal-dynamic-import) is as easy as
compiling `import(...)` to `module.dynamicImport(...)`.

Any version of a module that has been fetched previously will be
permanently cached and should never need to be fetched again by the same
client, even after the window is closed or the browser is restarted.

Meteor 1.5 is necessary for this package to work properly.

## Server fetch integrations

A server package can register `onBeforeFetch(callback)`. Meteor calls it with
`(request, response, { moduleIds, platform })` after validating the complete
request and before reading any module. The IDs are slash-prefixed paths using
the same package-name normalization as the files on disk. The server platform
requires a verified server import key.

Callbacks run in registration order and may return promises. End the response
to stop delivery, or return to continue. Call `stop()` on the registration to
remove the callback.
