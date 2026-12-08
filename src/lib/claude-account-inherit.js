'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const atomicFile = require('./atomic-file');
const { defaultClaudeHome } = require('../config');
const { describeWarning } = require('./claude-account-inherit-text');

const MANIFEST = '.mousecrew-inherit.json';
const MANIFEST_TEXT = '拷完了，但拷过的记录没写成（下次再拷会把这个号的这些文件当成它自己改过）';
const INHERIT_FILES = Object.freeze([
  'settings.json', 'CLAUDE.md', 'keybindings.json',
  'plugins/known_marketplaces.json', 'plugins/installed_plugins.json',
]);
const INHERIT_DIRECTORIES = Object.freeze([
  'agents', 'commands', 'output-styles', 'rules', 'hooks', 'workflows',
  'routines', 'themes', 'plugins/marketplaces', 'plugins/cache',
]);
const PLUGIN_JSON = new Set(['plugins/known_marketplaces.json', 'plugins/installed_plugins.json']);
const MEMORY_FILE = /^projects\/[^/]+\/memory\/.*\.md$/;
const ORIGIN_LINE = /^[ \t]*originSessionId:/;
const LITERAL = /"(?:[^"\\]|\\.)*"/g;

function inheritOption(args) {
  if (!Object.hasOwn(args, 'inheritClaudeSettings')) return {};
  if (args.inheritClaudeSettings !== true) throw new TypeError('inheritClaudeSettings must be true');
  if (args.provider !== 'claude' || args.authType !== 'oauth') {
    throw new TypeError('inheritClaudeSettings requires a Claude account login');
  }
  if (typeof args.claudeAccountId !== 'string' || !args.claudeAccountId.trim()) {
    throw new TypeError('inheritClaudeSettings requires a Claude account');
  }
  return { inheritClaudeSettings: true };
}

