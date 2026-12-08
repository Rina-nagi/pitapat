const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');
const { loadParser } = require('./code-length');

const RENDERER = 'desktop/renderer';
const OWNED = /^(?:src|mobile)\/.+\.(?:js|jsx|mjs|css)$/;
const OWNED_EXT = /\.(?:js|jsx|mjs|css)$/;
const VITE_CONFIGS = ['vite.config.mjs', 'vite.mobile.config.mjs'];
const PACKAGE = /^(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9][\w.~-]*(?:\/[^?#]*)?$/i;

function rendererFiles(root) {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', RENDERER], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  return [...new Set(listed.split('\0'))].filter(file => file && fs.existsSync(path.join(root, file)))
    .map(file => file.slice(RENDERER.length + 1)).filter(file => OWNED.test(file)).sort();
}

function lineOf(source, offset) {
  let line = 1;
  for (let at = source.indexOf('\n'); at !== -1 && at < offset; at = source.indexOf('\n', at + 1)) line += 1;
  return line;
}

function* scriptSpecifiers(node) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) { for (const child of node) yield* scriptSpecifiers(child); return; }
  if (['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration', 'ImportExpression'].includes(node.type) && node.source) {
    const source = node.source;
    if (source.type === 'Literal' && typeof source.value === 'string') yield { value: source.value, at: node.start };
    else if (source.type === 'TemplateLiteral' && !source.expressions.length) yield { value: source.quasis[0].value.cooked, at: node.start };
    else yield { value: null, at: node.start };
  }
  for (const [key, value] of Object.entries(node)) if (key !== 'source' && value && typeof value === 'object') yield* scriptSpecifiers(value);
}

function cssSpecifier(params) {
  const match = params.match(/^\s*(?:url\(\s*)?(['"])(.*?)\1/) || params.match(/^\s*url\(\s*([^'")\s]+)\s*\)/);
  return match ? match[2] ?? match[1] : null;
}

async function loadReaders(root) {
  const parseAst = await loadParser(root);
  const vitePath = createRequire(path.join(root, 'desktop', 'package.json')).resolve('vite');
  const { parse: parseCss } = createRequire(vitePath)('postcss');
  const vite = await import(pathToFileURL(vitePath).href);
  const { resolve } = await vite.resolveConfig({ configFile: false, logLevel: 'silent', root: path.join(root, RENDERER) }, 'build');
  const renderer = fs.realpathSync(path.join(root, RENDERER)), roots = [];
  for (const file of VITE_CONFIGS) {
    const { config } = await vite.loadConfigFromFile({ command: 'build', mode: 'production' }, path.join(renderer, file), renderer, 'silent', undefined, 'native');
    roots.push(path.relative(renderer, fs.realpathSync(config.root)).split(path.sep).join('/'));
  }
  return { parseAst, parseCss, extensions: resolve.extensions, roots };
}

function resolveLikeBuild(root, target, extensions) {
  const isFile = file => fs.statSync(path.join(root, RENDERER, file), { throwIfNoEntry: false })?.isFile();
  return [target, ...extensions.map(ext => target + ext), ...extensions.map(ext => `${target}/index${ext}`)].find(isFile) ?? null;
}

function bareCssTarget(root, file, specifier) {
  const sameDir = path.posix.join(path.posix.dirname(file), specifier);
  const resolved = resolveLikeBuild(root, sameDir, ['.css']);
  if (resolved) return { resolved };
  const name = PACKAGE.test(specifier) && specifier.match(/^(?:@[^/]+\/)?[^/]+/)[0];
  const installed = name && createRequire(path.join(root, RENDERER, file)).resolve.paths(name).some(dir => fs.existsSync(path.join(dir, name)));
  return installed ? { outside: true } : { resolved: null, tried: `${sameDir}，也不是装着的包` };
}

function importTarget(root, file, value, readers) {
  const specifier = value.split('?')[0];
  if (!/^[./]/.test(specifier) && file.endsWith('.css')) return bareCssTarget(root, file, specifier);
  if (!/^[./]/.test(specifier)) return PACKAGE.test(specifier) ? { outside: true } : { unknown: true };
  const candidates = specifier.startsWith('/')
    ? readers.roots.map(base => path.posix.join(base || '.', specifier))
    : [path.posix.normalize(path.posix.join(path.posix.dirname(file), specifier))];
  const inside = candidates.filter(target => !target.startsWith('../'));
  if (!inside.length) return { outside: true };
  const extensions = file.endsWith('.css') ? ['.css'] : readers.extensions;
  return { resolved: inside.map(target => resolveLikeBuild(root, target, extensions)).find(Boolean) ?? null, tried: inside.join('、') };
}

function edgesOf(root, files, readers) {
  const edges = [], problems = [], owned = new Set(files);
  for (const file of files) {
    const source = fs.readFileSync(path.join(root, RENDERER, file), 'utf8');
    let found;
    try {
      found = file.endsWith('.css') ? cssImports(source, readers.parseCss) : [...scriptSpecifiers(readers.parseAst(source, { jsx: true, allowReturnOutsideFunction: true }))].map(item => ({ value: item.value, line: lineOf(source, item.at) }));
    } catch (error) {
      problems.push(`${file} 解析不了，认不出它引了谁：${error.message.split('\n')[0]}`);
      continue;
    }
    for (const { value, line } of found) {
      if (value === null) { problems.push(`${file}:${line} 引的路径不是写死的字符串，认不出引了谁——改成写死的路径`); continue; }
      const { outside, unknown, resolved, tried } = importTarget(root, file, value, readers);
      if (outside) continue;
      if (unknown) { problems.push(`${file}:${line} 引的 ${value} 不是包名也不是路径，认不出引了谁`); continue; }
      if (!resolved) { problems.push(`${file}:${line} 引的 ${value} 在界面里找不到（试过 ${tried}）`); continue; }
      if (!OWNED_EXT.test(resolved)) continue;
      if (!owned.has(resolved)) { problems.push(`${file}:${line} 引的 ${value} 不在归属范围里（${resolved}）——界面代码只引 src/、mobile/ 里的`); continue; }
      edges.push({ from: file, to: resolved, line });
    }
  }
  return { edges, problems };
}

function cssImports(source, parseCss) {
  const found = [];
  parseCss(source).walkAtRules('import', rule => found.push({ value: cssSpecifier(rule.params), line: rule.source.start.line }));
  return found;
}

module.exports = {
  RENDERER, OWNED, OWNED_EXT, VITE_CONFIGS, PACKAGE,
  rendererFiles, lineOf, scriptSpecifiers, cssSpecifier, loadReaders, resolveLikeBuild, bareCssTarget, importTarget, edgesOf, cssImports,
};
