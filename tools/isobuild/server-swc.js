// Loaded only after a complete selected server graph has matched the review.
// SWC accesses exports through the original object. All consumers of mutable
// bindings must move together: no legacy named-import setters remain here.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parse } from '@babel/parser';
import { decode, encode } from '@jridgewell/sourcemap-codec';
import { TraceMap, traceSegment } from '@jridgewell/trace-mapping';
const traverse = require('@babel/traverse').default;
const MagicString = require('magic-string');

function syntax(source, ts = false) {
  return parse(source, {
    allowImportExportEverywhere: true, allowAwaitOutsideFunction: true,
    allowReturnOutsideFunction: true, sourceType: 'unambiguous',
    plugins: ts ? ['typescript'] : [],
  });
}

// Specialize these reviewed sources at build time. Keep the queue, module
// IDs, environment and dynamic import transport, but leave out the previous
// compiler's notification, namespace and async settlement protocols.
function adapt(id, source) {
  const edit = new MagicString(source);
  const remove = node => edit.remove(node.start, node.end);
  const queue = id === 'core-runtime/load-js-image.js';
  const installer = id === 'modules-runtime/.npm/package/node_modules/install/install.js';
  if (!queue && !installer && id !== 'modules/server.js' &&
      id !== 'dynamic-import/client.js' && !source.includes('import')) return edit;
  traverse(syntax(source, id.endsWith('.ts')), {
    ImportDeclaration({ node, parent }) {
      if (parent.type === 'Program') return;
      // Only a synchronous function body of the form
      // { import { x as y } from '...'; return y; } was qualified.
      const [spec] = node.specifiers;
      assert(node.specifiers.length === 1 && spec.type === 'ImportSpecifier');
      const { body } = parent;
      assert(body.length === 2 && body[0] === node && body[1].type === 'ReturnStatement');
      const result = body[1].argument;
      assert(result.type === 'Identifier' && result.name === spec.local.name);
      remove(node);
      edit.overwrite(result.start, result.end,
        `require(${JSON.stringify(node.source.value)}).${spec.imported.name}`);
    },
    ExpressionStatement({ node }) {
      if (id === 'modules/server.js' && node.expression.callee?.name === 'require' &&
          node.expression.arguments[0].value === './reify.js') remove(node);
    },
    VariableDeclaration({ node }) {
      const key = node.declarations[0].id.name;
      if ((queue && key === 'reifyMainAsync') || (installer && key === 'runSetters')) remove(node);
    },
    IfStatement({ node }) {
      const { start, end } = node.test;
      const condition = source.slice(start, end);
      if (queue) {
        if (condition === 'reifyMainAsync' ||
            condition === '!awaiting && path === config.mainModulePath') remove(node);
        if (condition === 'awaiting || checkAsyncModule(exports)') edit.overwrite(start, end, 'awaiting');
      }
      if (installer && condition === 'isFunction(runSetters)') remove(node);
    },
    FunctionDeclaration({ node }) {
      if (queue && node.id.name === 'checkAsyncModule') remove(node);
      if (id === 'dynamic-import/client.js' && node.id.name === 'getNamespace') {
        edit.overwrite(node.start, node.end, `function getNamespace(module, id) {
  const value = module.require(id);
  if (value && value.__esModule) return value;
  const namespace = Object.create(null);
  for (const key of Object.keys(value || {})) {
    if (key !== "default") Object.defineProperty(namespace, key, {enumerable: true, get: () => value[key]});
  }
  Object.defineProperty(namespace, "__esModule", {value: true});
  namespace.default = value;
  return namespace;
}`);
      }
    },
  });
  return edit;
}

export function compile(file, swc, globals) {
  const { id, owner, processor } = file;
  const source = file.slot.inputResource.data.toString('utf8');
  const url = `meteor://💻app/${owner ? 'packages/' : ''}${id}`;
  const edit = adapt(id, source);
  const rawMap = () => edit.generateMap({ source: url, includeContent: true, hires: true });
  const input = edit.toString();
  let code = input;
  let map;
  let edits;
  if (processor && owner) {
    assert(processor === 'typescript' || processor === 'ecmascript');
    // Let SWC map its own tokens first. Giving it the character-resolution
    // edit map as input loses imported names and can move a caller from the
    // start of an identifier to the closing parenthesis of the call.
    if (input !== source) edits = new TraceMap(rawMap());
    const result = swc.transformSync(code, {
      filename: id, sourceFileName: url, swcrc: false, configFile: false, sourceMaps: true,
      jsc: { target: 'es2022', parser: { syntax: processor } },
      module: { type: 'commonjs', strictMode: false, ignoreDynamic: true },
    });
    code = result.code;
    map = JSON.parse(result.map);
  } else {
    // Unprocessed package scripts and Rspack's generated server bridges.
    map = rawMap();
  }
  assert(map.sources.length === 1 && map.sourcesContent[0] === (edits ? input : source));
  const segments = decode(map.mappings);
  const requires = new Set();
  traverse(syntax(code), {
    CallExpression(p) {
      const { callee, arguments: args } = p.node;
      if (callee.type === 'SequenceExpression' && callee.expressions.length === 2 &&
          callee.expressions[0].value === 0 && callee.expressions[1].type === 'MemberExpression') {
        // SWC emits (0, ns.fn)(arg). Inspector reports the closing ')' as
        // the caller. Keep the imported identifier's location through it.
        const { line, column } = callee.loc.end;
        const row = segments[line - 1];
        const i = row?.findIndex(seg => seg[0] === column);
        if (i > 0 && code[callee.end] === ')' && row[i - 1].length === 5 &&
            row[i].length === 4 && row[i][2] === row[i - 1][2] &&
            row[i][3] === row[i - 1][3] + map.names[row[i - 1][4]].length) {
          row.splice(i, 1);
        }
      }
      if (callee.name !== 'require' || p.scope.getBinding('require')) return;
      assert(args.length === 1 && args[0].type === 'StringLiteral', id);
      requires.add(args[0].value);
    },
    AwaitExpression(p) {
      if (!p.getFunctionParent()) file.async = true;
    },
    AssignmentExpression(p) {
      const { left } = p.node;
      if (left.type === 'Identifier' && !p.scope.getBinding(left.name)) globals.add(left.name);
    },
  });
  if (edits) {
    for (const row of segments) {
      for (const segment of row) {
        if (segment.length === 1) continue;
        const original = traceSegment(edits, segment[2], segment[3]);
        if (original?.length >= 4) {
          segment[2] = original[2];
          segment[3] = original[3];
        } else {
          segment.length = 1;
        }
      }
    }
  }
  Object.assign(file, { requires, code, segments, names: map.names, source, url });
}

