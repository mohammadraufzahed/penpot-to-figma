import ts from 'typescript';
import { resolve } from 'node:path';

// Instrument by declaration origin, not names: shape.name is local data, node.name
// crosses the host boundary. Never wrap Figma objects or pass proxies back to Figma.
export function nativeMetrics() {
  const config = ts.readConfigFile('tsconfig.json', ts.sys.readFile).config;
  const { options } = ts.parseJsonConfigFileContent(config, ts.sys, process.cwd());
  const program = ts.createProgram(['src/figma-globals.d.ts', 'src/sandbox/main.ts'], options);
  const checker = program.getTypeChecker();
  const printer = ts.createPrinter();
  const f = ts.factory;
  function native(member) {
    if (!ts.isPropertyAccessExpression(member)) return false;
    const declarations = checker.getSymbolAtLocation(member.name)?.declarations;
    return declarations?.length && declarations.every(d => d.getSourceFile().fileName.endsWith('/@figma/plugin-typings/plugin-api.d.ts'));
  }
  function transform(context) {
    function wrap(name, member, ...args) {
      return f.createCallExpression(f.createPropertyAccessExpression(f.createIdentifier('__host'), name), undefined,
        [visit(member.expression), f.createStringLiteral(member.name.text), ...args.map(visit)]);
    }
    function visit(node) {
      if (ts.isCallExpression(node) && native(node.expression)) {
        if (!ts.isOptionalChain(node)) return wrap('invoke', node.expression, ...node.arguments);
        return node;
      }
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && native(node.left)) {
        return wrap('write', node.left, node.right);
      }
      if (native(node) && !ts.isOptionalChain(node)) return wrap('read', node);
      return ts.visitEachChild(node, visit, context);
    }
    return visit;
  }
  return {
    name: 'native-metrics',
    setup(build) {
      build.onLoad({ filter: /\/src\/sandbox\/.*\.ts$/ }, ({ path }) => {
        if (path === resolve('src/sandbox/native.ts') || path === resolve('src/sandbox/main.ts')) return;
        const source = program.getSourceFile(path);
        const result = ts.transform(source, [transform]);
        try {
          return { loader: 'ts', contents: `import * as __host from './native';\n${printer.printFile(result.transformed[0])}` };
        } finally { result.dispose(); }
      });
    }
  };
}
