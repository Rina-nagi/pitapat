'use strict';

const conversationScope = require('../../kit/core/conversationArchive/conversationScope');
const { stripHeader } = require('./handoff-file');
const { productsForWindow } = require('./handoff-products');
const { readHandoff } = require('./session-handoff');
const { memorySwitches } = require('./workspace-validation');
const dmLivesAtHome = require('./dm-lives-at-home');
const homeMemory = require('./home-memory');

const REJECTION_CODES = new Set(['content_required', 'invalid_field', 'too_long', 'too_many_keys',
  'quote_not_found', 'not_callable', 'similar', 'invalid_bonus']);
const WRITE_CODES = new Set(['archive_not_ready', 'archive_unavailable', 'word_list_unavailable']);

function warn(manager, config, code, index) {
  try {
    manager._say?.('warn', `换窗记忆条目未写入 code=${code}${index === undefined ? '' : ` 第${index + 1}条`}`,
      { agent: config.id, kind: 'handoff-memory-entries' });
  } catch { /* A failed diagnostic must not affect the session or its opening. */ }
}

// 写成了，但有连线没连上；这行不是「未写入」，不用 warn 那句话。
function note(manager, config, text) {
  try {
    manager._say?.('warn', text, { agent: config.id, kind: 'handoff-memory-entries' });
  } catch { /* A failed diagnostic must not affect the session or its opening. */ }
}

function localScope(manager, scope, report) {
  try {
    const code = manager.deps.archiveLocality(manager.deps.homeKind,
      manager.list().filter(window => window.workspace === scope.workspaceId));
    if (code) { report(code); return false; }
    return true;
  } catch {
    report('locality_unavailable');
    return false;
  }
}

async function writeEntries(manager, config, scope, fsImpl, file, report) {
  let phase = 'read_failed';
  try {
    const raw = readHandoff(fsImpl, file, 0);
    const body = stripHeader(raw);
    if (body === raw) { report('invalid_header'); return; }
    phase = 'invalid_entries';
    const block = /^```json[ \t]*\r?\n([\s\S]*?)^```[ \t]*\r?$/m.exec(body);
    const items = block && JSON.parse(block[1]);
    if (!Array.isArray(items)) { report(phase); return; }
    if (items.length > 5) { report('too_many_entries'); return; }

    const accepted = [];
    const positions = [];
    for (const [index, item] of items.entries()) {
      if (typeof item?.quote !== 'string' || !item.quote.trim()) {
        report('quote_required', index);
        continue;
      }
      positions.push(index);
      accepted.push(item);
    }
    if (accepted.length === 0) return;

    phase = 'write_failed';
    const results = dmLivesAtHome(manager.deps.homeKind, config)
      ? await homeMemory.write(manager.deps.getHomeBridge(), config, accepted)
      : manager.deps.getMemory().write(scope, accepted, { source: 'hand' });
    for (const [index, result] of results.entries()) {
      if (result.rejected) report(REJECTION_CODES.has(result.code) ? result.code : 'entry_rejected', positions[index]);
      for (const to of result.droppedLinks || []) {
        note(manager, config, `换窗记忆条目的连线没连上 entry=#${result.id} to=#${to}`);
      }
    }
  } catch (error) {
    report(phase === 'write_failed' && (WRITE_CODES.has(error?.code)
      || ['home_unreachable', 'home_rejected'].includes(error?.code)) ? error.code : phase);
  }
}

// 条目写完（或者没写成、文件读不成、白卷）以后，都按全库比例重扫一遍触发词；
// 重扫抛错只记一行，不影响换窗、开场和条目写入的结果。
function rescanTriggers(manager, config, scope) {
  try {
    for (const item of manager.deps.getMemory().rescanTriggers(scope) || []) {
      try {
        manager._say?.('info', `触发词降成别名：entry=${item.entryId} demoted=${item.demoted}`,
          { agent: config.id, kind: 'handoff-memory-entries' });
      } catch { /* 日志失败不影响结果。 */ }
    }
  } catch {
    warn(manager, config, 'rescan_failed');
  }
}

async function indexEntries(manager, config, fsImpl, file) {
  const report = (code, index) => warn(manager, config, code, index);
  const scope = conversationScope({ workspace: config.workspace });
  if (!scope) { report('workspace_required'); return; }
  const home = dmLivesAtHome(manager.deps.homeKind, config);
  if (!home && !localScope(manager, scope, report)) return;
  if (file) await writeEntries(manager, config, scope, fsImpl, file, report);
  if (!home) rescanTriggers(manager, config, scope);
}

// 这个窗口本该有一份条目产物（陪伴、工作+陪伴）吗：认不出模式就当没有。
function expectsEntries(config) {
  try {
    return productsForWindow(config).some((product) => product.role === 'entries');
  } catch {
    return false;
  }
}

function finishHandoffEntries(manager, config, fsImpl, file, switched) {
  if (!switched) {
    // The fork may already have been marked used before a brain replacement failed.
    // In that case its owner no longer has a record to roll back this file.
    if (!file) return;
    try { fsImpl.unlinkSync(file); }
    catch (error) { if (error.code !== 'ENOENT') warn(manager, config, 'cleanup_failed'); }
    return;
  }
  // 记忆库关着：预写时开关开着写好了一份也不入库，触发词也不重扫。
  if (!memorySwitches(config.memory).library) return;
  if (!file && !expectsEntries(config)) return;
  setImmediate(() => { void indexEntries(manager, config, fsImpl, file).catch(() => warn(manager, config, 'write_failed')); });
}

module.exports = finishHandoffEntries;