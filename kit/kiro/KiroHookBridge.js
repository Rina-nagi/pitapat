'use strict';

const os = require('node:os');
const { performance } = require('node:perf_hooks');
const HookHost = require('../core/hooks/HookHost');
const selectHooks = require('../core/hooks/selectHooks');
const joinHookResults = require('../core/hooks/joinHookResults');
const kiroEvent = require('../core/hook-dialects/kiroEvent');
const kiroReply = require('../core/hook-dialects/kiroReply');
const ShellGroup = require('../core/background/ShellGroup');
const withoutWindowAccess = require('../core/background/withoutWindowAccess');
const judgeMousecrewWritePath = require('../core/mousecrew-write/judgeMousecrewWritePath');
const describeMousecrewWriteRefusal = require('../core/mousecrew-write/describeMousecrewWriteRefusal');
const KiroHookState = require('./KiroHookState');
const kiroHookTimeout = require('./kiroHookTimeout');
const TurnRecord = require('../core/hooks/TurnRecord');

const ALLOW = { decision: 'allow', reason: '', context: '' };

class KiroHookBridge {
  constructor(options) {
    this.options = options;
    this.event = null;
    const assertJournalWritePath = () => {
      const verdict = judgeMousecrewWritePath(options.workDir, { levels: ['hooks'] });
      if (!verdict.ok) throw new Error(`workspace hooks: ${verdict.at} ${describeMousecrewWriteRefusal(verdict)}`);
    };
    this.state = new KiroHookState(options, assertJournalWritePath);
    this.record = new TurnRecord(TurnRecord.beside(options.snapshotPath), assertJournalWritePath);
    this.turn = null;
    const env = withoutWindowAccess(process.env);
    delete env.ELECTRON_RUN_AS_NODE;
    try {
      this.host = new HookHost({ ...options, env, assertJournalWritePath,
        startGroup: (command, settings) => ShellGroup.start(command, { ...settings, stdio: 'pipe', directory: os.tmpdir() }),
        stopGroup: group => group.stop() });
    } catch {
      this.host = null;
    }
  }

  async recordFailure(event, error, signal) {
    if (signal?.aborted || !this.host) return;
    try { await this.host.recordFailure(event.hook_event_name, '', error.message); } catch {}
  }

  async failure(event, error, signal) {
    await this.recordFailure(event, error, signal);
    if (signal?.aborted) return ALLOW;
    const block = selectHooks(this.host.manifest, event).some(hook => hook.onFailure === 'block');
    return { decision: block ? 'block' : 'allow', reason: block ? `钩子坏了：${error.message}` : '', context: '' };
  }

  get recording() {
    return this.host.manifest.supported.some(entry => entry.event === 'Stop');
  }

  async note(event, signal, write) {
    if (!this.recording) return null;
    try { return write(this.record); } catch (error) {
      await this.recordFailure(event, error, signal);
      return null;
    }
  }

  async prompt(event, signal) {
    const turn = await this.note(event, signal, record => record.start(event.session_id, event.prompt ?? ''));
    try { this.state.setCount(event.session_id, 0, turn); } catch (error) { await this.recordFailure(event, error, signal); }
    if (signal?.aborted) return ALLOW;
    const context = this.state.context();
    this.state.deleteContext();
    return { ...ALLOW, context };
  }

  async stop(event, count, result, signal) {
    if (signal?.aborted) return ALLOW;
    if (result.decision !== 'block') return result;
    if (count >= 3) {
      const commands = selectHooks(this.host.manifest, event).map(hook => hook.command).join('\n');
      try { await this.host.recordStopLimit(commands, 3); } catch (error) { await this.recordFailure(event, error, signal); }
      return ALLOW;
    }
    try { this.state.setCount(event.session_id, count + 1, this.turn); } catch (error) {
      await this.recordFailure(event, error, signal);
      return ALLOW;
    }
    return result;
  }

  async handleEvent(native, signal) {
    let { events, unknownTools } = kiroEvent(native, { source: this.options.source });
    if (!events.length) return kiroReply('', ALLOW);
    let [event] = events;
    this.event = event;
    if (event.hook_event_name === 'UserPromptSubmit') return kiroReply('UserPromptSubmit', await this.prompt(event, signal));
    if (event.hook_event_name === 'PreToolUse') await this.note(event, signal, record => record.tools(event.session_id, events));
    let count = 0;
    if (event.hook_event_name === 'Stop') {
      try { ({ count, turn: this.turn } = this.state.stored(event.session_id)); } catch (error) {
        await this.recordFailure(event, error, signal);
        return kiroReply('Stop', ALLOW);
      }
      const transcriptPath = await this.note(event, signal,
        record => record.stop(event.session_id, this.turn, native.assistant_response ?? '')) ?? undefined;
      ({ events, unknownTools } = kiroEvent(native, { stopHookActive: count > 0, transcriptPath }));
      [event] = events;
      this.event = event;
    }
    let result;
    try { result = await this.runHooks(events, unknownTools, signal); } catch (error) {
      result = await this.failure(this.event, error, signal);
    }
    if (signal?.aborted) return kiroReply(event.hook_event_name, ALLOW);
    if (event.hook_event_name === 'Stop') result = await this.stop(event, count, result, signal);
    return kiroReply(event.hook_event_name, result);
  }

  async handle(native, { signal } = {}) {
    if (!this.host || signal?.aborted) return kiroReply('', ALLOW);
    try { return await this.handleEvent(native, signal); } catch (error) {
      if (!this.event) {
        try { this.event = kiroEvent({ ...native, tool_name: undefined }, { source: this.options.source }).events[0]; }
        catch { this.event = { hook_event_name: 'unknown' }; }
      }
      return kiroReply(this.event.hook_event_name, await this.failure(this.event, error, signal));
    }
  }

  watchCancellation(controller, onError) {
    const timer = setInterval(() => {
      if (controller.signal.aborted) return;
      try {
        if (this.state.cancelledAfter(performance.timeOrigin)) controller.abort();
      } catch (error) {
        onError(error);
        controller.abort();
      }
    }, 200);
    timer.unref();
    return timer;
  }

  async runHooks(events, unknownTools, signal) {
    const controller = new AbortController();
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    let pollingError, failure, result;
    const timer = this.watchCancellation(controller, error => { pollingError = error; });
    const deadline = events.length > 1
      ? performance.now() + kiroHookTimeout(this.host.manifest.supported, events[0].hook_event_name) : undefined;
    try {
      const results = [];
      for (const [index, event] of events.entries()) {
        if (combined.aborted) break;
        this.event = event;
        try { results.push(await this.host.run(event, { signal: combined, unknownTools: index ? [] : unknownTools, deadline })); }
        catch (error) { results.push(await this.failure(event, error, combined)); }
      }
      result = joinHookResults(results);
    } catch (error) { failure = error; }
    finally { clearInterval(timer); }
    if (signal?.aborted) return ALLOW;
    if (pollingError) throw pollingError;
    if (controller.signal.aborted) return ALLOW;
    if (failure) throw failure;
    return result;
  }

  async run(native, { signal } = {}) {
    const reply = await this.handle(native, { signal });
    if (signal?.aborted) return 0;
    try {
      if (reply.stdout) process.stdout.write(reply.stdout);
      if (reply.stderr) process.stderr.write(reply.stderr);
      return reply.code;
    } catch (error) {
      const result = await this.failure(this.event, error, signal);
      const failed = kiroReply(this.event.hook_event_name, result);
      if (failed.stderr) process.stderr.write(failed.stderr);
      return failed.code;
    }
  }
}

module.exports = KiroHookBridge;
