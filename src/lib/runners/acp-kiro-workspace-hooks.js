'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const WorkspaceHooks = require('../workspace-hooks');
const { atomicWrite } = require('../atomic-file');
const { buildShellEnvironment } = require('./shell-environments');
const HookHost = require('../../../kit/core/hooks/HookHost');
const selectHooks = require('../../../kit/core/hooks/selectHooks');
const dialect = require('../../../kit/kiro/kiroWorkspaceHooks')();
const ShellGroup = require('../../../kit/core/background/ShellGroup');

const ALLOW = { decision: 'allow', reason: '', context: '' };
// Kiro 按字节截整条原生钩子的 stdout（默认 10240）；每个 Hook 照 Claude 的 10,000 字上限留，
// 收尾拦下时理由要转成 JSON，一个控制字符最长转成 6 字节。
const KIRO_DEFAULT_OUTPUT_BYTES = 10240;
const HOOK_OUTPUT_CHARS = 10000;
const JSON_BYTES_PER_CHAR = 6;
const HOOK_OUTPUT_BYTES = HOOK_OUTPUT_CHARS * JSON_BYTES_PER_CHAR + 64;

class AcpWorkspaceHooks {
  constructor(cfg, sessionId, deps) {
    this.cfg = cfg;
    this.onSignal = deps.onSignal;
    this.hookRun = null;
    this.flows = [];
    this.notified = new Set();
    this.prepared = new WorkspaceHooks(cfg.workDir, cfg.id).prepare();
    if (this.prepared.status === 'invalid') {
      this.flows.push({ type: 'flow', kind: 'error', text: `工作区 Hook 清单读不了：${this.prepared.error}。这扇窗口没挂工作区的 Hook，改好以后下次起窗口生效` });
    }
    if (this.prepared.status !== 'ready') return;
    if (dialect.platforms.includes(process.platform)) {
      this.flows.push({ type: 'flow', kind: 'error', text: '这台 Windows 上的 Kiro 窗口还不跑工作区 Hook' });
      return;
    }
    this.options = { snapshotPath: this.prepared.snapshotPath, journalPath: this.prepared.journalPath,
      workDir: cfg.workDir, stateDir: path.dirname(this.prepared.snapshotPath), source: sessionId ? 'resume' : 'startup' };
    this.paths = dialect.statePaths(this.options);
    this.hooks = this.buildHooks(deps.runtimeExecutable || process.execPath);
    try { this.endTurn(); } catch (error) {
      const text = `钩子坏了：${error.message}`;
      this.notified.add(text);
      this.flows.push({ type: 'flow', kind: 'error', text });
    }
  }

  endTurn() {
    if (!this.prepared.supported.some(entry => entry.event === 'Stop')) return;
    new dialect.HookState(this.options, this.prepared.assertJournalWritePath).endTurn();
  }

  turnEnded(proc) {
    if (!this.options) return;
    try { this.endTurn(); } catch (error) { this.notify(proc, error); }
  }

  buildHooks(runtime) {
    const command = dialect.command(runtime, dialect.bridge, this.options);
    const hooks = {};
    const has = event => this.prepared.supported.some(entry => entry.event === event);
    const entry = event => ({ command, timeout_ms: this.nativeTimeout(event), max_output_size: this.outputLimit(event) });
    for (const name of ['agentSpawn', 'preToolUse', 'postToolUse', 'stop']) {
      const event = dialect.event({ hook_event_name: name }).events[0].hook_event_name;
      if (has(event) || (event === 'PreToolUse' && has('Stop'))) {
        hooks[name] = [{ ...(/ToolUse$/.test(event) && { matcher: '*' }), ...entry(event) }];
      }
    }
    if (has('UserPromptSubmit') || has('Stop')) hooks.userPromptSubmit = [entry('UserPromptSubmit')];
    return Object.keys(hooks).length ? hooks : undefined;
  }

  outputLimit(event) {
    const count = this.prepared.supported.filter(entry => entry.event === event).length;
    return Math.max(KIRO_DEFAULT_OUTPUT_BYTES, count * HOOK_OUTPUT_BYTES);
  }

