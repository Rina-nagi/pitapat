import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { posix } from 'node:path';

export const NOTICES_FILE = 'THIRD-PARTY-NOTICES.txt';
const MARKER = '/node_modules/';
const LICENSE_FILE = /^(licen[cs]e|copying|notice)/i;
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?|css)$/i;
const COPYRIGHT = /[Cc]opyright|COPYRIGHT|©|\([Cc]\) *(?:\d{4}|[A-Z])/g;
const BAR = '-'.repeat(80);

// Rollup ids can be virtual (\0 prefix), carry a query (?commonjs-proxy, ?url) and, on Windows, use backslashes.
const fileOf = id => id.replace(/^\0/, '').replace(/\?.*$/s, '').replaceAll('\\', '/');

export function packageRootOf(id) {
  const file = fileOf(id);
  const at = file.lastIndexOf(MARKER);
  if (at < 0) return null;
  const parts = file.slice(at + MARKER.length).split('/');
  const name = parts[0].startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  return `${file.slice(0, at + MARKER.length)}${name}`;
}

function licenseOf(manifest) {
  const value = manifest.license ?? manifest.licenses;
  if (typeof value === 'string') return value;
  const list = (Array.isArray(value) ? value : [value]).map(item => item?.type).filter(Boolean);
  return list.length ? list.join(' OR ') : '未写明';
}

function sourceOf(manifest) {
  const repository = typeof manifest.repository === 'string' ? manifest.repository : manifest.repository?.url;
  if (!repository) return manifest.homepage || '未写明';
  const url = repository.replace(/^git\+/, '').replace(/\.git$/, '').replace(/^git:\/\//, 'https://')
    .replace(/^git@([^:]+):/, 'https://$1/').replace(/^github:/, '');
  return /^[\w.-]+\/[\w.-]+$/.test(url) ? `https://github.com/${url}` : url;
}

const lineEnd = (text, from) => {
  const at = text.indexOf('\n', from);
  return at < 0 ? text.length : at;
};
const isLineComment = (text, start, end) => text.slice(start, end).trimStart().startsWith('//');

function blockCommentAround(text, at) {
  const open = text.lastIndexOf('/*', at);
  if (open < 0 || text.lastIndexOf('*/', at) > open) return null;
  const close = text.indexOf('*/', Math.max(at, open + 2));
  return close < 0 ? null : { text: text.slice(open, close + 2), end: close + 2 };
}

function lineCommentAround(text, at) {
  const start = text.lastIndexOf('\n', at) + 1;
  const end = lineEnd(text, at);
  const slash = text.indexOf('//', start);
  if (slash < 0 || slash > at) return null;
  if (text.slice(start, slash).trim()) return { text: text.slice(slash, end), end };
  let first = start;
  let last = end;
  while (first > 0) {
    const previous = text.lastIndexOf('\n', first - 2) + 1;
    if (!isLineComment(text, previous, first - 1)) break;
    first = previous;
  }
  while (last < text.length) {
    const next = lineEnd(text, last + 1);
    if (!isLineComment(text, last + 1, next)) break;
    last = next;
  }
  return { text: text.slice(first, last), end: last };
}

// Minifying drops comments that only sit in a package's source files (elkjs keeps its EPL notices there, not in LICENSE).
function copyrightComments(text) {
  const found = [];
  let covered = -1;
  for (const match of text.matchAll(COPYRIGHT)) {
    if (match.index < covered) continue;
    const comment = blockCommentAround(text, match.index) ?? lineCommentAround(text, match.index);
    if (!comment) continue;
    found.push(comment.text.trimEnd());
    covered = comment.end;
  }
  return found;
}

function sourceNotices(root, files) {
  const seen = new Set();
  const notices = [];
  for (const file of [...files].sort()) {
    if (!SOURCE_FILE.test(file) || !existsSync(file) || !statSync(file).isFile()) continue;
    for (const text of copyrightComments(readFileSync(file, 'utf8').replaceAll('\r\n', '\n'))) {
      if (seen.has(text)) continue;
      seen.add(text);
      notices.push({ file: file.slice(root.length + 1), text });
    }
  }
  return notices;
}

function readPackage([root, files]) {
  const manifest = JSON.parse(readFileSync(posix.join(root, 'package.json'), 'utf8'));
  const licenseFiles = readdirSync(root).filter(name => LICENSE_FILE.test(name) && statSync(posix.join(root, name)).isFile()).sort();
  return {
    root, name: manifest.name, version: manifest.version, license: licenseOf(manifest), source: sourceOf(manifest),
    texts: licenseFiles.map(name => ({ name, text: readFileSync(posix.join(root, name), 'utf8').trimEnd() })),
    notices: sourceNotices(root, files),
  };
}

function section(pkg) {
  const texts = pkg.texts.length ? pkg.texts.map(({ name, text }) => `[${name}]\n${text}`) : ['包里没有许可文件'];
  const notices = pkg.notices.map(({ file, text }) => `[源码里的版权声明 ${file}]\n${text}`);
  const body = [...texts, ...notices].join('\n\n');
  return [BAR, `${pkg.name} ${pkg.version}`, `许可：${pkg.license}`, `源码：${pkg.source}`, BAR, body].join('\n');
}

function filesByPackage(moduleIds) {
  const roots = new Map();
  for (const id of moduleIds) {
    const root = packageRootOf(id);
    if (root) roots.set(root, (roots.get(root) ?? new Set()).add(fileOf(id)));
  }
  return roots;
}

export function renderNotices(moduleIds, vendored) {
  const packages = [...filesByPackage(moduleIds)].map(readPackage).sort((a, b) => a.name.localeCompare(b.name, 'en')
    || a.version.localeCompare(b.version, 'en') || a.root.localeCompare(b.root, 'en'));
  const heading = `${'='.repeat(80)}\n打进这份界面包的 npm 包（${packages.length} 个） / npm packages bundled here\n${'='.repeat(80)}`;
  return [vendored.trimEnd(), heading, ...packages.map(section)].join('\n\n') + '\n';
}

export function thirdPartyNotices() {
  const vendored = readFileSync(new URL('./third-party-vendored.txt', import.meta.url), 'utf8');
  return {
    name: 'third-party-notices',
    generateBundle(_options, bundle) {
      const ids = Object.values(bundle).filter(item => item.type === 'chunk').flatMap(chunk => chunk.moduleIds);
      this.emitFile({ type: 'asset', fileName: NOTICES_FILE, source: renderNotices(ids, vendored) });
    },
  };
}