// These two helpers are lexical to their package. Only Meteor IDs use the
// shared installer. Node resolves other imports from the owning package.
// Babel's runtime version check reads the application's package.json stub.
const setup = `const tree = Object.create(null);
function add(path, body) {
  const keys = path.split('/');
  let at = tree;
  for (const key of keys.slice(0, -1)) at = at[key] ||= Object.create(null);
  at[keys.at(-1)] = body;
}
function external(r) {
  function load(id) {
    if (id.startsWith('.') || id.startsWith('/') || id.startsWith('meteor/') ||
        id === '@babel/runtime/package.json') return r(id);
    return Npm.require(id);
  }
  return Object.assign(load, r);
}`;

export function emit(pkg, reached, aliases) {
  const { name, install, imports, globals } = pkg;
  const core = name === 'core-runtime';
  const lines = [], sources = [], sourcesContent = [], mappings = [], names = [];
  const push = code => lines.push(...code.split('\n'));

  // Every factory starts at column zero, on its own line. Remap the source
  // and name indices without changing any coordinates within the file.
  function append(file) {
    for (const [i, row] of file.segments.entries()) {
      for (const segment of row) {
        if (segment.length > 1) segment[1] += sources.length;
        if (segment.length > 4) segment[4] += names.length;
      }
      mappings[lines.length + i] = row;
    }
    names.push(...file.names);
    sources.push(file.url);
    sourcesContent.push(file.source);
    push(file.code);
  }

  const eager = [];
  const modules = pkg.files.filter(file => reached.has(file));
  if (!core) push(`Package["core-runtime"].queue(${JSON.stringify(String(name))}, function () {`);
  for (const [key, owner] of Object.entries(imports)) {
    if (!modules.length && !globals.has(key)) continue;
    push(`${name ? 'var ' : 'globalThis.'}${key} = Package[${JSON.stringify(owner)}].${key};`);
  }
  if (globals.size) push(`var ${[...globals].join(', ')};`);
  if (install && modules.length) {
    push(setup);
    for (const file of modules) {
      const id = (name ? 'node_modules/meteor/' : '') + file.id;
      if (file.eager) eager.push('/' + id);
      push(`add(${JSON.stringify(id)}, function (load, exports, module, __filename, __dirname) {`);
      push('const require = external(load);');
      if (file.async) {
        push(file.eager ? `Package['core-runtime']._awaitModule(module, (async () => {` :
          'module.exports = (async () => {');
      }
      for (const [request, dep] of file.dependencies) {
        // The reviewed async leaf settles before its importing entry. Its
        // later synchronous require returns the cached namespace.
        if (dep.async && dep.owner === file.owner) {
          assert(file.async && !dep.eager);
          push(`await require(${JSON.stringify(request)});`);
        }
      }
      append(file);
      if (file.id === 'modules/install-packages.js') push(aliases);
      if (file.async) {
        push(file.eager ? 'return exports; })());' :
          'return exports; })().then(value => module.exports = value);');
      }
      push('});');
    }
    if (name === 'modules') {
      push('add("node_modules/@babel/runtime/package.json", function (r, e, m) { m.useNode(); });');
    }
    push(`var require = meteorInstall(tree, ${JSON.stringify(install)});`);
  } else {
    for (const file of modules) {
      if (!file.bare) push('(function () {');
      append(file);
      if (!file.bare) push('}).call(this);');
    }
  }
  if (!core) {
    push('return {');
    if (eager.length) push(`require, eagerModulePaths: ${JSON.stringify(eager)},`);
    if (name && pkg.main) push(`mainModulePath: ${JSON.stringify('/node_modules/meteor/' + pkg.main.id)},`);
    if (pkg.exports.length) push(`export: () => ({${pkg.exports.map(e => e.name).join(', ')}}),`);
    push('};\n});');
  }
  const servePath = name ? `/packages/${name}.js` : '/app.js';
  const data = Buffer.from(lines.join('\n') + '\n');
  const sourceMap = sources.length ? {
    version: 3, file: servePath, sources, sourcesContent, names,
    mappings: encode(Array.from({ length: lines.length }, (_, i) => mappings[i] || [])),
  } : null;
  const hash = createHash('sha256').update(data).update('\0')
    .update(JSON.stringify(sourceMap)).digest('hex');
  return { type: 'js', servePath, data, hash, sourceMap };
}
