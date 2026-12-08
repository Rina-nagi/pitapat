'use strict';

const fs = require('node:fs');
const washDirectories = require('../../kit/core/wash-dirs/washDirectories');
const estimateMessageTokens = require('../../kit/import/estimateMessageTokens');
const planImport = require('../../kit/import/planImport');
const writeClaude = require('../../kit/import/toClaudeCodeSession');
const writePi = require('../../kit/import/toPiSession');
const { readLatestHandoffRecord, readOldConversation } = require('./session-handoff');
const { washLimit } = require('./auto-wash');
const { capabilitiesFor } = require('./runners');
const { conversationRelay } = require('./workspace-validation');
const forgeWashedSession = require('./wash-forge');
const dmLivesAtHome = require('./dm-lives-at-home');
const readHomeOriginals = require('./companion-home-originals');

const CONTENT_NAMES = { messages: '对话消息', messages_and_tools: '对话消息和工具记录' };
const carriedName = carried => CONTENT_NAMES[carried.fallback ? 'messages' : carried.content];
const carriedTail = carried => (carried.truncated ? '更早的装不下，没带。' : '')
  + (carried.fallback ? '原来的会话读不出来，这回只带了对话消息。' : '');
const NOTHING_TO_CARRY = '没有找到可带的聊天记录';
const outcome = ({ content, count, truncated, fallback }, reason = null) => ({ ok: true, content, count, truncated, fallback, reason });

class CompanionCarry {
  constructor({ manager, workspace, conversationArchive, historyPager, windowSize, notice, say }) {
    this.manager = manager;
    this.workspace = workspace;
    this.archive = conversationArchive;
    this.historyPager = historyPager;
    this.windowSize = windowSize;
    this.notice = notice;
    this.say = say;
  }

  settings(id) {
    const workspaceId = this.manager.get(id)?.workspace;
    return conversationRelay(this.workspace?.workspaces().find(row => row.id === workspaceId));
  }

  enabled(id) { return this.settings(id)?.enabled === true; }

  mains(id) {
    const config = this.manager.get(id), identity = this.manager.deps?.identity;
    const local = this.manager.list().filter(row => row.workspace === config.workspace && !row.side && !row.bridged);
    const relay = identity?.relayFor(config.workspaceIdentity?.id, this.manager);
    if (!relay) return local;
    const bridge = this.manager.deps?.getHomeBridge?.();
    if (bridge?.config?.kind !== 'mousecrew') return identity.relay.windows(config.workspaceIdentity.id, this.manager);
    return relay.windows.map(window => (window.device === bridge.rosterDevice()
      ? local.find(row => row.homeIdentity?.id === window.id) : null)
      || { id: window.id, displayName: window.displayName, workspace: config.workspace, homeIdentity: { id: window.id } });
  }

  limit(config, runtime, contextWindow) {
    const limit = washLimit(config, runtime.status());
    return limit === null ? contextWindow : Math.min(contextWindow, limit - 30000);
  }

  async capacity(config) {
    let size;
    try { size = await this.windowSize(config); } catch {}
    return Number.isInteger(size) && size > 0 ? size : 40000;
  }

  latest(windows) {
    let latest = null;
    for (const window of windows) {
      if (window.bridged || !window.workDir) continue;
      const handoff = readLatestHandoffRecord(fs, washDirectories, window.workDir, window.id, 0);
      if (handoff && (!latest || handoff.mtimeMs > latest.mtimeMs)) latest = { ...handoff, window };
    }
    return latest;
  }

  originals(config, windows, handoff, messageRowId, contextWindow, signal) {
    const bridge = this.manager.deps?.getHomeBridge?.();
    if (dmLivesAtHome(bridge?.config.kind, config) || this.manager.deps?.identity?.relayFor(config.workspaceIdentity?.id, this.manager)) {
      const readPage = (window, before, signal) => {
        if (!dmLivesAtHome(bridge?.config.kind, config)) return this.historyPager.page({ channel: `dm-${window.id}`, limit: 200, before,
          ...(handoff?.sinceId === undefined ? {} : { sinceId: handoff.sinceId }) });
        const query = new URLSearchParams({ limit: '200' });
        if (handoff?.sinceId !== undefined) query.set('sinceId', String(handoff.sinceId));
        if (before !== null) query.set('before', before);
        return bridge.requestData('get', `/api/agent/${encodeURIComponent(window.homeIdentity.id)}/history?${query}`,
          undefined, undefined, { signal });
      };
      return readHomeOriginals({ readPage, config, windows, handoff, boundary: messageRowId, contextWindow, signal });
    }
    const ids = windows.map(window => window.id);
    const entries = [];
    let cursor = { at: Number.MAX_SAFE_INTEGER, id: Number.MAX_SAFE_INTEGER };
    let tokens = handoff ? estimateMessageTokens(handoff.text) : 0;
    while (cursor !== null) {
      const page = this.archive.before(config, ids, cursor);
      for (const entry of page.entries) {
        if (handoff && Date.parse(entry.at) <= handoff.mtimeMs) return { entries, truncated: false };
        if (entry.speaker === '她' && messageRowId !== null && entry.messageId >= messageRowId) continue;
        entries.push(entry);
        tokens += estimateMessageTokens(entry.content);
        if (tokens > contextWindow * 0.8) return { entries, truncated: true };
      }
      cursor = page.nextBefore;
    }
    return { entries, truncated: false };
  }

