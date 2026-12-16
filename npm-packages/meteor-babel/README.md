# @meteorjs/babel [![Build Status](https://travis-ci.com/meteor/babel.svg)](https://travis-ci.com/meteor/babel)

[Babel](https://babeljs.io/) wrapper package for use with [Meteor](https://github.com/meteor/meteor).

## Compiling inside a build plugin

Use `require("@meteorjs/babel/compiler")` for the compiler, parser, minifier
and cache APIs when the host manages its own module runtime. The package root
installs Reify on Node's module prototype. Loading another copy of that runtime
can disconnect the host's existing live imports from their setters.

The compiler can still emit Reify calls. The code that runs the result needs
the corresponding runtime.

## Updating:

If while updating this package the CI starts failing due inconsistencies
in the package-lock.json file, you can run `npm install --package-lock-only`
to update the package-lock.json file to the latest version of the package.
