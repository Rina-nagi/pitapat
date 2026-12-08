const ASSISTANT_FILE_EXTENSIONS = new Set([
  'astro', 'bash', 'c', 'cc', 'cjs', 'cpp', 'cs', 'css', 'cts', 'cxx', 'env', 'fish', 'go', 'gql', 'gradle', 'graphql', 'h', 'hpp', 'htm', 'html', 'ini', 'java', 'js', 'json', 'jsonc', 'jsx', 'kt', 'kts', 'less', 'lock', 'lua', 'md', 'mdx', 'mjs', 'mts', 'php', 'proto', 'py', 'rb', 'rs', 'sass', 'scss', 'sh', 'sql', 'svelte', 'swift', 'toml', 'ts', 'tsx', 'txt', 'vue', 'xml', 'yaml', 'yml', 'zsh',
]);

const LINE_FRAGMENT = /^#L([0-9]+)(?:C[0-9]+)?(?:-L?([0-9]+)(?:C[0-9]+)?)?$/i;
const COLON_LINE = /^(.+?):([0-9]+)(?::[0-9]+)?(?:-([0-9]+)(?::[0-9]+)?)?$/;
const DOMAIN_SEGMENT = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;
const LINE_PATH = /^(?:\/[^/\s]+\/|[A-Za-z]:[\\/]|~\/|file:)\S*$/i;

const safeDecode = value => { try { return decodeURIComponent(value); } catch { return value; } };
const normalizeInput = value => typeof value === 'string' ? value.trim().replace(/\\/g, '/') : '';
const isAbsolute = value => value.startsWith('/') || /^[A-Za-z]:\//.test(value);
const comparePath = value => /^[A-Za-z]:/.test(value) ? value.toLowerCase() : value;

function validLine(start, end) {
  return Number.isSafeInteger(start) && start > 0 && (end === undefined || Number.isSafeInteger(end) && end >= start);
}

function pathAndLine(value) {
  const hash = value.lastIndexOf('#');
  if (hash >= 0) {
    const match = value.slice(hash).match(LINE_FRAGMENT);
    if (!match) return null;
    const line = Number(match[1]), end = match[2] ? Number(match[2]) : undefined;
    return validLine(line, end) ? { path: value.slice(0, hash), line } : null;
  }
  const match = value.match(COLON_LINE);
  if (!match) return { path: value };
  const line = Number(match[2]), end = match[3] ? Number(match[3]) : undefined;
  return validLine(line, end) ? { path: match[1], line } : null;
}

function normalizeAbsolute(value) {
  const normalized = normalizeInput(value);
  if (!isAbsolute(normalized) || normalized.startsWith('//')) return null;
  const drive = normalized.match(/^([A-Za-z]:)\//)?.[1];
  const parts = normalized.slice(drive ? 3 : 1).split('/'), resolved = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') resolved.pop();
    else resolved.push(part);
  }
  return drive ? `${drive}/${resolved.join('/')}` : `/${resolved.join('/')}`;
}

function normalizeRelative(value) {
  const parts = normalizeInput(value).split('/'), resolved = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!resolved.length) return null;
      resolved.pop();
    } else resolved.push(part);
  }
  return resolved.join('/');
}

export function relativeMessagePathLooksLikeFile(value) {
  const normalized = normalizeInput(value);
  if (!normalized || /\s/.test(normalized) || normalized.includes('?') || normalized.includes('://')) return false;
  const parts = normalized.split('/').filter(part => part && part !== '.' && part !== '..');
  const file = parts.at(-1);
  if (!file || parts.length > 1 && DOMAIN_SEGMENT.test(parts[0])) return false;
  const dot = file.lastIndexOf('.');
  return dot >= 0 && ASSISTANT_FILE_EXTENSIONS.has(file.slice(dot + 1).toLowerCase());
}

