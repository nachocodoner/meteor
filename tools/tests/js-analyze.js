import selftest from '../tool-testing/selftest.js';
import { findAssignedGlobals, findImportedModuleIdentifiers } from '../isobuild/js-analyze.js';

selftest.define('import discovery preserves loader scope and dependency order', async () => {
  const imports = findImportedModuleIdentifiers(`
    function wrapped(require) {
      return () => [require("local"), require("also-free")];
    }
    module1["dynamicImport"]("both");
    require("also-free");
    require("outer", module2.link("nested"));
    import "both";
    module.dynamicImport("lazy");
    export { value } from "exported";
    require("__proto__");
    other.link("ignored");
    // require("not-a-dependency")
  `);
  await selftest.expectEqual(Object.keys(imports), [
    "local", "also-free", "both", "nested", "outer", "lazy", "exported", "__proto__",
  ]);
  await selftest.expectEqual(imports.local, { possiblySpurious: true, dynamic: false });
  await selftest.expectEqual(imports.lazy, { possiblySpurious: false, dynamic: true });
  for (const id of ["also-free", "both", "nested", "outer", "exported", "__proto__"]) {
    await selftest.expectEqual(imports[id], { possiblySpurious: false, dynamic: false });
  }

  // Decorators exercise the Babel parser fallback rather than Acorn.
  const decorated = findImportedModuleIdentifiers(
    '@sealed class Example { read() { return require("decorated"); } }'
  );
  await selftest.expectEqual(Object.keys(decorated), ["decorated"]);
});

selftest.define('import discovery propagates non-syntax parser failures', () => {
  const assert = require('node:assert/strict');
  const acorn = require('acorn');
  const parse = acorn.parse;
  const failure = Object.assign(new Error('parser read failed'), { code: 'EIO' });
  try {
    acorn.parse = () => { throw failure; };
    assert.throws(() => findImportedModuleIdentifiers('require("x")'), e => e === failure);
  } finally {
    acorn.parse = parse;
  }
});

selftest.define('findAssignedGlobals', () => {
  function run(source, expected) {
    selftest.expectEqual(findAssignedGlobals(source), expected);
  };

  run('x', {});
  run('x + y', {});
  run('x = y', {x: true});
  run('var x; x = y', {});
  run('var y; x = y', {x: true});
  run('var x,y; x = y', {});
  run('for (x in y);', {x: true});
  run('for (var x in y);', {});
  // Update operators cause ReferenceError if the left-hand is not defined.
  run('x++', {});
  run('x += 5', {x: true});
  run('var x = y', {});
  run('a.b[c.d]', {});
  run('foo.bar[baz][c.d].z = 3', {});
  run('foo.bar(baz)[c.d].z = 3', {});
  run('var x = y.z; x.a = y; z.b;', {});
  run('Foo.Bar', {});
  run('Foo.Bar = 3', {});
  run(
    '(function (a, d) { var b = a, c; return f(a.z, b.z, c.z, d.z, e.z); })()',
    {});
  // catch clause declares a name
  run('try { Foo } catch (e) { e = 5 }', {});
  run('try { Foo } catch (e) { Foo }', {});
  run('try { Foo } catch (Foo) { Foo }', {});
  run('try { e } catch (Foo) { Foo }', {});
  run('var x = function y () { return String(y); }', {});
  run('a[b=c] = d', {b: true});
  run('a.a.a[b.b.b=c.c.c] = d.d.d', {});
  // esprima ignores parentheses
  run('((((x)))) = 5', {x: true});
  // esprima ignores comments
  run('x /* foo */ = 5', {x: true});

  // Without ignoreEval, this thinks J is global.
  run('function x(){var J;J=3;eval("foo");}', {});

  let threw = true;
  try {
    findAssignedGlobals("x = ");
    threw = false;
  } catch (e) {
    selftest.expectTrue(e.$ParseError);
  }
  selftest.expectTrue(threw);
});