  nativeTimeout(event) {
    const longest = dialect.timeout(this.prepared.supported, event);
    return Math.ceil(longest) + 5000;
  }

  get running() { return this.hookRun !== null; }
  get toolExecutionMayPrecedeSignal() { return Boolean(this.hooks?.preToolUse || this.hooks?.postToolUse); }

  attach(proc) {
    if (!this.options) return;
    this.proc = proc;
    this.onExit = () => this.stop();
    proc.once('exit', this.onExit);
  }

  cancelNative(proc) {
    try {
      this.prepared.assertJournalWritePath();
      atomicWrite(fs, this.paths.cancellation, String(Date.now()));
    } catch (error) { this.notify(proc, error); }
  }

  createHost() {
    const env = buildShellEnvironment(this.cfg);
    delete env.ELECTRON_RUN_AS_NODE;
    return new HookHost({ ...this.options, env, assertJournalWritePath: this.prepared.assertJournalWritePath,
      startGroup: (command, settings) => ShellGroup.start(command, { ...settings, stdio: 'pipe', directory: os.tmpdir() }),
      stopGroup: group => group.stop() });
  }

  async runPrompt(run) {
    try {
      run.host = this.createHost();
      const state = new dialect.HookState(this.options, this.prepared.assertJournalWritePath);
      state.deleteContext();
      return await run.host.run(run.event, { signal: run.controller.signal });
    } catch (error) {
      run.problem = error;
      return ALLOW;
    }
  }

  failure(run, error) {
    this.notify(run.proc, run.problem ?? error);
    const block = run.host && selectHooks(run.host.manifest, run.event).some(hook => hook.onFailure === 'block');
    return { decision: block ? 'block' : 'allow', reason: block ? `钩子坏了：${error.message}` : '', context: '' };
  }

  clear(run) {
    if (this.hookRun !== run) return false;
    this.hookRun = null;
    return true;
  }

  notify(proc, error) {
    const text = `钩子坏了：${error.message}`;
    if (this.notified.has(text)) return;
    this.notified.add(text);
    this.onSignal(proc, { type: 'flow', kind: 'error', text });
  }

  blocked(run, reason) {
    this.onSignal(run.proc, { type: 'failure', message: `工作区 Hook 拦下了这条消息：${reason}` });
  }

  complete(run, result, sendPrompt) {
    if (!this.clear(run)) return;
    if (run.problem) result = this.failure(run, run.problem);
    if (result.decision === 'block') return this.blocked(run, result.reason);
    try {
      this.prepared.assertJournalWritePath();
      atomicWrite(fs, this.paths.context, result.context);
    } catch (error) {
      const failure = this.failure(run, error);
      if (failure.decision === 'block') return this.blocked(run, failure.reason);
    }
    try { sendPrompt(); } catch {}
  }

  write(proc, { text, sessionId, sendPrompt }) {
    if (!this.options || !this.prepared.supported.some(entry => entry.event === 'UserPromptSubmit')) return false;
    const event = { hook_event_name: 'UserPromptSubmit', session_id: sessionId, cwd: this.cfg.workDir, prompt: text };
    const run = { proc, event, controller: new AbortController() };
    this.hookRun = run;
    run.promise = this.runPrompt(run);
    void run.promise.then(result => this.complete(run, result, sendPrompt));
    return true;
  }

  abort(proc) {
    if (this.proc !== proc) return false;
    this.cancelNative(proc);
    const run = this.hookRun;
    if (!run) return false;
    if (!this.clear(run)) return false;
    run.controller.abort();
    void run.promise.then(() => setImmediate(() => this.onSignal(proc, { type: 'done' })));
    return true;
  }

  stop() {
    const proc = this.proc;
    if (!proc) return;
    this.proc = null;
    proc.removeListener('exit', this.onExit);
    this.cancelNative(proc);
    const run = this.hookRun;
    if (run && this.clear(run)) run.controller.abort();
  }
}

AcpWorkspaceHooks.hookFacts = dialect.hookFacts;
module.exports = AcpWorkspaceHooks;
