'use strict';

const fs = require('node:fs');
const { collectPending } = require('./compact-thread-log');
const { pendingSection } = require('./pi-handoff-content');
const path = require('node:path');
const washDirectories = require('../../kit/core/wash-dirs/washDirectories');
const readSessionTail = require('../../kit/import/readSessionTail');
const withDeadline = require('../../kit/import/withDeadline');
const { capabilitiesFor, washProfileFor } = require('./runners');
const { metadata, replaceWithHeader, stripHeader, summaryBeforeDetails } = require('./handoff-file');
const { sideIdentityLine } = require('./side-briefing');
const { productsFor } = require('./handoff-products');
const { WASH_INTERRUPTED } = require('./wash-auto-ending');

const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const NO_RECORD = '上一个会话的完整记录找不到了。';
const OTHER_ACCOUNT_RECORD = '上一个会话的记录留在上一个号那边，没带过来。';
const HANDOFF_REWRITE_DETAILS = Object.freeze({
  no_file: '没有写出文件',
  invalid_file: '写出来的不是普通文件',
  empty_file: '写出来是空的',
  stale_file: '文件不是这次写的',
});

function failure(reason, detail) {
  const error = new Error(reason);
  error.washReason = reason;
  if (detail) error.washDetail = detail;
  return error;
}

function hasResumableContent(config, runtime) {
  return capabilitiesFor(config.runner).resume && runtime.currentSessionHasContent();
}

function currentSessionFile(fsImpl, config, runtime) {
  if (!capabilitiesFor(config.runner).sessionFile) return null;
  const file = typeof runtime.currentSessionFile === 'function'
    ? runtime.currentSessionFile()
    : null;
  if (typeof file === 'string' && path.isAbsolute(file)) return file;
  return washProfileFor(config).findSessionFile(fsImpl, runtime);
}

function requiredSessionFile(fsImpl, file) {
  if (typeof file !== 'string' || !path.isAbsolute(file)) throw failure('record_file_unavailable');
  try {
    if (!fsImpl.statSync(file).isFile()) throw failure('record_file_unavailable');
  } catch (error) {
    if (error.washReason) throw error;
    throw failure('record_file_unavailable');
  }
  return file;
}

async function readOldConversation({ fsImpl, config, runtime, separateSummary = false, afterTime }) {
  try {
    const file = requiredSessionFile(fsImpl, currentSessionFile(fsImpl, config, runtime));
    const conversation = await washProfileFor(config).readConversation(file, { fsImpl, separateSummary, afterTime });
    if (separateSummary && ['invalid-json', 'invalid-message', 'broken-chain']
      .some(label => conversation.skipped[label])) return null;
    return Array.isArray(conversation.messages) && conversation.messages.length ? conversation : null;
  } catch {
    return null;
  }
}

function readHandoff(fsImpl, handoffPath, startedAt) {
  let stats;
  try {
    stats = fsImpl.lstatSync(handoffPath);
  } catch (error) {
    if (error.code === 'ENOENT') throw failure('no_file');
    throw error;
  }
  if (!stats.isFile() || stats.isSymbolicLink()) throw failure('invalid_file');
  if (stats.size === 0) throw failure('empty_file');
  if (stats.mtimeMs <= startedAt) throw failure('stale_file');
  const handoff = fsImpl.readFileSync(handoffPath, 'utf8');
  if (!handoff.trim()) throw failure('empty_file');
  return handoff;
}

