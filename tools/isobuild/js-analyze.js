import { createRequire } from 'node:module';
import { analyze as analyzeScope } from 'escope';
import LRUCache from "lru-cache";
import { Profile } from '../tool-env/profile';
import acorn from 'acorn';

let babelParse;

var AST_CACHE = new LRUCache({
  max: Math.pow(2, 12),
  length(ast) {
    // Estimate cached lines based on average length per character
    const avgCharsPerLine = 40;
    return Math.ceil(ast.end / avgCharsPerLine);
  }
});

// Like babel.parse, but annotates any thrown error with $ParseError = true.
function tryToParse(source, hash) {
  if (hash && AST_CACHE.has(hash)) {
    return AST_CACHE.get(hash);
  }

  let ast;
  try {
    Profile.time('jsAnalyze.parse', () => {
      try {
        ast = acorn.parse(source, {
          ecmaVersion: 'latest',
          sourceType: 'script',
          allowAwaitOutsideFunction: true,
          allowImportExportEverywhere: true,
          allowReturnOutsideFunction: true,
          allowHashBang: true,
          checkPrivateFields: false,
        });
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        // Use the same parser as @meteorjs/babel, even with a nested install.
        // Its compiler entry point also installs the Reify runtime. Analysis
        // supplies all its own parser options and needs neither of those.
        if (!babelParse) {
          const fromBabel = createRequire(require.resolve('@meteorjs/babel'));
          babelParse = fromBabel('@babel/parser').parse;
        }
        ast = babelParse(source, {
          strictMode: false,
          sourceType: 'module',
          allowImportExportEverywhere: true,
          allowReturnOutsideFunction: true,
          allowUndeclaredExports: true,
          plugins: [
            // Only plugins for stage 3 features are enabled
            // Enabling some plugins significantly affects parser performance
            'importAttributes',
            'explicitResourceManagement',
            'decorators'
          ]
        });
      }
    });
  } catch (e) {
    if (typeof e.loc === 'object') {
      e.$ParseError = true;
    }
    throw e;
  }

  if (hash) {
    AST_CACHE.set(hash, ast);
  }

  return ast;
}

/**
 * The `findImportedModuleIdentifiers` function takes a string of module
 * source code and returns the dependency flags used by ./import-scanner.ts.
 *
 * The implementation uses a regular expression to scan quickly for
 * possible locations of certain tokens (`require`, `import`, `export`),
 * then uses that location information to steer the AST traversal, so that
 * it visits only subtrees that contain interesting tokens, saving a lot
 * of time by ignoring the rest of the AST. The AST traversal determines
 * if the tokens were actually what we thought they were (a `require`
 * function call, or an `import` or `export` statement).
 */
export function findImportedModuleIdentifiers(source, hash) {
  const tokens = /\b(?:require|import|export|dynamicImport|link)\b/g;
  const possibleIndexes = [];
  let match;
  while ((match = tokens.exec(source))) {
    possibleIndexes.push(match.index);
  }

  if (possibleIndexes.length === 0) {
    return {};
  }

  const ast = tryToParse(source, hash);
  return Profile.time('findImportedModuleIdentifiersVisitor', () =>
    collectImports(ast, possibleIndexes));
}

