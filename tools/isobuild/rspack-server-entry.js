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

export function compileServerEntry({ path, data }) {
  const source = data.toString('utf8');
  let program;
  try {
    program = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
  } catch (error) {
    if (error instanceof SyntaxError) return null;
    throw error;
  }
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
