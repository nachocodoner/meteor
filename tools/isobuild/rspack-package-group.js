// Inspect the files Meteor actually selected, after missing and deep imports
// have been relocated. This is a conservative veto, not an authorization to
// compile arbitrary code. Only reviewed sources and artifacts can be installed.
import { parse } from 'acorn';
import { posix as path } from 'node:path';

function visit(node, fn, parent) {
  if (!node?.type) return;
  fn(node, parent);
  for (const child of Object.values(node)) {
    if (Array.isArray(child)) {
      for (const item of child) visit(item, fn, node);
    } else if (child?.type) {
      visit(child, fn, node);
    }
  }
}

function syntax(source) {
  try {
    return parse(source, {
      ecmaVersion: 'latest', sourceType: 'module', allowImportExportEverywhere: true,
    });
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

// Keep import aliases and re-exports attached to their original bindings.
// In particular `export { x as y } from ...` does not freeze x.
function inspect(source) {
  const tree = syntax(source);
  if (!tree) return { reason: 'unsupported syntax' };
  const dependencies = new Set();
  const locals = new Map();
  const exports = new Map();
  const writes = new Set();
  let reason;
  visit(tree, (node, parent) => {
    const { type, declaration, id } = node;
    if (type === 'ImportDeclaration' || type === 'ExportNamedDeclaration') {
      if (parent !== tree) reason = 'nested module declaration';
      if (node.source) dependencies.add(node.source.value);
      for (const item of node.specifiers) {
        if (type === 'ImportDeclaration') {
          locals.set(item.local.name, [node.source.value, item.imported?.name]);
        } else {
          exports.set(item.exported.name, [node.source?.value, item.local.name]);
        }
      }
    } else if (type === 'ImportExpression' || type === 'MetaProperty' ||
               type === 'ExportDefaultDeclaration' || type === 'ExportAllDeclaration' ||
               type === 'AwaitExpression' || node.await) {
      reason = `unsupported ${type}`;
    } else if (type === 'Identifier' && ['eval', 'module', 'exports'].includes(node.name)) {
      reason = 'unknown module access';
    } else if (type === 'Identifier' && node.name === 'require') {
      if (parent.type !== 'CallExpression' || parent.callee !== node ||
          parent.arguments.length !== 1 || typeof parent.arguments[0].value !== 'string') {
        reason = 'computed require';
      } else {
        dependencies.add(parent.arguments[0].value);
      }
    } else if (type === 'AssignmentExpression' || type === 'UpdateExpression' ||
               type === 'ForInStatement' || type === 'ForOfStatement') {
      const target = node.left || node.argument;
      if (target.type === 'Identifier') writes.add(target.name);
      else if (!['MemberExpression', 'VariableDeclaration'].includes(target.type)) {
        reason = 'unresolved assignment';
      }
    }
    if (type === 'ExportNamedDeclaration' && declaration) {
      const ids = declaration.declarations?.map(d => d.id) || [declaration.id];
      for (const binding of ids) exports.set(binding?.name, [null, binding?.name]);
    }
    if (parent !== tree && parent?.type !== 'ExportNamedDeclaration') return;
    if (type === 'FunctionDeclaration' || type === 'ClassDeclaration') {
      locals.set(id.name, true);
    } else if (type === 'VariableDeclaration') {
      for (const d of node.declarations) {
        if (d.id.type === 'Identifier') locals.set(d.id.name, node.kind === 'const');
      }
    }
  });
  for (const name of writes) locals.set(name, false);
  return { reason, dependencies, locals, exports };
}

function stable(modules, file, name, seen = new Set()) {
  const key = `${file}:${name}`;
  if (seen.has(key) || !name) return false;
  seen.add(key);
  const info = modules.get(file);
  const binding = info?.exports.get(name);
  if (!binding) return false;
  const target = binding[0] ? binding : info.locals.get(binding[1]);
  return target === true || (Array.isArray(target) &&
    stable(modules, target[0].slice(2), target[1], seen));
}

function unresolvedReader(source, name) {
  const tree = syntax(source);
  if (!tree) return true;
  let unknown = false;
  visit(tree, (node, parent) => {
    if (node.type === 'ImportExpression' && typeof node.source.value !== 'string') unknown = true;
    // Rspack output can bypass the ordinary import scan.
    if (node.type === 'Literal' && typeof node.value === 'string' &&
        node.value.includes(`meteor/${name}/`)) unknown = true;
    if (node.type !== 'Identifier') return;
    if (node.name === 'eval') unknown = true;
    if (node.name === 'require' && !(parent.type === 'CallExpression' &&
        parent.callee === node && typeof parent.arguments[0]?.value === 'string') &&
        !(parent.type === 'MemberExpression' && parent.object.name === 'Npm' &&
          !parent.computed && parent.property === node)) unknown = true;
    if (node.name === 'module' && !(parent.type === 'MemberExpression' &&
        parent.object === node && !parent.computed && parent.property.name === 'exports')) unknown = true;
    if (node.name === 'Package' && (parent.type !== 'MemberExpression' ||
        (parent.computed && typeof parent.property.value !== 'string'))) unknown = true;
  });
  return unknown;
}

export function analyzePackageGroup(map, name) {
  const entry = map.get(name);
  if (!entry?.mainModule || !entry.batch.useMeteorInstall) return { reason: 'no module main' };
  const slots = new Map(entry.batch.resourceSlots.map(s => [s.inputResource.path, s]));
  const modules = new Map();
  const main = entry.mainModule.sourcePath;
  for (const file of entry.files) {
    const key = file.sourcePath;
    const slot = slots.get(key);
    if (slot?.sourceProcessor?.isopack.name !== 'ecmascript' ||
        file.absModuleId !== `/node_modules/meteor/${name}/${key}` ||
        !/^[\w-]+\.js$/.test(key) || file.alias || file.bare || modules.has(key) ||
        !!file.lazy !== (key !== main) || slot.jsOutputResources.length !== 1) {
      return { reason: `unrecognized module ${key}` };
    }
    const info = inspect(slot.inputResource.data.toString('utf8'));
    if (info.reason) return { reason: `${key}: ${info.reason}` };
    const scanned = Object.keys(file.deps || {});
    if (scanned.length !== info.dependencies.size || scanned.some(id => !info.dependencies.has(id))) {
      return { reason: `scanner disagrees on ${key}` };
    }
    modules.set(key, info);
  }

  const reached = new Set();
  const pending = [main];
  while (pending.length) {
    const key = pending.pop();
    if (reached.has(key)) continue;
    const info = modules.get(key);
    if (!info) return { reason: `missing ${key}` };
    reached.add(key);
    for (const id of info.dependencies) {
      if (id === 'meteor/check' && map.has('check')) continue;
      if (!/^\.\/[\w-]+\.js$/.test(id)) return { reason: `unresolved boundary ${id}` };
      pending.push(id.slice(2));
    }
  }
  if (reached.size !== modules.size) return { reason: 'additional entry' };

  const mutable = [];
  for (const [file, info] of modules) {
    for (const key of info.exports.keys()) {
      if (stable(modules, file, key)) continue;
      if (file === main) return { reason: `mutable or unresolved main export ${key}` };
      mutable.push(`${file}:${key}`);
    }
  }

  const readers = new Set();
  const prefix = `/node_modules/meteor/${name}`;
  for (const [owner, other] of map) {
    if (owner === name) continue;
    let reader = !owner || other.batch.unibuild.uses.some(d => d.package === name);
    for (const file of other.files) {
      for (const id of Object.keys(file.deps || {})) {
        const absolute = id.startsWith('.')
          ? path.resolve(path.dirname(file.absModuleId || '/'), id)
          : path.resolve('/node_modules', id);
        if (absolute === prefix || absolute === prefix + '.js' || absolute.startsWith(prefix + '/')) {
          reader = true;
          if (mutable.length && absolute.startsWith(prefix + '/')) {
            return { reason: `deep reader ${owner || 'app'}: ${id}` };
          }
        }
      }
    }
    if (!reader) continue;
    readers.add(owner || 'app');
    if (!mutable.length) continue;
    for (const file of other.files) {
      const resource = other.batch.resourceSlots.find(s => s.inputResource.path === file.sourcePath);
      if (!resource || unresolvedReader(resource.inputResource.data.toString('utf8'), name)) {
        return { reason: `unresolved reader ${owner || 'app'}: ${file.sourcePath}` };
      }
    }
  }
  return { files: [...reached], mutable, readers: [...readers] };
}
