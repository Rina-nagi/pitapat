import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseAst } from 'vite';

const binaryPath = value => typeof value === 'string'
  && !/[\r\n]/.test(value)
  && /^(?:[./\\]|[A-Za-z]:[\\/]|[^/\s\\"'`;(){}]+[\\/])/.test(value)
  && /(?:^|[/\\])(?:Electron\.app[/\\]Contents[/\\]MacOS[/\\]Electron|electron[/\\]dist)(?:[/\\]|$)/.test(value);

function sourceLaunches(source, file, directory) {
  const nodes = [];
  const parents = new Map();
  function visit(node, parent) {
    if (!node || typeof node.type !== 'string') return;
    nodes.push(node);
    parents.set(node, parent);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(child => visit(child, node));
      else if (value && typeof value === 'object') visit(value, node);
    }
  }
  visit(parseAst(source, { allowReturnOutsideFunction: file.endsWith('.cjs') }));
  const serialized = [];
  for (const node of nodes) {
    if (node.type !== 'VariableDeclarator' && node.type !== 'FunctionDeclaration') continue;
    const fn = node.type === 'VariableDeclarator' ? node.init : node;
    if (!node.id || node.id.type !== 'Identifier' || !fn || !['FunctionExpression', 'ArrowFunctionExpression', 'FunctionDeclaration'].includes(fn.type)) continue;
    const declaration = node.type === 'VariableDeclarator' ? parents.get(node) : node;
    if (parents.get(declaration)?.type.startsWith('Export')) continue;
    const reads = nodes.filter(ref => {
      if (ref.type !== 'Identifier' || ref.name !== node.id.name || ref === node.id) return false;
      const parent = parents.get(ref);
      if (parent.type === 'MemberExpression' && parent.property === ref && !parent.computed) return false;
      return !(parent.key === ref && !parent.computed && !parent.shorthand);
    });
    if (reads.length && reads.every(ref => {
      const member = parents.get(ref), call = parents.get(member);
      const key = member.computed ? member.property?.value : member.property?.name;
      return member.type === 'MemberExpression' && member.object === ref && key === 'toString'
        && call?.type === 'CallExpression' && call.callee === member && !call.arguments.length;
    })) serialized.push(fn);
  }
  const codeNodes = nodes.filter(node => !serialized.some(fn => node.start >= fn.start && node.end <= fn.end));
  const bindings = new Map([['require', new Set(['require'])]]);
  const moduleTags = name => {
    if (name === 'module' || name === 'node:module') return ['node-module'];
    if (typeof name === 'string' && name.startsWith('.') && path.resolve(path.dirname(file), name) === path.join(directory, 'test-electron.mjs')) return ['shared-module'];
    return [];
  };
  const member = (tags, key) => tags.flatMap(tag => {
    if (tag === 'shared-module' && key === 'testElectron') return ['shared-factory'];
    if (tag === 'node-module' && key === 'createRequire') return ['require-factory'];
    if (key === 'default' && tag === 'node-module') return [tag];
    return [];
  });
  function bind(pattern, tags) {
    if (!pattern || !tags.length) return false;
    if (pattern.type === 'ObjectPattern') {
      let changed = false;
      for (const property of pattern.properties) {
        if (property.type !== 'Property') continue;
        const key = property.computed ? property.key.value : property.key.name ?? property.key.value;
        changed = bind(property.value, member(tags, key)) || changed;
      }
      return changed;
    }
    if (pattern.type !== 'Identifier') return false;
    const values = bindings.get(pattern.name) || new Set();
    const before = values.size;
    tags.forEach(tag => values.add(tag));
    bindings.set(pattern.name, values);
    return values.size !== before;
  }
  function resolve(node) {
    if (!node) return [];
    if (node.type === 'Identifier') return [...(bindings.get(node.name) || [])];
    if (node.type === 'Literal') return node.value === 'electron' ? ['electron-specifier'] : [];
    if (node.type === 'AwaitExpression' || node.type === 'SpreadElement') return resolve(node.argument);
    if (node.type === 'ChainExpression') return resolve(node.expression);
    if (node.type === 'TemplateLiteral' && !node.expressions.length) return node.quasis[0].value.cooked === 'electron' ? ['electron-specifier'] : [];
    if (node.type === 'ImportExpression') return moduleTags(node.source.value);
    if (node.type === 'MemberExpression') return member(resolve(node.object), node.computed ? node.property.value : node.property.name);
    if (node.type === 'CallExpression') {
      return resolve(node.callee).flatMap(tag => {
        if (tag === 'require') return moduleTags(node.arguments[0]?.value);
        if (tag === 'require-factory') return ['require'];
        return [];
      });
    }
    return [];
  }
  for (const node of codeNodes) {
    if (node.type !== 'ImportDeclaration') continue;
    const tags = moduleTags(node.source.value);
    for (const specifier of node.specifiers) {
      const key = specifier.type === 'ImportDefaultSpecifier' ? 'default' : specifier.imported?.name ?? specifier.imported?.value;
      bind(specifier.local, specifier.type === 'ImportNamespaceSpecifier' ? tags : member(tags, key));
    }
  }
  let changed;
  do {
    changed = false;
    for (const node of codeNodes) {
      if (node.type === 'VariableDeclarator') changed = bind(node.id, resolve(node.init)) || changed;
      if (node.type === 'AssignmentExpression' && node.operator === '=') changed = bind(node.left, resolve(node.right)) || changed;
    }
  } while (changed);
  const launches = [];
  for (const node of codeNodes) {
    const callee = node.type === 'CallExpression' ? resolve(node.callee) : [];
    const shared = callee.includes('shared-factory');
    const raw = (node.type === 'ImportDeclaration' && node.source.value === 'electron')
      || (node.type === 'ImportExpression' && resolve(node.source).includes('electron-specifier'))
      || (callee.includes('require') && resolve(node.arguments[0]).includes('electron-specifier'))
      || (node.type === 'Literal' && binaryPath(node.value))
      || (node.type === 'TemplateElement' && binaryPath(node.value.cooked));
    if (!raw && !shared) continue;
    launches.push({ file: path.relative(directory, file), line: source.slice(0, node.start).split('\n').length, shared: shared && !raw });
  }
  return launches;
}

export function checkElectronLaunches(directory) {
  directory = path.resolve(directory);
  const files = [];
  function visit(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(file);
      else if (/\.(?:mjs|cjs|js)$/.test(entry.name)) files.push(file);
    }
  }
  visit(directory);
  const launches = [];
  for (const file of files) {
    if (file === path.join(directory, 'test-electron.mjs') || file.endsWith('-driver.cjs')) continue;
    try {
      launches.push(...sourceLaunches(readFileSync(file, 'utf8'), file, directory));
    } catch (error) {
      throw new Error(`扫描坏了：无法解析 ${path.relative(directory, file)}: ${error.message}`, { cause: error });
    }
  }
  if (!launches.length) throw new Error('扫描坏了：没有识别到任何 Electron 启动入口');
  const bypasses = launches.filter(launch => !launch.shared);
  if (bypasses.length) throw new Error('Electron 启动绕过共用入口：\n交给 Electron 跑的驱动请起名 *-driver.cjs，或写成字符串正文，或使用只被无参 .toString() 读取的函数\n' + bypasses.map(({ file, line }) => `${file}:${line}`).join('\n'));
  return launches;
}
