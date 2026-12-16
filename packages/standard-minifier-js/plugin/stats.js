import { Babel } from "meteor/babel-compiler";
import acorn from "acorn";

// This RegExp will be used to scan the source for calls to meteorInstall,
// taking into consideration that the function name may have been mangled
// to something other than "meteorInstall" by the minifier.
const meteorInstallRegExp = new RegExp([
  // If meteorInstall is called by its unminified name, then that's what
  // we should be looking for in the AST.
  /\b(meteorInstall)\(\{/,
  // If the meteorInstall function name has been minified, we can figure
  // out its mangled name by examining the import assignment.
  /\b(\w+)=Package\.modules\.meteorInstall\b/,
  /\b(\w+)=Package\["modules-runtime"\].meteorInstall\b/,
  // Sometimes uglify-es will inline (0,Package.modules.meteorInstall) as
  // a call expression.
  /\(0,Package\.modules\.(meteorInstall)\)\(/,
  /\(0,Package\["modules-runtime"\]\.(meteorInstall)\)\(/,
].map(exp => exp.source).join("|"));

export function extractModuleSizesTree(source) {
  const match = meteorInstallRegExp.exec(source);
  if (match) {
    let ast;
    try {
      ast = acorn.parse(source, {
        ecmaVersion: 'latest',
        sourceType: 'script',
        allowAwaitOutsideFunction: true,
        allowImportExportEverywhere: true,
        allowReturnOutsideFunction: true,
        allowHashBang: true,
        checkPrivateFields: false
      });
    } catch (e) {
      if (!(e instanceof SyntaxError)) throw e;
      console.log(`Error while parsing with acorn. Falling back to babel parser. ${e}`);
      ast = Babel.parse(source);
    }
    return moduleSizes(ast, match.slice(1).find(Boolean), source);
  }
}

function moduleSizes(ast, name, source) {
  const tree = Object.create(null);
  // The capture is either meteorInstall or a minified word. Scan once,
  // rather than searching overlapping source ranges for every AST node.
  const candidates = source.matchAll(new RegExp(`\\b${name}\\b`, "g"));
  const indexes = Array.from(candidates, match => match.index);

  function measure(expr, branch) {
    if (expr.type !== "ObjectExpression") {
      return Buffer.byteLength(source.slice(expr.start, expr.end));
    }

    branch = branch || Object.create(null);
    for (const prop of expr.properties) {
      const key = getKeyName(prop.key);
      if (typeof key === "string") {
        branch[key] = measure(prop.value, branch[key]);
      }
    }
    return branch;
  }

  function visit(node, first) {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const child of node) visit(child, first);
      return;
    }
    if (typeof node.type !== "string") return;
    if (node.type === "CallExpression") {
      if (hasIdWithName(node.callee, name)) {
        // A module factory is one leaf, even if it calls meteorInstall.
        measure(node.arguments[0], tree);
        return;
      }
    } else {
      // Prune subtrees without a candidate, even for one-letter aliases.
      let end = indexes.length;
      while (first < end && indexes[first] < node.start) {
        const mid = (first + end) >>> 1;
        if (indexes[mid] < node.start) first = mid + 1;
        else end = mid;
      }
      if (first === indexes.length || indexes[first] > node.end) return;
    }
    for (const key of Object.keys(node)) {
      if (key !== "loc" && key[0] !== "_" && typeof node[key] === "object") {
        visit(node[key], first);
      }
    }
  }

  visit(ast, 0);
  return tree;
}

function hasIdWithName(node, name) {
  switch (node && node.type) {
  case "SequenceExpression":
    const last = node.expressions[node.expressions.length - 1];
    return hasIdWithName(last, name);
  case "MemberExpression":
    return hasIdWithName(node.property, name);
  case "Identifier":
    return node.name === name;
  default:
    return false;
  }
}

function getKeyName(key) {
  if (key.type === "Identifier") {
    return key.name;
  }

  if (key.type === "StringLiteral" ||
      key.type === "Literal") {
    return key.value;
  }

  return null;
}
