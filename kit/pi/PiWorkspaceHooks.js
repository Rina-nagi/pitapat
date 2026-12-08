const createWorkspaceHookHost = require('./createWorkspaceHookHost');
const piEvent = require('../core/hook-dialects/piEvent');
const piReply = require('../core/hook-dialects/piReply');
const selectHooks = require('../core/hooks/selectHooks');
const joinHookResults = require('../core/hooks/joinHookResults');
const TurnRecord = require('../core/hooks/TurnRecord');

class PiWorkspaceHooks {
  constructor(pi) {
    this.pi = pi;
    this.host = null;
    this.record = null;
    this.turn = null;
    this.options = null;
    this.source = 'startup';
    this.startPending = false;
    this.context = [];
    this.stopCount = 0;
    this.lastAssistantMessage = '';
    this.notified = new Set();
    this.shutdownController = new AbortController();
    this.pendingRuns = new Set();
  }

  notify(ctx, text) {
    if (this.notified.has(text)) return;
    this.notified.add(text);
    ctx.ui.notify(text, 'warning');
  }

  async handle(method, event, ctx) {
    try { return await this[method](event, ctx); }
    catch (error) { this.notify(ctx, `钩子坏了：${error.message}`); return undefined; }
  }

  sessionStart(event, ctx) {
    this.host = null;
    this.record = null;
    this.settled();
    this.source = event.reason === 'resume' ? 'resume' : 'startup';
    try {
      this.options = JSON.parse(this.pi.getFlag('mousecrew-workspace-hooks'));
      if (this.options.error) {
        this.notify(ctx, `工作区 Hook 清单读不了：${this.options.error}。这扇窗口没挂工作区的 Hook，改好以后下次起窗口生效`);
        return;
      }
      this.host = createWorkspaceHookHost(this.options, this.shutdownController.signal);
      if (this.host.manifest.supported.some(entry => entry.event === 'Stop')) {
        this.record = new TurnRecord(TurnRecord.beside(this.options.snapshotPath),
          createWorkspaceHookHost.hooksWriteGate(this.options.workDir));
      }
      this.startPending = true;
    } catch (error) {
      this.notify(ctx, `工作区 Hook 没挂上：${error.message}`);
    }
  }

  async run(native, ctx, { transcriptPath } = {}) {
    const { events, unknownTools } = piEvent(native, {
      sessionId: ctx.sessionManager.getSessionId(), cwd: this.options.workDir,
      source: this.source, serviceNames: this.options.mcpServers,
      stopHookActive: this.stopCount > 0, lastAssistantMessage: this.lastAssistantMessage, transcriptPath,
    });
    if (this.turn && events[0]?.hook_event_name === 'PreToolUse') {
      await this.note(events[0], record => record.tools(events[0].session_id, events));
    }
    const signal = ctx.signal ? AbortSignal.any([ctx.signal, this.shutdownController.signal]) : this.shutdownController.signal;
    const results = [];
    for (const [index, event] of events.entries()) results.push(await this.runOne(event, ctx, signal, index ? [] : unknownTools));
    return joinHookResults(results);
  }

  async runOne(event, ctx, signal, unknownTools) {
    let pending;
    try {
      pending = this.host.run(event, { signal, unknownTools });
      this.pendingRuns.add(pending);
      return await pending;
    } catch (error) {
      if (signal.aborted) return { decision: 'allow', reason: '', context: '' };
      const reason = `钩子坏了：${error.message}`;
      this.notify(ctx, reason);
      return { decision: selectHooks(this.host.manifest, event).some(hook => hook.onFailure === 'block') ? 'block' : 'allow',
        reason, context: '' };
    } finally { this.pendingRuns.delete(pending); }
  }

  async note(event, write) {
    try { return write(this.record); } catch (error) {
      try { await this.host.recordFailure(event.hook_event_name, '', error.message); } catch {}
      return null;
    }
  }

  async notePrompt(event, ctx) {
    if (!this.record) return;
    const sessionId = ctx.sessionManager.getSessionId(), translated = { hook_event_name: 'UserPromptSubmit' };
    if (event.streamingBehavior) {
      if (this.turn) await this.note(translated, record => record.prompt(sessionId, event.text));
      return;
    }
    this.turn = null;
    this.turn = await this.note(translated, record => record.start(sessionId, event.text));
  }

  async closeTurn(ctx) {
    if (!this.turn) return undefined;
    const sessionId = ctx.sessionManager.getSessionId();
    const file = await this.note({ hook_event_name: 'Stop' },
      record => record.stop(sessionId, this.turn, this.lastAssistantMessage));
    return file ?? undefined;
  }

  async sessionShutdown() {
    this.shutdownController.abort();
    await Promise.allSettled(this.pendingRuns);
  }

  async beforeStart(_event, ctx) {
    if (!this.host) return undefined;
    if (this.startPending) {
      this.startPending = false;
      const result = await this.run({ type: 'session_start', reason: this.source }, ctx);
      const message = piReply('SessionStart', result)?.message;
      if (message) this.context.unshift(message.content);
    }
    const context = this.context.join('\n');
    this.context = [];
    return piReply('SessionStart', { decision: 'allow', context });
  }

  async input(event, ctx) {
    if (!this.host || event.source === 'extension') return undefined;
    const result = await this.run(event, ctx);
    const reply = piReply('UserPromptSubmit', result);
    if (reply) {
      ctx.ui.notify(`工作区 Hook 拦下了这条消息：${result.reason}`, 'warning');
      return reply;
    }
    await this.notePrompt(event, ctx);
    if (result.context) {
      const message = piReply('SessionStart', result).message;
      if (event.streamingBehavior) await this.pi.sendMessage(message, { deliverAs: event.streamingBehavior });
      else this.context.push(result.context);
    }
    return undefined;
  }

  async toolCall(event, ctx) {
    if (!this.host) return undefined;
    return piReply('PreToolUse', await this.run(event, ctx));
  }

  async toolResult(event, ctx) {
    if (!this.host) return undefined;
    return piReply('PostToolUse', await this.run(event, ctx), event);
  }

  messageEnd(event) {
    if (event.message.role !== 'assistant') return;
    this.lastAssistantMessage = event.message.content.filter(block => block.type === 'text').map(block => block.text).join('');
  }

  async beforeSettle(event, ctx) {
    if (!this.host || event.outcome !== 'completed') return undefined;
    const result = await this.run(event, ctx, { transcriptPath: await this.closeTurn(ctx) });
    const reply = piReply('Stop', result);
    if (!reply) return undefined;
    if (this.stopCount >= 3) {
      const [translated] = piEvent(event, { stopHookActive: true }).events;
      const command = selectHooks(this.host.manifest, translated).map(hook => hook.command).join('\n');
      await this.host.recordStopLimit(command, 3);
      return undefined;
    }
    this.stopCount += 1;
    return { ...reply, entries: [...event.entries, ...reply.entries] };
  }

  settled() {
    this.stopCount = 0;
    this.turn = null;
    this.lastAssistantMessage = '';
    this.context = [];
  }
}

module.exports = PiWorkspaceHooks;