  plan(entries, handoff, contextWindow) {
    const ordered = entries.sort((a, b) => {
      const left = Date.parse(a.at), right = Date.parse(b.at);
      return (Number.isNaN(left) ? Infinity : left) - (Number.isNaN(right) ? Infinity : right)
        || a.messageId - b.messageId;
    });
    const messages = ordered.map(entry => ({ role: entry.speaker === '她' ? 'user' : 'assistant',
      text: entry.content, timestamp: entry.at, estimatedTokens: estimateMessageTokens(entry.content) }));
    const plan = this.planMessages(messages, handoff, contextWindow);
    return { ...plan, originals: ordered.slice(ordered.length - plan.messages.length) };
  }

  planMessages(messages, handoff, contextWindow) {
    const summaryTokens = handoff ? estimateMessageTokens(handoff.text) : 0;
    if (contextWindow < 1 || summaryTokens > contextWindow * 0.8) throw new Error('capacity');
    const plan = planImport([...(handoff ? [{ estimatedTokens: summaryTokens }] : []), ...messages], { contextWindow });
    let from = Math.max(0, plan.keepFromIndex - (handoff ? 1 : 0));
    let tokens = summaryTokens + messages.slice(from).reduce((sum, item) => sum + item.estimatedTokens, 0);
    while (from < messages.length && tokens > contextWindow * 0.8) tokens -= messages[from++].estimatedTokens;
    if (!handoff && from === messages.length && messages.length) throw new Error('capacity');
    return { messages: messages.slice(from), truncated: !plan.fits || from > 0 };
  }

  forgeOptions(config, { summary, plan }) {
    return capabilitiesFor(config.runner).sessionFile
      ? { messages: plan.messages, ...(summary ? { summary: summary.text, keepFromIndex: 0 } : {}) }
      : { summary: summary?.text || '', chatTail: { text: plan.originals.map(entry => `${entry.speaker}：${entry.content}`).join('\n\n') } };
  }

  switch(runtime, config, forged, token) {
    if (forged.openingHandoffFile) {
      return runtime.newSession(token, forged.openingHandoffFile, 'wash').ok !== false;
    }
    if (!runtime.adoptSession(forged.sessionId, null, config.runner)) return false;
    const adopted = runtime.listSessions().sessions.find(item => item.sessionId === forged.sessionId);
    return !!adopted && runtime.switchSession(adopted.localSessionId, 'wash', token).ok;
  }

  source(id, signal) {
    const { content } = this.settings(id), windows = this.mains(id);
    const source = { content, tools: content === 'messages_and_tools', windows, handoff: this.latest(windows) };
    const config = this.manager.get(id), relay = this.manager.deps?.getRelayHandoffs?.();
    if (!relay?.state(config)) return source;
    return relay.pick(config, source.handoff, signal).then(async selected => {
      if (!selected.closed) return { ...source, handoff: selected.handoff };
      const windows = this.mains(id);
      return { ...source, windows, handoff: await relay.local(config, this.latest(windows), signal) };
    });
  }

  gather({ config, target, runtime, contextWindow, messageRowId, previous, signal }, source, conversation, step) {
    const capacity = this.limit(target, runtime, contextWindow);
    const reading = conversation ? null
      : this.originals(config, source.windows, source.handoff, messageRowId, capacity, signal);
    if (!(reading instanceof Promise)) return this.planned(source, conversation, capacity, previous, reading, step);
    return reading.then(originals => {
      signal?.throwIfAborted();
      return this.planned(source, conversation, capacity, previous, originals, step);
    });
  }

