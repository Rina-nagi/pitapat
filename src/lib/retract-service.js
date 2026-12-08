'use strict';

const path = require('node:path');
const DmAttachments = require('./dm-attachments');
const RetractSessionFile = require('./retract-session-file');
const RetractClaudeDirectory = require('./retract-claude-directory');
const RetractClaudeFiles = require('./runners/retract-claude-files');
const RetractTiming = require('./retract-timing');
const eligibility = require('./round-eligibility');
const roundRows = require('./round-rows');
const roundPage = require('./round-page');
const { pageLimit } = require('./list-page');
const { createSay } = require('./logbook');

function failure(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function attachments(row, parse) { const value = parse(row).attachments; return Array.isArray(value) ? value : []; }
function directMessage({ row, metadata }) { return row.role === 'user' && metadata.dm === true; }
function busyFailure(code) {
  const message = code === 'shell_busy' ? '有一条命令还在跑，先停它'
    : code === 'background_busy' ? '有后台任务在跑或结果还没交回，先停它或等它交完'
      : code === 'compaction_busy' ? '窗口正在压缩会话，请等压缩结束' : '窗口正在处理会话，请等会话处理结束';
  return failure(409, code, message);
}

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

  inspect(id, parse, targetId) {
    return eligibility.inspect({ manager: this.manager, store: this.store, archive: this.archive, parse, targetId,
      warn: (agent, reason) => this.say('warn', `回退读取全部消息：${reason}`, { agent }) }, id);
  }

  page(id, from, limit) {
    return roundPage({ manager: this.manager, store: this.store, archive: this.archive }, id, from, pageLimit(limit));
  }

  findCandidate(id, messageId, operation) {
    const cfg = this.manager.get(id);
    if (!cfg) throw failure(404, 'window_not_found', '没有这个窗口');
    if (!Number.isSafeInteger(messageId) || messageId < 1) throw failure(400, 'invalid_message_id', '消息编号不对');
    const original = this.store.db.prepare('SELECT id, role, metadata FROM messages WHERE channel = ? AND id = ?')
      .get(`dm-${id}`, messageId);
    if (!original) {
      throw failure(404, 'message_not_found', '没有这条消息');
    }
    const before = this.inspect(id, undefined, messageId);
    const selected = before.candidates.find(candidate => candidate.row.id === messageId);
    if (!selected) {
      let code = before.reason || 'round_unavailable';
      let message = code === 'unsupported_window' ? '这种窗口不能撤回' : '这一轮现在不能撤回';
      const row = before.reason === 'unsupported_window' ? null : before.rows.find(item => item.id === messageId) || original;
      if (before.archived?.has(messageId)) {
        code = 'archived_round';
        message = '这一轮在旧原话档里，开机时会回填，暂时不能撤回';
      }
      else if (row?.role === 'user') {
        let data;
        try { data = before.parse ? before.parse(row) : row.metadata ? JSON.parse(row.metadata) : {}; } catch { data = {}; }
        if (data?.dm && data.source !== 'telegram' && data.type !== 'command' && !data.interjection && !data.retractBoundary) {
          code = 'missing_boundary';
          message = '这一轮可能在撤回功能上线以前，或者开轮时读取失败，没记下从哪截，撤不了';
        }
      }
      throw failure(409, code, message);
    }
    if (eligibility.invalidMetadata(before) || eligibility.unsafeAttachments(this.store, id, before, selected)) {
      throw failure(409, 'round_unavailable', '这一轮现在不能撤回');
    }
    const runtime = runtimeForOperation(before, selected, operation);
    return { cfg, before, selected, runtime };
  }

  one(id, messageId) {
    const { before, selected, runtime } = this.findCandidate(id, messageId, 'retract');
    const blocked = runtime.retractionBlocked();
    if (blocked) throw busyFailure(blocked);
    const active = runtime.readTurnSnapshot?.()?.id;
    if (!directMessage(selected) && selected.metadata.retractBoundary.turnId === active) {
      throw failure(409, 'round_unavailable', '这一轮现在不能撤回');
    }
    const { row, metadata } = selected;
    return { round: { messageId: row.id, clientMessageId: metadata.clientMessageId || null,
      turnId: metadata.executionTurnId || metadata.turn?.id || null,
      directMessage: directMessage(selected), after: roundRows.count(roundRows.select(before.rows, row, before.parse), before.parse) } };
  }

  async retract(id, messageId, operation, onRemoved) {
    const timing = new RetractTiming(this.say, id, messageId, operation);
    let runtime, token, stopped = false, caught;
    try {
      const found = timing.measure('readMs', () => this.findCandidate(id, messageId, operation));
      runtime = found.runtime;
      token = runtime.beginRetraction();
      if (!token) throw busyFailure(runtime.retractionBlocked() || 'session_busy');
      await timing.stop(() => runtime.stopForRetraction(token));
      stopped = true;
      const cut = timing.measure('readMs', () => this._prepareCut(id, messageId, found));
      this._applyCut(id, cut, runtime, timing);
      const result = this._finishCut(id, found.cfg, cut, runtime, timing, operation);
      if (onRemoved) await onRemoved(result);
      return result;
    } catch (error) {
      caught = token ? this._operationFailure(error, stopped) : error;
      throw caught;
    } finally {
      if (token) {
        try { runtime.endRetraction(token); }
        catch { this.say('warn', `window=${id} code=retract_queue_restart_failed`); }
      }
      timing.finish(caught);
    }
  }

  _operationFailure(error, stopped) {
    if (error.status) {
      if (stopped && error.status >= 500) error.message += '；已经停下了，你插的那句会照停下以后的规矩接着发';
      return error;
    }
    const previous = error.code === 'retract_previous_stop_failed';
    const stopFailure = previous || error.code === 'retract_stop_timeout' || error.code === 'retract_stop_failed';
    const detail = previous ? '上次停进程没收干净，重启这个窗口后再撤'
      : stopFailure ? '旧进程没退干净，撤回失败' : '撤回失败';
    return failure(500, stopFailure ? error.code : 'retract_failed',
      `${detail}；已经停下了，你插的那句会照停下以后的规矩接着发`);
  }

  _captureAttachments(id, cfg, current, candidate, rows, messageIds) {
    const removedIds = new Set(messageIds);
    const possibleRecords = rows.flatMap(row => attachments(row, current.parse));
    const paths = [...new Set(possibleRecords.map(record => record.path))];
    if (paths.length && eligibility.invalidRetainedMetadata(this.store, id, messageIds)) {
      throw new Error('invalid retained message metadata');
    }
    const kept = paths.length ? this.store.db.prepare(`SELECT id, metadata FROM messages
      WHERE channel = ? AND json_type(CASE WHEN metadata IS NULL OR metadata = '' THEN '{}' ELSE metadata END, '$.attachments') = 'array' AND EXISTS (
        SELECT 1 FROM json_each(metadata, '$.attachments') attachment
        JOIN json_each(?) wanted ON attachment.type = 'object'
          AND json_extract(attachment.value, '$.path') = wanted.value
      )`).all(`dm-${id}`, JSON.stringify(paths)) : [];
    const keptPaths = new Set(kept.filter(row => !removedIds.has(row.id))
      .flatMap(row => attachments(row, current.parse).map(item => item.path)));
    const records = new Map();
    for (const record of possibleRecords) if (!keptPaths.has(record.path)) records.set(record.path, record);
    const originalRecords = attachments(candidate.row, current.parse);
    const attachmentStore = originalRecords.length || records.size ? new DmAttachments(cfg.workDir, id) : null;
    const originals = attachmentStore ? attachmentStore.capture(originalRecords) : [];
    const captured = attachmentStore ? attachmentStore.capture([...records.values()]) : [];
    return { attachmentStore, originals, captured };
  }

  _prepareCut(id, messageId, { cfg, before, runtime }) {
    const current = this.inspect(id, before.parse, messageId);
    const candidate = current.candidates.find(item => item.row.id === messageId);
    if (!candidate) throw failure(409, 'round_unavailable', '这一轮的切点现在不可用');
    const rows = roundRows.select(current.rows, candidate.row, current.parse);
    const messageIds = rows.map(row => row.id);
    const shellIds = rows.map(current.parse).filter(data => data?.type === 'command-output').map(data => data.id);
    const rounds = roundRows.count(rows, current.parse);
    const captured = this._captureAttachments(id, cfg, current, candidate, rows, messageIds);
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
    return { current, candidate, rows, messageIds, shellIds, rounds, ...captured,
      session, sidecars, emptyDirectory, originalSessionId: runtime.sessionId };
  }

  _applyCut(id, cut, runtime, timing) {
    const { session, messageIds, attachmentStore, captured, emptyDirectory, sidecars } = cut;
    let titleSnapshot = null, emptySnapshot = null;
    try {
      timing.measure('sessionMs', () => session.apply());
      timing.measure('databaseMs', () => this.store.transaction(() => {
        this.archive.repository.deleteMessages(id, messageIds);
        timing.measure('tracesMs', () => {
          attachmentStore?.deleteCaptured(captured);
          if (emptyDirectory) emptyDirectory.remove();
          else sidecars?.remove();
          titleSnapshot = runtime.clearRetractedTitle(messageIds);
          if (emptyDirectory) emptySnapshot = runtime.prepareEmptyClaude();
        });
      })());
    } catch (error) {
      let restoreFailed = error.cleanupFailed === true;
      for (const [phase, restore] of [
        ['tracesMs', () => { if (emptySnapshot) runtime.restoreEmptyClaude(emptySnapshot); }],
        ['tracesMs', () => runtime.restoreRetractedTitle(titleSnapshot)],
        ['tracesMs', () => emptyDirectory ? emptyDirectory.restore() : sidecars?.restore()],
        ['tracesMs', () => attachmentStore?.restoreCaptured(captured)],
        ['sessionMs', () => session.restore()]]) {
        try { timing.measure(phase, restore); } catch { restoreFailed = true; }
      }
      throw failure(500, restoreFailed ? 'retract_restore_failed' : 'retract_storage_failed',
        restoreFailed ? '撤回失败，恢复数据也遇到错误' : '撤回失败，已恢复会话和附件');
    }
  }

  _manifest(cut, runtime, prewriteCleanupIncomplete) {
    const { current, candidate, rows, messageIds, emptyDirectory, sidecars, originalSessionId } = cut;
    const turnIds = [...new Set(rows.flatMap(row => {
      const data = current.parse(row);
      const turnId = data.executionTurnId || data.turn?.id;
      return turnId ? [turnId] : [];
    }))];
    const times = rows.map(row => row.ts).filter(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))
      .map(value => new Date(value).toISOString());
    const sidecarNames = emptyDirectory ? emptyDirectory.manifest() : sidecars?.manifest();
    return { messageIds, messageIdScope: 'reused_after_resend_use_before_resend', sessionId: originalSessionId, localSessionId: runtime.localSessionId,
      startedAt: times.sort()[0] || candidate.metadata.retractBoundary.startedAt, endedAt: new Date().toISOString(), turnIds,
      ...(prewriteCleanupIncomplete ? { prewriteCleanupIncomplete: true } : {}),
      ...(sidecarNames ? { sidecarCount: sidecarNames.length, sidecars: sidecarNames,
        retainedSidecars: emptyDirectory ? [] : sidecars.retainedManifest() } : {}) };
  }

  _recordRemoval(id, cut, manifest, operation) {
    const { messageIds, captured } = cut;
    const messageRange = messageIds.reduce((range, value) => ({ min: Math.min(range.min, value), max: Math.max(range.max, value) }),
      { min: cut.candidate.row.id, max: cut.candidate.row.id });
    try { this.say('info', JSON.stringify({ operation, messageCount: messageIds.length,
      attachmentBatches: new Set(captured.map(item => path.dirname(item.path))).size,
      toolResults: manifest.sidecars?.filter(item => item.kind === 'tool-results').length || 0,
      subagents: manifest.sidecars?.filter(item => item.kind === 'subagents').length || 0,
      minMessageId: messageRange.min, maxMessageId: messageRange.max,
      startedAt: manifest.startedAt, endedAt: manifest.endedAt, turnCount: manifest.turnIds.length,
      sessionId: manifest.sessionId, localSessionId: manifest.localSessionId }), { agent: id }); } catch { /* the book is gone */ }
  }

  _finishCut(id, cfg, cut, runtime, timing, operation) {
    const prewriteCleanupIncomplete = timing.measure('tracesMs', () => {
      runtime.removeRetractedQueue(cut.messageIds, cut.shellIds);
      try { this.manager.discardHandoffPrewrite(id, '对话已撤回'); return false; }
      catch { return true; }
    });
    const manifest = this._manifest(cut, runtime, prewriteCleanupIncomplete);
    this._recordRemoval(id, cut, manifest, operation);
    try { timing.measure('tracesMs', () => this.traces.clean(id, cfg, manifest)); }
    catch { try { this.say('warn', '撤回清理 traces 失败：code=UNKNOWN count=1'); } catch {} }
    const { candidate, originals, rounds } = cut;
    return { text: directMessage(candidate) ? candidate.row.content : '', clientMessageId: candidate.metadata.clientMessageId,
      attachments: directMessage(candidate) ? originals.map(item => ({
        name: item.name, type: item.type, data: item.bytes.toString('base64'),
      })) : [], rounds, manifest };
  }
}

module.exports = RetractService;