function* handoffRecords(fsImpl, washDirs, workDir, id, sinceMs) {
  try {
    const dir = washDirs(workDir, id).handoff;
    const files = fsImpl.readdirSync(dir).filter((f) => f.endsWith('.md'))
      .map((file) => ({ file, full: path.join(dir, file) }))
      .map((entry) => {
        try { return { ...entry, mtimeMs: fsImpl.statSync(entry.full).mtimeMs }; }
        catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const { full, mtimeMs } of files) {
      try {
        yield { text: stripHeader(readHandoff(fsImpl, full, sinceMs)), mtimeMs, file: full };
      } catch {}
    }
    return null;
  } catch {
    return null;
  }
}

function readLatestHandoffRecord(fsImpl, washDirs, workDir, id, sinceMs) {
  for (const record of handoffRecords(fsImpl, washDirs, workDir, id, sinceMs)) {
    if (record.text.trim()) return record;
  }
  return null;
}

function readLatestHandoff(fsImpl, washDirs, workDir, id, sinceMs) {
  return handoffRecords(fsImpl, washDirs, workDir, id, sinceMs).next().value?.text ?? null;
}

function sessionStartedAt(runtime) {
  try {
    const sessions = typeof runtime?.listSessions === 'function'
      ? runtime.listSessions().sessions : (runtime?.sessions || []);
    const entry = [...(Array.isArray(sessions) ? sessions : [])].reverse()
      .find(item => item.localSessionId === runtime.localSessionId) || sessions.at(-1);
    const ms = Date.parse(entry?.startedAt);
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

function createHandoffRequest(config, runtime, options = {}) {
  const fsImpl = options.fsImpl || fs;
  const now = options.now || Date.now;
  const startedAt = options.startedAt ?? now();
  const appRoot = options.appRoot || path.resolve(__dirname, '..', '..');
  const product = options.product || productsFor(config.compactKind)[0];
  const timestamp = new Date(startedAt).toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const directory = washDirectories(config.workDir, config.id).handoff;
  const handoffPath = options.handoffPath || path.join(directory,
    ...(product.role === 'pointer' || product.role === 'entries' ? [product.name] : []), `${timestamp}.md`);
  const skillPath = path.join(appRoot, 'kit', 'seat', 'skills', product.skill, 'SKILL.md');
  const messagePath = path.join(appRoot, 'kit', 'seat', 'wash-message.md');
  const fallbackPath = path.join(appRoot, 'kit', 'seat', 'recall-fallback.md');
  const prompt = fsImpl.readFileSync(messagePath, 'utf8')
    .replaceAll('{{skill}}', skillPath)
    .replaceAll('{{path}}', handoffPath);
  const side = config.side && config.side.collected !== true ? config.side : null;
  const identity = side ? `${sideIdentityLine({ sideName: config.displayName, name: config.mouseName,
    branch: side.branch, parentThread: side.parentThread })}交接里写的身份和这句对不上时，以这句为准。` : null;
  // 这段会话压缩块里待认领的归线行，换窗时带给写交接的那个会话整理。
  const pendingLines = product.pendingLines
    ? collectPending(fsImpl, config.workDir, config.id, { sinceMs: sessionStartedAt(runtime) })
    : [];
  return { startedAt, timestamp, handoffPath, fallbackPath, prompt, identity, skillPath, pendingLines };
}

async function withTimeout(work, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      work,
      new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(failure('timeout')), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function writeHandoff(manager, id, { fsImpl, request, sessionChangeToken, deadline, progress }) {
  const { startedAt, handoffPath, prompt, skillPath } = request;
  // Foreground fallback only — Claude prewrite receives request.prompt verbatim; Pi builds its own.
  const selfWritePrompt = prompt.replace('。写完就好，不用再回复别的。',
    '。手上没做完的先别做，写进交接里。写完就好，不用再回复别的。')
    + (pendingSection(request.pendingLines) ? `\n\n${pendingSection(request.pendingLines)}` : '');
  fsImpl.mkdirSync(path.dirname(handoffPath), { recursive: true });
  return withDeadline(async () => {
    const first = await manager.sendBackgroundMessage(
      id, selfWritePrompt, { showReply: false, sessionChangeToken, caller: 'wash', handoffSkill: skillPath },
    );
    if (first?.interrupted) throw failure(WASH_INTERRUPTED);
    if (Date.now() >= deadline) throw failure('timeout');
    try {
      return readHandoff(fsImpl, handoffPath, startedAt);
    } catch (error) {
      const detail = HANDOFF_REWRITE_DETAILS[error.washReason];
      if (!detail) throw error;
      progress({ type: 'wash', phase: 'rewrite', reason: error.washReason });
      const rewrite = `【App 的提醒，不是她说的话】交接没写成：${detail}。照前面那段重写一份，存到：${handoffPath}。写完就好，不用再回复别的。`;
      if (Date.now() >= deadline) throw failure('timeout');
      const again = await manager.sendBackgroundMessage(
        id, rewrite, { showReply: false, sessionChangeToken, caller: 'wash', handoffSkill: skillPath },
      );
      if (again?.interrupted) throw failure(WASH_INTERRUPTED);
      if (Date.now() >= deadline) throw failure('timeout');
      return readHandoff(fsImpl, handoffPath, startedAt);
    }
  }, { deadline, timeoutError: () => failure('timeout') });
}

function recordLine({ sessionFile, crossedAccount = false }) {
  if (crossedAccount) return OTHER_ACCOUNT_RECORD;
  return sessionFile ? `上一个会话的完整记录在：${sessionFile}。` : NO_RECORD;
}

function withHandoffHeader({ fsImpl, config, runtime, handoffPath, handoff, sessionFile, now, startedAt, say, requireClean = false }) {
  if (productsFor(config.compactKind).length === 1 && !washProfileFor(config).handoffHeader) return handoff;
  const headed = replaceWithHeader(fsImpl, handoffPath, handoff,
    metadata(runtime, sessionFile, now(), startedAt));
  if (!headed.error) return headed.handoff;
  say?.('warn', `wash handoff header failed: code=${headed.error.code || headed.error.name || 'Error'}`, { agent: config.id });
  if (!requireClean) return headed.handoff;
  try { fsImpl.unlinkSync(handoffPath); } catch {}
  throw failure('failed');
}

function handoffSummary(fsImpl, { handoff, handoffPath, fallbackPath, sessionFile, identity = null, crossedAccount = false }) {
  const sharedFallback = fsImpl.readFileSync(fallbackPath, 'utf8')
    .trimEnd().replaceAll('{{full}}', handoffPath);
  const location = [
    `这份交接的文件在：${handoffPath}。${recordLine({ sessionFile, crossedAccount })}`,
    '先核一遍现场再接着做；结果还不知道的动作先查，不直接重做。',
    sharedFallback,
  ].join('\n');
  const summary = `${summaryBeforeDetails(handoff)}\n\n${location}`;
  return identity ? `${identity}\n\n${summary}` : summary;
}

function mechanicalSummary({ fsImpl, appRoot, reason, sessionFile, crossedAccount = false }) {
  const full = crossedAccount ? '' : (sessionFile || '');
  const fallback = fsImpl.readFileSync(path.join(appRoot, 'kit', 'seat', 'recall-fallback.md'), 'utf8')
    .trimEnd().replaceAll('{{full}}', full);
  return [`上一个模型没写成交接（原因：${reason}）。`, recordLine({ sessionFile, crossedAccount }), fallback].join('\n');
}

// A claude or pi prewrite is measured on its session file from the fork point on, with the
// ruler a plain wash carries: talk, tool calls with their input and result, and thinking.
function sessionStaleReason({ fsImpl, config, record, read }) {
  let tail;
  try {
    tail = read(record.sourceFile, config.runner,
      { ...washProfileFor(config).readTailOptions(fsImpl), afterEntryId: record.afterEntryId });
  } catch (error) { return `原话起点不可用：${error.message}`; }
  return tail.estimatedTokens > readSessionTail.KEEP_RECENT_TOKENS
    ? `预写之后的原话约 ${tail.estimatedTokens} tokens，超过普通换窗带的 ${readSessionTail.KEEP_RECENT_TOKENS}` : null;
}

module.exports = {
  DEFAULT_TIMEOUT_MS, failure, hasResumableContent, currentSessionFile, requiredSessionFile, readOldConversation,
  readHandoff, readLatestHandoff, readLatestHandoffRecord, createHandoffRequest, withTimeout,
  writeHandoff, withHandoffHeader, handoffSummary, mechanicalSummary, sessionStaleReason,
};