function parseCandidate(value) {
  const raw = normalizeInput(value);
  if (!raw || raw.includes('?')) return null;
  if (/^file:/i.test(raw)) {
    try {
      const url = new URL(raw);
      if (url.protocol !== 'file:' || url.hostname) return null;
      const fragment = url.hash ? `${safeDecode(url.pathname)}${url.hash}` : safeDecode(url.pathname);
      const parsed = pathAndLine(fragment);
      if (!parsed?.path) return null;
      const filePath = /^\/[A-Za-z]:\//.test(parsed.path) ? parsed.path.slice(1) : parsed.path;
      const absolute = normalizeAbsolute(filePath);
      return absolute ? { kind: 'absolute', path: absolute, line: parsed.line } : null;
    } catch { return null; }
  }
  const parsed = pathAndLine(safeDecode(raw));
  if (!parsed?.path) return null;
  const path = normalizeInput(parsed.path);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(path) && !/^[A-Za-z]:\//.test(path)) return null;
  if (path.startsWith('~/')) {
    const homePath = normalizeRelative(path.slice(2));
    return homePath ? { kind: 'home', path: homePath, line: parsed.line } : null;
  }
  if (isAbsolute(path)) {
    const absolute = normalizeAbsolute(path);
    return absolute ? { kind: 'absolute', path: absolute, line: parsed.line } : null;
  }
  return relativeMessagePathLooksLikeFile(path) ? { kind: 'relative', path, line: parsed.line } : null;
}

function inside(path, root) {
  const comparedPath = comparePath(path), comparedRoot = comparePath(root.replace(/\/$/, '') || '/');
  return comparedPath === comparedRoot || comparedPath.startsWith(comparedRoot === '/' ? '/' : `${comparedRoot}/`);
}

export function fileTarget(value, context, line) {
  const absolutePath = normalizeAbsolute(value);
  if (!absolutePath) return null;
  const root = normalizeAbsolute(context.workspaceRoot), drive = absolutePath.match(/^([A-Za-z]):\//);
  let location = drive ? `disk:${drive[1].toUpperCase()}` : 'disk', path = absolutePath.slice(drive ? 3 : 1);
  if (root && context.workspaceId && inside(absolutePath, root)) {
    location = `workspace:${context.workspaceId}`;
    path = absolutePath.slice(root.length).replace(/^\//, '');
  }
  if (!path) return null;
  return { deviceId: context.deviceId, location, path, ...(line ? { line } : {}) };
}

export function resolveMessagePath(value, context = {}, parsedLine) {
  if (!context.deviceId || parsedLine !== undefined && !validLine(parsedLine)) return null;
  const candidate = parseCandidate(value);
  if (!candidate) return null;
  const line = parsedLine ?? candidate.line;
  if (candidate.kind === 'home') return { deviceId: context.deviceId, location: 'home', path: candidate.path, ...(line ? { line } : {}) };
  if (candidate.kind === 'absolute') return fileTarget(candidate.path, context, line);
  const workDir = normalizeAbsolute(context.workDir);
  if (!workDir) return null;
  const relative = normalizeRelative(candidate.path);
  if (!relative) return null;
  return fileTarget(`${workDir.replace(/\/$/, '')}/${relative}`, context, line);
}

export function lineMessagePathTarget(line, context) {
  const value = typeof line === 'string' ? line.trim() : '';
  return LINE_PATH.test(value) ? resolveMessagePath(value, context) : null;
}

export function quotedMessagePathSegments(text, context, cut = false) {
  if (typeof text !== 'string' || !text) return [{ text: text || '' }];
  const segments = [], pattern = /`([^`\r\n]+)`|^[^\S\r\n]*([^\s`]+)[^\S\r\n]*$/gm;
  let cursor = 0, match;
  while ((match = pattern.exec(text))) {
    const line = match[2], tail = cut && match.index + match[0].length === text.length;
    const target = line === undefined ? resolveMessagePath(match[1], context) : !tail && lineMessagePathTarget(line, context);
    if (!target) continue;
    const start = line === undefined ? match.index : match.index + match[0].indexOf(line), shown = line ?? match[0];
    if (start > cursor) segments.push({ text: text.slice(cursor, start) });
    segments.push({ text: shown, target });
    cursor = start + shown.length;
  }
  if (!segments.length) return [{ text }];
  if (cursor < text.length) segments.push({ text: text.slice(cursor) });
  return segments;
}
