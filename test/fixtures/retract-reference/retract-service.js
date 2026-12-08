'use strict';

const path = require('node:path');
const DmAttachments = require('../../../src/lib/dm-attachments');
const RetractSessionFile = require('../../../src/lib/retract-session-file');
const RetractClaudeDirectory = require('../../../src/lib/retract-claude-directory');
const RetractClaudeFiles = require('../../../src/lib/runners/retract-claude-files');
const eligibility = require('./round-eligibility');
const roundRows = require('./round-rows');
const { createSay } = require('../../../src/lib/logbook');

function failure(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function rowMetadata(row) { return row.metadata ? JSON.parse(row.metadata) : {}; }
function attachments(row) { const value = rowMetadata(row).attachments; return Array.isArray(value) ? value : []; }
function directMessage({ row, metadata }) { return row.role === 'user' && metadata.dm === true; }
function runtimeForOperation(before, selected, operation) {
  if (operation === 'regenerate' && !directMessage(selected)) {
    throw failure(409, 'regenerate_unavailable', '这一轮不是你发的，只能撤回');
  }
  return before.runtime;
}

class RetractService {
  constructor({ manager, store, archive, logbook, traces }) {
    this.traces = traces;
    this.manager = manager;
    this.store = store;
    this.archive = archive;
    this.say = createSay({ logbook, kind: 'retract' });
  }

  inspect(id) { return eligibility.inspect({ manager: this.manager, store: this.store, archive: this.archive }, id); }

  list(id) {
    const result = this.inspect(id);
    if (result.reason) return { rounds: [], reason: result.reason };
    const blocked = result.runtime.retractionBlocked();
    if (blocked) return { rounds: [], reason: blocked };
    const activeTurn = result.runtime.readTurnSnapshot?.()?.id;
    return { rounds: result.candidates.filter(candidate => directMessage(candidate)
      || candidate.metadata.retractBoundary.turnId !== activeTurn).map(({ row, metadata }) => ({
      messageId: row.id, clientMessageId: metadata.clientMessageId || null,
      turnId: metadata.executionTurnId || metadata.turn?.id || null,
      after: roundRows.count(roundRows.select(result.rows, row)),
      directMessage: directMessage({ row, metadata }),
    })) };
  }

  async retract(id, messageId, operation, onRemoved) {
    const cfg = this.manager.get(id);
    if (!cfg) throw failure(404, 'window_not_found', '没有这个窗口');
    if (!Number.isSafeInteger(messageId) || messageId < 1) throw failure(400, 'invalid_message_id', '消息编号不对');
    if (!this.store.msg.all.all(`dm-${id}`).some(row => row.id === messageId)) {
      throw failure(404, 'message_not_found', '没有这条消息');
    }
    const before = this.inspect(id);
    const selected = before.candidates.find(candidate => candidate.row.id === messageId);
    if (!selected) {
      let code = before.reason || 'round_unavailable';
      let message = code === 'unsupported_window' ? '这种窗口不能撤回' : '这一轮现在不能撤回';
      const row = before.rows.find(item => item.id === messageId);
      if (before.archived?.has(messageId)) {
        code = 'archived_round';
        message = '这一轮在旧原话档里，开机时会回填，暂时不能撤回';
      }
      else if (row?.role === 'user') {
        let data;
        try { data = rowMetadata(row); } catch { data = {}; }
        if (data?.dm && data.source !== 'telegram' && data.type !== 'command' && !data.interjection && !data.retractBoundary) {
          code = 'missing_boundary';
          message = '这一轮可能在撤回功能上线以前，或者开轮时读取失败，没记下从哪截，撤不了';
        }
      }
      throw failure(409, code, message);
    }
    const runtime = runtimeForOperation(before, selected, operation);
    const token = runtime.beginRetraction();
    if (!token) {
      const code = runtime.retractionBlocked() || 'session_busy';
      const message = code === 'shell_busy' ? '有一条命令还在跑，先停它'
        : code === 'background_busy' ? '有后台任务在跑或结果还没交回，先停它或等它交完'
          : code === 'compaction_busy' ? '窗口正在压缩会话，请等压缩结束' : '窗口正在处理会话，请等会话处理结束';
      throw failure(409, code, message);
    }
    let stopped = false;
    try {
      await runtime.stopForRetraction(token);
      stopped = true;
      const current = this.inspect(id);
      const candidate = current.candidates.find(item => item.row.id === messageId);
      if (!candidate) throw failure(409, 'round_unavailable', '这一轮的切点现在不可用');
      const rows = roundRows.select(current.rows, candidate.row);
      const messageIds = rows.map(row => row.id);
      const shellIds = rows.map(rowMetadata).filter(data => data?.type === 'command-output').map(data => data.id);
      const removedIds = new Set(messageIds);
      const messageRange = messageIds.reduce((range, value) => ({ min: Math.min(range.min, value), max: Math.max(range.max, value) }),
        { min: messageId, max: messageId });
      const rounds = roundRows.count(rows);
      const keptPaths = new Set(current.rows.filter(row => !removedIds.has(row.id))
        .flatMap(row => attachments(row).map(item => item.path)));
      const records = new Map();
      for (const row of rows) for (const record of attachments(row)) {
        if (!keptPaths.has(record.path)) records.set(record.path, record);
      }
      const originalRecords = attachments(candidate.row);
      const attachmentStore = originalRecords.length || records.size ? new DmAttachments(cfg.workDir, id) : null;
      const originals = attachmentStore ? attachmentStore.capture(originalRecords) : [];
      const captured = attachmentStore ? attachmentStore.capture([...records.values()]) : [];
      let session;
      try {
        session = new RetractSessionFile(runtime.currentSessionFile(), candidate.metadata.retractBoundary.runner,
          candidate.metadata.retractBoundary.boundary);
      } catch { throw failure(409, 'session_unavailable', '会话切点现在读不了或认不出来'); }
      let sidecars, emptyDirectory;
      try {
        if (candidate.metadata.retractBoundary.runner === 'claude') {
          sidecars = new RetractClaudeFiles(runtime.currentSessionFile(), session);
          if (session.removeWhenEmpty) emptyDirectory = new RetractClaudeDirectory(runtime.currentSessionFile());
        }
      } catch (error) {
        if (error.code === 'retained_agent_continued') throw failure(409, error.code, error.message);
        throw failure(409, 'sidecar_unavailable', '会话附属文件暂时无法安全判断');
      }
      let titleSnapshot = null, emptySnapshot = null;
      const originalSessionId = runtime.sessionId;
      try {
        session.apply();
        this.store.transaction(() => {
          this.archive.repository.deleteMessages(id, messageIds);
          attachmentStore?.deleteCaptured(captured);
          if (emptyDirectory) emptyDirectory.remove();
          else sidecars?.remove();
          titleSnapshot = runtime.clearRetractedTitle(messageIds);
          if (emptyDirectory) emptySnapshot = runtime.prepareEmptyClaude();
        })();
      } catch (error) {
        let restoreFailed = error.cleanupFailed === true;
        for (const restore of [() => { if (emptySnapshot) runtime.restoreEmptyClaude(emptySnapshot); }, () => runtime.restoreRetractedTitle(titleSnapshot),
          () => emptyDirectory ? emptyDirectory.restore() : sidecars?.restore(),
          () => attachmentStore?.restoreCaptured(captured), () => session.restore()]) {
          try { restore(); } catch { restoreFailed = true; }
        }
        throw failure(500, restoreFailed ? 'retract_restore_failed' : 'retract_storage_failed',
          restoreFailed ? '撤回失败，恢复数据也遇到错误' : '撤回失败，已恢复会话和附件');
      }
      runtime.removeRetractedQueue(messageIds, shellIds);
      let prewriteCleanupIncomplete = false;
      try { this.manager.discardHandoffPrewrite(id, '对话已撤回'); }
      catch { prewriteCleanupIncomplete = true; }
      const turnIds = [...new Set(rows.flatMap(row => {
        const data = rowMetadata(row);
        const turnId = data.executionTurnId || data.turn?.id;
        return turnId ? [turnId] : [];
      }))];
      const times = rows.map(row => row.ts).filter(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))
        .map(value => new Date(value).toISOString());
      const sidecarNames = emptyDirectory ? emptyDirectory.manifest() : sidecars?.manifest();
      const manifest = { messageIds, messageIdScope: 'reused_after_resend_use_before_resend', sessionId: originalSessionId, localSessionId: runtime.localSessionId,
        startedAt: times.sort()[0] || candidate.metadata.retractBoundary.startedAt, endedAt: new Date().toISOString(), turnIds,
        ...(prewriteCleanupIncomplete ? { prewriteCleanupIncomplete: true } : {}),
        ...(sidecarNames ? { sidecarCount: sidecarNames.length, sidecars: sidecarNames,
          retainedSidecars: emptyDirectory ? [] : sidecars.retainedManifest() } : {}) };
      try { this.say('info', JSON.stringify({ operation, messageCount: messageIds.length,
        attachmentBatches: new Set(captured.map(item => path.dirname(item.path))).size,
        toolResults: sidecarNames?.filter(item => item.kind === 'tool-results').length || 0,
        subagents: sidecarNames?.filter(item => item.kind === 'subagents').length || 0,
        minMessageId: messageRange.min, maxMessageId: messageRange.max,
        startedAt: manifest.startedAt, endedAt: manifest.endedAt, turnCount: turnIds.length,
        sessionId: manifest.sessionId, localSessionId: manifest.localSessionId }), { agent: id }); } catch { /* the book is gone */ }
      try { this.traces.clean(id, cfg, manifest); }
      catch { try { this.say('warn', '撤回清理 traces 失败：code=UNKNOWN count=1'); } catch {} }
      const result = { text: directMessage(candidate) ? candidate.row.content : '', clientMessageId: candidate.metadata.clientMessageId,
        attachments: directMessage(candidate) ? originals.map(item => ({
          name: item.name, type: item.type, data: item.bytes.toString('base64'),
        })) : [], rounds, manifest };
      if (onRemoved) await onRemoved(result);
      return result;
    } catch (error) {
      if (error.status) {
        if (stopped && error.status >= 500) error.message += '；已经停下了，你插的那句会照停下以后的规矩接着发';
        throw error;
      }
      const previous = error.code === 'retract_previous_stop_failed';
      const stopFailure = previous || error.code === 'retract_stop_timeout' || error.code === 'retract_stop_failed';
      const detail = previous ? '上次停进程没收干净，重启这个窗口后再撤'
        : stopFailure ? '旧进程没退干净，撤回失败' : '撤回失败';
      throw failure(500, stopFailure ? error.code : 'retract_failed',
        `${detail}；已经停下了，你插的那句会照停下以后的规矩接着发`);
    } finally {
      try { runtime.endRetraction(token); }
      catch { this.say('warn', `window=${id} code=retract_queue_restart_failed`); }
    }
  }
}

module.exports = RetractService;