function collectImports(ast, indexes) {
  const identifiers = Object.create(null);

  function record(id, dynamic = false, possiblySpurious = false) {
    // A single static or unshadowed use wins, regardless of traversal order.
    const entry = identifiers[id];
    if (entry) {
      if (!dynamic) entry.dynamic = false;
      if (!possiblySpurious) entry.possiblySpurious = false;
    } else {
      identifiers[id] = { possiblySpurious, dynamic };
    }
  }

  function visit(node, requireIsBound, first) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, requireIsBound, first);
      return;
    }
    if (typeof node.type !== 'string') return;

    switch (node.type) {
      case 'ImportDeclaration':
      case 'ExportNamedDeclaration':
      case 'ExportAllDeclaration':
        if (isStringLiteral(node.source)) record(node.source.value);
        return;
      case 'FunctionExpression':
      case 'FunctionDeclaration':
      case 'ArrowFunctionExpression':
        // A require parameter may be an unrelated loader. Carry this flag
        // down into closures, but never into a sibling function.
        requireIsBound ||= node.params.some(param => isIdWithName(param, 'require'));
        break;
      case 'CallExpression':
      case 'Program':
      case 'File':
        break;
      default: {
        // Find the first possible token in this subtree. Sibling ranges can
        // overlap or be out of order, so only inherit the parent's lower bound.
        let end = indexes.length;
        while (first < end && indexes[first] < node.start) {
          const mid = (first + end) >>> 1;
          if (indexes[mid] < node.start) first = mid + 1;
          else end = mid;
        }
        if (first === indexes.length || indexes[first] > node.end) return;
      }
    }

    for (const key of Object.keys(node)) {
      if (key !== 'loc' && key[0] !== '_' && typeof node[key] === 'object') {
        visit(node[key], requireIsBound, first);
      }
    }

    // ImportScanner observes insertion order. Nested calls come first.
    if (node.type !== 'CallExpression') return;
    const { callee, arguments: [arg] } = node;
    if (!isStringLiteral(arg)) return;
    if (isIdWithName(callee, 'require')) {
      record(arg.value, false, requireIsBound);
    } else if (callee.type === 'Import' || isIdWithName(callee, 'import')) {
      record(arg.value, true);
    } else if (callee.type === 'MemberExpression' &&
               callee.object.type === 'Identifier' && /^module\d*$/.test(callee.object.name)) {
      // Older Isopacks can use a numbered Reify module alias.
      if (isPropertyWithName(callee.property, 'link')) record(arg.value);
      if (isPropertyWithName(callee.property, 'dynamicImport')) record(arg.value, true);
    }
  }

  visit(ast, false, 0);
  return identifiers;
}

function isIdWithName(node, name) {
  return node?.type === 'Identifier' && node.name === name;
}

function isStringLiteral(node) {
  return node && (
    node.type === "StringLiteral" ||
    (node.type === "Literal" &&
     typeof node.value === "string"));
}

function isPropertyWithName(node, name) {
  if (isIdWithName(node, name) ||
      (isStringLiteral(node) &&
       node.value === name)) {
    return name;
  }
}

// Analyze the JavaScript source code `source` and return a dictionary of all
// globals which are assigned to in the package. The values in the dictionary
// are all `true`.
//
// This is intended for use in detecting package-scope variables in Meteor
// packages, where the linker needs to add a "var" statement to prevent them
// from staying as globals.
//
// It only cares about assignments to variables; an assignment to a field on an
// object (`Foo.Bar = true`) neither causes `Foo` nor `Foo.Bar` to be returned.
const globalsCache = new LRUCache({
  max: Math.pow(2, 12),
  length(globals) {
    let sum = 0;
    Object.keys(globals).forEach(name => sum += name.length);
    return sum === 0 ? 1 : sum;
  }
});

export function findAssignedGlobals(source, hash) {
  if (hash && globalsCache.has(hash)) {
    return globalsCache.get(hash);
  }

  const ast = tryToParse(source, hash);

  // We have to pass ignoreEval; otherwise, the existence of a direct eval call
  // causes escope to not bother to resolve references in the eval's scope.
  // This is because an eval can pull references inward:
  //
  //   function outer() {
  //     var i = 42;
  //     function inner() {
  //       eval('var i = 0');
  //       i;  // 0, not 42
  //     }
  //   }
  //
  // But it can't pull references outward, so for our purposes it is safe to
  // ignore.
  const scopeManager = analyzeScope(ast, {
    ecmaVersion: 9,
    sourceType: "module",
    ignoreEval: true,
    // Ensures we don't treat top-level var declarations as globals.
    nodejsScope: true,
  });

  const program = ast.type === "File" ? ast.program : ast;
  const programScope = scopeManager.acquire(program);
  const assignedGlobals = {};

  // Passing {sourceType: "module"} to analyzeScope leaves this list
  // strangely empty, but {sourceType: "script"} forbids ImportDeclaration
  // nodes (because they are only legal in modules.
  programScope.implicit.variables.forEach(variable => {
    assignedGlobals[variable.name] = true;
  });

  // Fortunately, even with {sourceType: "module"}, the .implicit.left
  // array still has all the information we need, as long as we ignore
  // global variable references that are not assignments.
  programScope.implicit.left.forEach(entry => {
    if (entry.identifier &&
        entry.identifier.type === "Identifier" &&
        // Only consider identifiers that are assigned a value.
        entry.writeExpr) {
      assignedGlobals[entry.identifier.name] = true;
    }
  });

  if (hash) {
    globalsCache.set(hash, assignedGlobals);
  }

  return assignedGlobals;
}