function hasManifest(directory) {
  try {
    const stat = fs.lstatSync(path.join(directory, MANIFEST));
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

async function inheritClaudeSettings({ inherit, defaultDirectory = defaultClaudeHome(), targetDirectory, signal, platform = process.platform } = {}) {
  if (!inherit || !defaultDirectory || !targetDirectory || signal?.aborted) return '';
  const sourceRoot = path.resolve(defaultDirectory);
  const targetRoot = path.resolve(targetDirectory);
  if (sourceRoot === targetRoot || isInside(sourceRoot, targetRoot) || isInside(targetRoot, sourceRoot)) return '';
  const targetStat = await fs.promises.lstat(targetRoot).catch(() => null);
  if (!targetStat?.isDirectory() || targetStat.isSymbolicLink()) return '';
  let manifest;
  try {
    manifest = await readManifest(targetRoot);
  } catch {
    return '拷过的记录读不了，这次没拷（这个号的设置没动）。';
  }
  const outcomes = [];
  const created = [];
  const { files, linked } = await collectSources(sourceRoot, outcomes);
  for (const relative of linked) outcomes.push({ relative, status: 'linked' });
  if (signal?.aborted) return '取消了，这个号的设置一份都没动';
  let stopped = false;
  for (const file of files) {
    if (signal?.aborted) { stopped = true; break; }
    try {
      await inheritOne({ sourceRoot, targetRoot, manifest, file, outcomes, signal, windows: platform === 'win32', created });
    } catch (error) {
      if (error.code === 'inherit_cancelled') { stopped = true; break; }
      outcomes.push({ relative: file.relative, status: 'failed', code: error.code || error.message || 'error' });
    }
    await new Promise(resolve => setImmediate(resolve));
  }
  return settle({ outcomes, files, manifest, targetRoot, created, stopped, aborted: Boolean(signal?.aborted) });
}

function undoCreated(created) {
  for (const directory of created.reverse()) { try { fs.rmdirSync(directory); } catch {} }
}

function settle({ outcomes, files, manifest, targetRoot, created, stopped, aborted }) {
  const copied = outcomes.filter(outcome => outcome.status === 'copied' || outcome.status === 'updated').length;
  const untouched = (stopped || aborted) && !copied;
  if (untouched) undoCreated(created);
  const skip = !files.length || untouched;
  let recorded = skip;
  if (!skip) {
    try {
      atomicFile.atomicWrite(fs, path.join(targetRoot, MANIFEST), Buffer.from(`${JSON.stringify({ version: 1, files: manifest }, null, 2)}\n`), 0o600);
      recorded = true;
    } catch {
      recorded = false;
    }
  }
  const stoppedText = untouched ? '取消了，这个号的设置一份都没动' : stopped ? `取消了，设置只拷了一部分（${copied} 份），下次勾「从默认号再拷一次设置」能补齐` : '';
  return [describeWarning(outcomes), recorded ? '' : MANIFEST_TEXT, stoppedText].filter(Boolean).join('；');
}

function cancelled() {
  return Object.assign(new Error('cancelled'), { code: 'inherit_cancelled' });
}

function isInside(root, candidate) {
  const relative = path.relative(path.resolve(root), path.resolve(candidate));
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

async function entryOr(root, relative, outcomes, asDirectory = false) {
  const target = path.join(root, relative);
  try { return asDirectory ? await fs.promises.readdir(target, { withFileTypes: true }) : await fs.promises.lstat(target); }
  catch (error) { if (error.code !== 'ENOENT') outcomes.push({ relative, status: 'failed', code: error.code || error.message || 'error' }); return asDirectory ? [] : null; }
}

async function safeParent(sourceRoot, relative, linked, outcomes) {
  const parts = relative.split('/').filter(Boolean);
  let current = '';
  for (const part of parts) {
    current = current ? `${current}/${part}` : part;
    const stat = await entryOr(sourceRoot, current, outcomes);
    if (!stat) return false;
    if (stat.isSymbolicLink()) { linked.add(current); return false; }
    if (!stat.isDirectory()) return false;
  }
  return true;
}

async function collectSources(sourceRoot, outcomes) {
  const files = [];
  const linked = new Set();
  for (const relative of [...INHERIT_FILES, ...INHERIT_DIRECTORIES]) await collectEntry(sourceRoot, relative, files, linked, outcomes);
  if (await safeParent(sourceRoot, 'skills', linked, outcomes)) {
    for (const entry of await entryOr(sourceRoot, 'skills', outcomes, true)) if (entry.name !== 'synced') await collectEntry(sourceRoot, `skills/${entry.name}`, files, linked, outcomes);
  }
  if (await safeParent(sourceRoot, 'projects', linked, outcomes)) {
    for (const entry of await entryOr(sourceRoot, 'projects', outcomes, true)) {
      const relative = `projects/${entry.name}`;
      if (!(await safeParent(sourceRoot, relative, linked, outcomes))) continue;
      const stat = await entryOr(sourceRoot, relative, outcomes);
      if (!stat) continue;
      if (stat.isDirectory()) await collectEntry(sourceRoot, `${relative}/memory`, files, linked, outcomes);
      else linked.add(relative);
    }
  }
  return { files, linked: [...linked] };
}

async function collectEntry(sourceRoot, relative, files, linked, outcomes) {
  const parent = relative.split('/').slice(0, -1).join('/');
  if (parent && !(await safeParent(sourceRoot, parent, linked, outcomes))) return;
  const stat = await entryOr(sourceRoot, relative, outcomes);
  if (!stat) return;
  if (stat.isSymbolicLink()) { linked.add(relative); return; }
  if (!stat.isDirectory()) { if (stat.isFile()) files.push({ relative, mode: stat.mode & 0o777 }); return; }
  for (const entry of await entryOr(sourceRoot, relative, outcomes, true)) await collectEntry(sourceRoot, `${relative}/${entry.name}`, files, linked, outcomes);
}

async function readManifest(targetRoot) {
  let text;
  try {
    text = await fs.promises.readFile(path.join(targetRoot, MANIFEST), 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
  const parsed = JSON.parse(text);
  const entries = parsed && typeof parsed === 'object' && parsed.version === 1 && parsed.files && typeof parsed.files === 'object' && !Array.isArray(parsed.files) ? Object.entries(parsed.files) : null;
  if (!entries || !entries.every(([key, value]) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && key && !key.startsWith('/') && !key.split('/').includes('..'))) throw new Error('Unknown inherit manifest');
  return Object.fromEntries(entries);
}

function sha256(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

async function inheritOne({ sourceRoot, targetRoot, manifest, file, outcomes, signal, windows, created }) {
  const source = path.join(sourceRoot, file.relative);
  const realSource = await fs.promises.realpath(source);
  const realRoot = await fs.promises.realpath(sourceRoot);
  if (realSource !== realRoot && !isInside(realRoot, realSource)) {
    throw Object.assign(new Error('source escapes Claude directory'), { code: 'inherit_source_escape' });
  }
  let content = await fs.promises.readFile(source);
  if (signal?.aborted) throw Object.assign(new Error('cancelled'), { code: 'inherit_cancelled' });
  if (PLUGIN_JSON.has(file.relative)) {
    const text = rewriteJsonPaths(content.toString('utf8'), sourceRoot, targetRoot, windows);
    if (leftoverPath(text, sourceRoot, windows)) throw Object.assign(new Error('path left in plugin settings'), { code: 'inherit_path_left' });
    content = Buffer.from(text, 'utf8');
  }
  if (MEMORY_FILE.test(file.relative)) {
    const text = stripOriginSessionId(content.toString('utf8'));
    if (text !== content.toString('utf8')) content = Buffer.from(text, 'utf8');
  }
  const status = await inheritFile({ targetRoot, manifest, relative: file.relative, content, mode: file.mode, signal, created });
  outcomes.push({ relative: file.relative, status });
}

async function inheritFile({ targetRoot, manifest, relative, content, mode, signal, created }) {
  const directoryChecked = await ensureInside(targetRoot, path.dirname(relative), signal, { create: false });
  const target = path.join(targetRoot, relative);
  let stat = null;
  if (directoryChecked) {
    try {
      stat = await fs.promises.lstat(target);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  const known = Object.hasOwn(manifest, relative) ? manifest[relative] : null;
  const desired = sha256(content);
  if (stat?.isSymbolicLink()) return 'selfOwned';
  if (!stat) {
    if (known !== null) return 'selfDeleted';
    await writeCopy(targetRoot, relative, content, mode, signal, created);
    manifest[relative] = desired;
    return 'copied';
  }
  if (stat.isDirectory()) return 'selfOwned';
  const current = sha256(await fs.promises.readFile(target));
  if (known !== null && current === known) {
    if (desired === known) return 'kept';
    await writeCopy(targetRoot, relative, content, mode, signal);
    manifest[relative] = desired;
    return 'updated';
  }
  if (known === null && current === desired) {
    manifest[relative] = desired;
    return 'kept';
  }
  return known === null ? 'selfOwned' : 'selfModified';
}

async function writeCopy(targetRoot, relative, content, mode, signal, created) {
  await ensureInside(targetRoot, path.dirname(relative), signal, { created });
  if (signal?.aborted) throw cancelled();
  atomicFile.atomicWrite(fs, path.join(targetRoot, relative), content, process.platform === 'win32' ? 0o600 : mode);
}

async function ensureInside(root, relativeDirectory, signal, { created = [], create = true } = {}) {
  const realRoot = await fs.promises.realpath(root);
  let current = root;
  for (const part of relativeDirectory.split('/').filter(Boolean)) {
    current = path.join(current, part);
    let stat = null;
    try {
      stat = await fs.promises.lstat(current);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (!stat) {
      if (!create) return false;
      if (signal?.aborted) throw cancelled();
      try {
        await fs.promises.mkdir(current, { mode: 0o700 });
        created.push(current);
      } catch (mkdirError) {
        if (mkdirError.code !== 'EEXIST') throw mkdirError;
      }
      stat = await fs.promises.lstat(current);
    }
    if (stat.isSymbolicLink()) throw Object.assign(new Error('target directory is a link'), { code: 'inherit_target_link' });
    if (!stat.isDirectory()) throw Object.assign(new Error('target is not a directory'), { code: 'inherit_target_file' });
  }
  const realDirectory = await fs.promises.realpath(current);
  if (realDirectory !== realRoot && !isInside(realRoot, realDirectory)) {
    throw Object.assign(new Error('target escapes Claude account'), { code: 'inherit_target_escape' });
  }
  return true;
}

function stripOriginSessionId(text) {
  const lines = text.split(/(?<=\n)/);
  if (lines[0]?.trim() !== '---') return text;
  let end = -1;
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index].trim() === '---') { end = index; break; }
  }
  if (end < 0) return text;
  const kept = lines.filter((line, index) => index === 0 || index >= end || !ORIGIN_LINE.test(line));
  return kept.length === lines.length ? text : kept.join('');
}

function pathPrefix(value, root, windows = process.platform === 'win32') {
  const collapse = text => (windows ? text.replaceAll('/', '\\').toLowerCase() : text);
  const trimmedRoot = root.replace(/[\\/]+$/, '');
  const normalizedRoot = collapse(trimmedRoot);
  if (!collapse(value).startsWith(normalizedRoot)) return null;
  const rest = collapse(value).slice(normalizedRoot.length);
  if (rest && rest[0] !== '\\' && rest[0] !== '/') return null;
  return value.slice(trimmedRoot.length);
}

function rewriteJsonPaths(text, sourceRoot, targetRoot, windows = process.platform === 'win32') {
  const root = targetRoot.replace(/[\\/]+$/, '');
  return text.replace(LITERAL, (literal) => {
    let value;
    try {
      value = JSON.parse(literal);
    } catch {
      return literal;
    }
    if (typeof value !== 'string') return literal;
    const rest = pathPrefix(value, sourceRoot, windows);
    if (rest === null) return literal;
    return JSON.stringify(`${root}${rest}`);
  });
}

function leftoverPath(text, sourceRoot, windows = process.platform === 'win32') {
  const collapse = value => (windows ? value.replaceAll('/', '\\').toLowerCase() : value);
  const root = collapse(sourceRoot.replace(/[\\/]+$/, ''));
  return (text.match(LITERAL) || []).some((literal) => {
    try {
      const value = JSON.parse(literal);
      return typeof value === 'string' && collapse(value).includes(root);
    } catch {
      return false;
    }
  });
}

module.exports = { MANIFEST, hasManifest, inheritOption, inheritClaudeSettings, rewriteJsonPaths, pathPrefix };