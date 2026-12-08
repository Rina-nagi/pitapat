// 测试共用：扫源码文件、去注释、找写死的 require/import。
// kit-architecture.test.js 和 src-architecture.test.js 都用这里，⛔ 不复制第二份。
const fs = require('node:fs');
const path = require('node:path');

function sourceFiles(root, extension = /\.[jt]s$/) {
  const files = [];
  const pending = [root];
  while (pending.length > 0) {
    const current = pending.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) pending.push(fullPath);
      if (entry.isFile() && extension.test(entry.name)) files.push(fullPath);
    }
  }
  return files.sort();
}

function withoutComments(source) {
  let result = '';
  let quote = null;
  let lineComment = false;
  let blockComment = false;

  for (let index = 0; index < source.length; index += 1) {
    const current = source[index];
    const next = source[index + 1];

    if (lineComment) {
      if (current === '\n') {
        lineComment = false;
        result += current;
      } else {
        result += ' ';
      }
      continue;
    }
    if (blockComment) {
      if (current === '*' && next === '/') {
        result += '  ';
        index += 1;
        blockComment = false;
      } else {
        result += current === '\n' ? '\n' : ' ';
      }
      continue;
    }
    if (quote) {
      result += current;
      if (current === '\\') {
        result += next || '';
        index += 1;
      } else if (current === quote) {
        quote = null;
      }
      continue;
    }
    if (current === '/' && next === '/') {
      result += '  ';
      index += 1;
      lineComment = true;
    } else if (current === '/' && next === '*') {
      result += '  ';
      index += 1;
      blockComment = true;
    } else {
      result += current;
      if (current === "'" || current === '"' || current === '`') quote = current;
    }
  }
  return result;
}

// require/import 前面（可跨空白）是 '.' 的，是对象方法调用，不是模块引用。
function isMethodCall(source, index) {
  let i = index - 1;
  while (i >= 0 && (source[i] === ' ' || source[i] === '\t' || source[i] === '\n' || source[i] === '\r')) i -= 1;
  return source[i] === '.';
}

function importsWithLinesOf(file) {
  const source = withoutComments(fs.readFileSync(file, 'utf8'));
  const imports = [];
  const patterns = [
    /\brequire\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
    /\bimport\s*\(\s*(['"])([^'"\n]+)\1\s*\)/g,
    /\bimport\s+(?:type\s+)?(?:[^;'"\n]*?(?:\n[^;'"\n]*)*?\s+from\s*)?(['"])([^'"\n]+)\1/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      // 只去注释不去字符串（修订 2：字符串里写着的引用文本也算，宁可多红不许漏）；
      // obj.require('./x') / this. require('./x') 是方法调用，不算。
      if (isMethodCall(source, match.index)) continue;
      imports.push({ specifier: match[2], line: source.slice(0, match.index).split('\n').length });
    }
  }
  return imports;
}

function importsOf(file) {
  return importsWithLinesOf(file).map((entry) => entry.specifier);
}

function relativeTarget(file, specifier) {
  if (!specifier.startsWith('.')) return null;
  return path.resolve(path.dirname(file), specifier);
}

function sourceTarget(file, specifier, files) {
  const target = relativeTarget(file, specifier);
  if (!target) return null;
  const candidates = path.extname(target)
    ? [target]
    : [target + '.js', target + '.ts', path.join(target, 'index.js'), path.join(target, 'index.ts')];
  return candidates.find((candidate) => files.has(candidate)) || null;
}

function display(root, file) {
  return path.relative(root, file).split(path.sep).join('/');
}

module.exports = {
  sourceFiles,
  withoutComments,
  importsOf,
  importsWithLinesOf,
  relativeTarget,
  sourceTarget,
  display,
};
