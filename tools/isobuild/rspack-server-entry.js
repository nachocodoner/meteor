import { parse } from 'acorn';
import { createHash } from 'node:crypto';
import { SourceMapGenerator } from 'source-map';

// Recognize the bridge produced by packages/rspack/lib/build-context.js.
// The external imports plugin may append declarations for the scanner.
// Never skip a user statement or guess what an unfamiliar entry does.
function isExternalList(node) {
  return node.type === 'FunctionDeclaration' && !node.async && !node.generator &&
    /^lazyExternalImports\d+$/.test(node.id.name) && !node.params.length &&
    node.body.body.every(({ type, expression: call }) =>
      type === 'ExpressionStatement' && call.type === 'CallExpression' &&
      call.callee.name === 'require' && call.arguments.length === 1 &&
      typeof call.arguments[0].value === 'string');
}

function developmentEntry(path, source, statements, bundlePath, tokens) {
  // Match getImportContent's exact loader between the project-specific path
  // and the end of the cache-cleanup catch. The build-id comment and lazy
  // declarations vary on rebuild. Keep both in the output and cache key.
  const first = statements[0];
  const end = statements.findIndex(node => node.type === 'TryStatement');
  if (end < 1 || source.startsWith('#!') ||
      source.slice(first.start, first.end) !==
        `const __rspackServerBundlePath = ${JSON.stringify(bundlePath)};` ||
      !statements.slice(end + 1).every(isExternalList)) return null;
  const loader = source.slice(first.end, statements[end].end);
  if (createHash('sha256').update(loader).digest('hex') !==
      'd5ccb66d2749a141d8d5bc082f02d61f3352002930d471347849b14d7fa4dbfc') return null;

  // Preserve the loader's synchronous setup and cleanup on both synchronous
  // exceptions and rejected promises. Register one completion with Meteor.
  const data = `Package["core-runtime"]._awaitModule(module, (async () => {
"use strict";
${source}
return exports;
})());
`;
  const map = new SourceMapGenerator({ file: path });
  map.setSourceContent(path, source);
  for (const token of tokens) {
    if (token.start === token.end) continue;
    const { line, column } = token.loc.start;
    map.addMapping({
      source: path, original: { line, column }, generated: { line: line + 2, column },
    });
  }
  const sourceMap = map.toJSON();
  const hash = createHash('sha256').update(data).update('\0')
    .update(JSON.stringify(sourceMap)).digest('hex');
  return { data, sourceMap, hash };
}

export function compileServerEntry({ path, data }, bundlePath) {
  const source = data.toString('utf8');
  const tokens = bundlePath ? [] : undefined;
  let program;
  try {
    program = parse(source, {
      ecmaVersion: 'latest', sourceType: 'module', locations: true, onToken: tokens,
    });
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
  if (bundlePath) return developmentEntry(path, source, program.body, bundlePath, tokens);
  const [load, wait, ...rest] = program.body;
  if (!wait || source.slice(load.start, load.end) !==
      "var __rspackBundle = require('./server-rspack.js');" ||
      source.slice(wait.start, wait.end) !== 'await Promise.resolve(__rspackBundle);' ||
      !rest.every(isExternalList)) return null;

  // The bridge is side-effect only. Leave its exports empty, wait for the
  // actual bundle (including transitive TLA), and let errors stop the queue.
  const handoff = `Package["core-runtime"]._awaitModule(module, Promise.resolve(__rspackBundle).then(() => exports));`;
  const map = new SourceMapGenerator({ file: path });
  map.setSourceContent(path, source);
  for (const statement of program.body) {
    const { line, column } = statement.loc.start;
    const shift = statement.start >= wait.end && line === wait.loc.end.line
      ? handoff.length - (wait.end - wait.start) : 0;
    map.addMapping({ source: path, original: { line, column }, generated: { line, column: column + shift } });
  }
  const sourceMap = map.toJSON();
  return {
    data: source.slice(0, wait.start) + handoff + source.slice(wait.end),
    sourceMap,
    hash: createHash('sha256').update(JSON.stringify(sourceMap)).digest('hex'),
  };
}