  planned({ content, tools, handoff }, conversation, capacity, previous, originals, step) {
    const summary = handoff || (conversation?.summary ? { text: conversation.summary } : null);
    const carried = { content, fallback: tools && !conversation, count: 0, truncated: false };
    if (!summary && !conversation && !originals.entries.length) return carried;
    step.reason = '可用的上下文空间装不下聊天记录';
    const plan = conversation ? this.toolPlan(conversation, summary, capacity, previous)
      : this.plan(originals.entries, summary, capacity);
    return { ...carried, summary, plan, count: plan.messages.length, truncated: plan.truncated || originals?.truncated === true };
  }

  async run(id, contextWindow, messageRowId, previous, signal) {
    if (!this.enabled(id)) return { ok: false, count: 0, reason: '对话接力已关闭' };
    const runtime = this.manager.runtime(id), config = this.manager.get(id);
    const step = { reason: '这扇窗口暂时不能换会话' };
    let token = null;
    const release = () => { if (token) runtime.endSessionChange(token); token = null; };
    signal.addEventListener('abort', release, { once: true });
    try {
      token = runtime.beginSessionChange();
      if (!token) throw new Error('busy');
      step.reason = '聊天记录没能读出来';
      const readingSource = this.source(id, signal);
      const source = readingSource instanceof Promise ? await readingSource : readingSource;
      const conversation = source.tools ? await this.previous(previous, source.handoff) : null;
      signal.throwIfAborted();
      const gathered = this.gather({ config, target: config, runtime, contextWindow, messageRowId, previous, signal }, source, conversation, step);
      const carried = gathered instanceof Promise ? await gathered : gathered;
      if (!carried.plan) {
        this.missed(id, NOTHING_TO_CARRY);
        return outcome(carried, NOTHING_TO_CARRY);
      }
      step.reason = '新会话没能写入';
      const forged = forgeWashedSession(config, runtime, { fsImpl: fs, writeClaude, writePi, ...this.forgeOptions(config, carried) });
      step.reason = '没能切换到新会话';
      if (!this.switch(runtime, config, forged, token)) throw new Error('switch_refused');
      this.notice(id, `已携带此前的${carriedName(carried)}，${previous ? `从「${previous.displayName}」` : ''}接力到「${config.displayName}」。${carriedTail(carried)}`);
      return outcome(carried);
    } catch (error) {
      this.failed(id, step.reason, error);
      return { ok: false, count: 0, reason: step.reason };
    } finally {
      signal.removeEventListener('abort', release);
      release();
    }
  }

  async forSwitch({ id, config, target, runtime }) {
    const step = { reason: '聊天记录没能读出来' };
    try {
      const contextWindow = await this.capacity(target), readingSource = this.source(id);
      const source = readingSource instanceof Promise ? await readingSource : readingSource;
      const conversation = source.tools ? await this.previous(config, source.handoff) : null;
      const carried = await this.gather({ config, target, runtime, contextWindow, messageRowId: null, previous: config },
        source, conversation, step);
      return { carried: 'relay', reason: null, relayed: carried, relayOptions: carried.plan ? this.forgeOptions(target, carried) : null };
    } catch (error) {
      return { carried: 'none', reason: 'relay_failed', relayed: { failure: step.reason, error } };
    }
  }

  switched(id, model, relayed) {
    if (relayed.failure) return this.failed(id, relayed.failure, relayed.error);
    if (!relayed.plan) return this.missed(id, NOTHING_TO_CARRY);
    this.notice(id, `已切换至${model}，已携带此前的${carriedName(relayed)}。${carriedTail(relayed)}`,
      { settingsSection: 'conversation-relay' });
  }

  announce(id, phase, fields) {
    this.manager.emit('wash', { agent: id, type: 'companion-relay', phase, ...fields });
  }

  async previous(previous, handoff) {
    if (!previous) return null;
    return readOldConversation({ fsImpl: fs, config: previous,
      runtime: this.manager.runtime(previous.id), separateSummary: true, afterTime: handoff?.mtimeMs });
  }

  toolPlan(conversation, handoff, capacity, previous) {
    const plan = this.planMessages(conversation.messages, handoff, capacity);
    return { ...plan, originals: plan.messages.map(message => ({
      speaker: message.role === 'user' ? '她' : previous.displayName, content: message.text,
    })) };
  }

  failed(id, reason, error) {
    const code = typeof error.code === 'string' && /^E[A-Z]+$/.test(error.code) ? `（${error.code}）` : '';
    this.say('warn', `对话接力失败：${reason}${code}`, { agent: id });
    this.missed(id, reason);
  }

  missed(id, reason) {
    this.notice(id, `没能把聊天带过来：${reason}`);
  }
}

module.exports = CompanionCarry;
