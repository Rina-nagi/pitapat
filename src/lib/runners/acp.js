'use strict';

const crypto = require('node:crypto');
const McpConfig = require('../McpConfig');
const providers = require('../acp-providers');
const { capabilitiesFor } = require('../runner-capabilities');
const AcpUpdates = require('./acp-updates');
const AcpContext = require('./acp-context');
const { openingPrompt } = require('./acp-wash');
const { approvalSignal, approvalResponse } = require('./acp-approvals');
const { rawSignal, isSilent } = require('./raw-event');
const acpErrorMessage = require('./acp-error-message');

function rateLimitWaits() {
  const longest = 10 * 60_000;
  const waits = [];
  let wait = 30_000, total = wait;
  while (total <= 30 * 60_000) {
    waits.push(wait);
    wait = Math.min(wait * 2, longest);
    total += wait;
  }
  return waits;
}

function waitText(ms) {
  const seconds = Math.round(ms / 1000);
  return seconds < 90 ? `${seconds} 秒` : `${Math.round(seconds / 60)} 分钟`;
}

class AcpRunner {
  static capabilities = require('../runner-capabilities/acp');
  static quotaProfile(cfg) { return providers[cfg.acp.provider].runtime.quotaProfile(cfg); }
  static washProfile = require('./acp-wash').washProfile;
  sessionSpawnInput = require('./acp-wash').sessionSpawnInput;

  constructor(cfg, deps = {}) {
    this.cfg = cfg;
    this.onSignal = deps.onSignal;
    this.childEnvironment = deps.childEnvironment;
    this.runtimeExecutable = deps.runtimeExecutable || process.execPath;
    this.createMcpConfig = deps.createMcpConfig || ((config, context) => new McpConfig(config, context));
    this.description = providers[cfg.acp.provider].description;
    this.runtime = providers[cfg.acp.provider].runtime;
    this.capabilities = capabilitiesFor('acp', cfg.acp.provider);
    this.persistent = this.constructor.capabilities.persistent;
    this.promptId = null;
    this.currentSessionId = null;
    this.requests = new Map();
    this.updates = new AcpUpdates(cfg.workDir, this.runtime, this.description.name);
    this.pendingCredits = null;
  }

  get isStreaming() { return this.promptId !== null; }
  get toolExecutionMayPrecedeSignal() {
    return this.isStreaming && (this.workspaceHooks ? this.workspaceHooks.toolExecutionMayPrecedeSignal : false);
  }
  get slowStartNotice() { return this.description.slowStartNotice || null; }
  get startupPhase() { return this.sessionRequest ? 'session' : this.currentSessionId ? 'ready' : 'initialize'; }

  buildSpawnArgs(sessionId, _fork, policy, recallEnv, handoff, processAccess, handoffPrewrite = false) {
    this.resumeSessionId = sessionId;
    this.handoffPrewrite = handoffPrewrite;
    this.openingHandoffFile = handoff;
    this.policy = policy;
    this.token = processAccess?.token || null;
    this.servers = this.createMcpConfig(this.cfg, { processAccess }).acp(handoffPrewrite);
    const launch = this.runtime.prepare(this.cfg, sessionId, {
      onSignal: this.onSignal, runtimeExecutable: this.runtimeExecutable, servers: this.servers, handoffPrewrite,
    });
    this.workspaceHooks = launch.workspaceHooks;
    this.agent = launch.agent;
    this.spawnArgs = { command: this.cfg.acp.command || this.description.command,
      args: [...this.description.args, ...launch.args,
        ...(this.cfg.permissions === 'never' && !handoffPrewrite ? this.description.neverArgs : []), ...launch.tailArgs],
      env: { ...this.cfg.acp.env, ...recallEnv, ...this.description.env },
      ...(launch.cleanup ? { cleanup: launch.cleanup } : {}) };
    return this.spawnArgs;
  }

  initialize(proc) {
    this.clearRetry();
    this.proc = proc;
    const clear = () => { if (this.proc === proc) this.clearRetry(); };
    proc.once('close', clear);
    proc.once('error', clear);
    this.workspaceHooks?.attach(proc);
    this.requests.clear();
    this.promptId = null;
    this.sessionRequest = null;
    this.currentSessionId = null;
    this.openingConsumed = false;
    this.pendingFlows = this.workspaceHooks?.flows.splice(0) || [];
    this.context = new AcpContext({ runtime: this.runtime, proc, command: this.spawnArgs.command,
      env: this.childEnvironment(this.spawnArgs.env), workDir: this.cfg.workDir, onSignal: this.onSignal });
    if (this.spawnArgs.cleanup) {
      proc.once('close', this.spawnArgs.cleanup);
      proc.once('error', this.spawnArgs.cleanup);
    }
    this.initializeId = this.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
  }

  send(value, proc = this.proc, onPromptWritten) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    proc.stdin.write(`${JSON.stringify(value)}\n`, ...(onPromptWritten ? [onPromptWritten] : []));
  }

  request(method, params, onPromptWritten) {
    const id = crypto.randomUUID();
    this.requests.set(id, method);
    try { this.send({ jsonrpc: '2.0', id, method, params }, undefined, onPromptWritten); }
    catch (error) { this.requests.delete(id); throw error; }
    return id;
  }

  openSession(method) {
    this.sessionRequest = method;
    this.request(method, {
      ...(method === 'session/load' ? { sessionId: this.resumeSessionId } : {}),
      cwd: this.cfg.workDir, mcpServers: this.servers, ...this.runtime.sessionParams?.(this.cfg),
    });
  }

  translate(value) {
    const event = this.token
      ? JSON.parse(JSON.stringify(value).split(this.token).join('[已遮盖]')) : value;
    const pending = this.pendingFlows.splice(0);
    const signals = this.translateEvent(event);
    if (signals !== null) return [...pending, ...signals];
    const raw = { ...event, type: event.method || 'acp:response' };
    return [...pending, ...(isSilent(this.runtime.silent, raw) ? [] : [rawSignal(raw)])];
  }

  translateEvent(event) {
    if (event.method === 'session/request_permission') {
      if (!this.isStreaming || this.cancelSent) {
        this.send(approvalResponse({ requestId: event.id }, 'cancelled', this.description.name));
        return [];
      }
      return [approvalSignal(event, this.servers, this.policy, this.cfg, this.runtime, this.description.name)];
    }
    if (event.method === 'session/update' && this.sessionRequest) return [];
    const own = this.runtime.translate(event, this);
    if (own !== null) return own;
    if (event.method === 'session/update') {
      if (this.runtime.replay?.(event)) return [];
      if (!this.isStreaming) return null;
      const signals = this.updates.translate(event.params.update);
      return signals.length ? [
        ...(event.params.sessionId === this.currentSessionId ? this.acceptPrompt() : []), ...signals,
      ] : null;
    }
    const method = this.requests.get(event.id);
    if (!method) return event.id === this.initializeId ? [] : null;
    this.requests.delete(event.id);
    return this.response(method, event);
  }

  response(method, event) {
    if (method === 'session/new' || method === 'session/load') return this.sessionResponse(method, event);
    if (method === 'session/set_model') {
      this.sessionRequest = null;
      return [...(event.error ? [{ type: 'flow', kind: 'error',
        text: `型号没切成，按 ${this.description.name} 默认的型号接着聊（${this.description.name} 的原话：${acpErrorMessage(event.error, this.description.name)}）` }] : []),
      ...this.ready()];
    }
    if (method === 'session/prompt') return this.promptResponse(event);
    if (event.error) return [{ type: 'failure', message: acpErrorMessage(event.error, this.description.name) }];
    if (method === 'initialize') {
      this.openSession(this.resumeSessionId ? 'session/load' : 'session/new');
      return [];
    }
    return null;
  }

  sessionResponse(method, event) {
    this.sessionRequest = null;
    if (event.error?.code === -32000) {
      return [{ type: 'startup-blocked',
        message: `${this.description.name} 没登录：在终端里跑 ${[this.description.command, ...this.description.loginArgs].join(' ')}，登好以后把这只窗口停了再开` }];
    }
    if (event.error && method === 'session/load' && !this.handoffPrewrite) {
      this.openSession('session/new');
      return [{ type: 'flow', kind: 'error',
        text: `旧会话接不上了（${this.description.name} 的原话：${acpErrorMessage(event.error, this.description.name)}）` }];
    }
    if (event.error) return [{ type: 'failure', message: acpErrorMessage(event.error, this.description.name) }];
    const answered = event.result?.sessionId;
    if (method === 'session/load' && this.handoffPrewrite && typeof answered === 'string' && answered !== this.resumeSessionId) {
      return [{ type: 'failure', message: `${this.description.name} 接回的是会话 ${answered}，不是副本 ${this.resumeSessionId}` }];
    }
    this.currentSessionId = method === 'session/load' ? this.resumeSessionId : event.result.sessionId;
    this.context.setModel?.(event.result, this.cfg.acp.model);
    const model = this.runtime.modelRequest?.(this.cfg, this.currentSessionId);
    if (!model) return this.ready();
    this.sessionRequest = model.method;
    this.request(model.method, model.params);
    return [];
  }

  ready() {
    return [{ type: 'session', sessionId: this.currentSessionId }, { type: 'ready' }];
  }

  acceptPrompt() {
    if (!this.isStreaming || this.promptAccepted) return [];
    this.promptAccepted = true;
    return [{ type: 'prompt:accepted' }];
  }

  promptResponse(event) {
    if (event.id !== this.promptId) return [];
    if (event.error && this.retry?.limited && !this.cancelSent) {
      this.retry.waits ??= rateLimitWaits();
      if (this.retry.attempt < this.retry.waits.length) return this.scheduleRetry();
      event = { ...event, error: { message: `${this.description.name} 限流，自动接着等了约 ${waitText(this.retry.waited)}仍未恢复，请过一会儿再叫它` } };
    }
    const recovered = !event.error && !this.cancelSent && this.retry?.attempt
      ? [{ type: 'flow', id: this.retry.flowId, kind: 'recovered',
        text: `${this.description.name} 已恢复，接着这一轮`, durationMs: Date.now() - this.retry.startedAt }] : [];
    const accepted = event.error ? [] : this.acceptPrompt();
    this.clearRetry();
    this.promptId = null;
    this.workspaceHooks?.turnEnded(this.proc);
    const ending = this.updates.finish();
    if (event.error) return [...ending, { type: 'failure', message: acpErrorMessage(event.error, this.description.name) }];
    return [...accepted, ...ending, ...recovered, { type: 'done',
      ...(event.result.stopReason === 'max_tokens' ? { truncated: true } : {}),
      ...(event.result.stopReason === 'refusal' ? { refused: true } : {}) }];
  }

  noteRateLimit(sessionId) {
    if (this.isStreaming && !this.cancelSent && sessionId === this.currentSessionId && this.retry && !this.retry.timer) {
      this.retry.limited = true;
    }
  }

  scheduleRetry() {
    const retry = this.retry, proc = this.proc;
    retry.limited = false;
    retry.startedAt ??= Date.now();
    const delayMs = Math.round(retry.waits[retry.attempt++] * (1 - 0.2 * Math.random()));
    retry.waited += delayMs;
    retry.flowId = `retry-${this.promptId}`;
    retry.timer = setTimeout(() => {
      retry.timer = null;
      try { this.promptId = this.sendPrompt('上一轮被限流打断了，请接着刚才那件事做，不要从头重复已经完成的操作。'); }
      catch (error) {
        for (const signal of this.promptResponse({ id: this.promptId, error })) this.onSignal(proc, signal);
      }
    }, delayMs);
    retry.timer.unref?.();
    return [...this.acceptPrompt(), ...this.updates.finish(), { type: 'flow', id: retry.flowId, kind: 'retry',
      attempt: retry.attempt, maxAttempts: retry.waits.length, activity: true, waitMs: delayMs,
      text: `${this.description.name} 限流，${waitText(delayMs)}后接着这一轮` }];
  }

  clearRetry() {
    if (this.retry?.timer) clearTimeout(this.retry.timer);
    this.retry = null;
  }

  write(proc, text, images, onPromptWritten) {
    if (this.isStreaming || this.workspaceHooks?.running) throw new Error('ACP prompt is still running');
    if (this.workspaceHooks?.write(proc, { text, sessionId: this.currentSessionId,
      sendPrompt: () => this.writePrompt(proc, text, images, onPromptWritten) })) return;
    this.writePrompt(proc, text, images, onPromptWritten);
  }

  writePrompt(proc, text, images, onPromptWritten) {
    this.cancelSent = false;
    this.promptAccepted = false;
    this.retry = { attempt: 0, waited: 0, limited: false, timer: null };
    this.updates = new AcpUpdates(this.cfg.workDir, this.runtime, this.description.name);
    const opening = openingPrompt(this.openingConsumed ? null : this.openingHandoffFile, text);
    this.openingConsumed = true;
    if (opening.error) {
      this.pendingFlows.push({ type: 'flow', kind: 'error', text: '上一个会话的交接读不到了' });
      this.onSignal(proc, { type: 'log', message: `${this.description.name} opening handoff: ${opening.error.message}` });
    }
    this.promptId = this.sendPrompt(opening.text, images, onPromptWritten);
  }

  sendPrompt(text, images, onPromptWritten) {
    return this.request('session/prompt', { sessionId: this.currentSessionId,
      prompt: [...(this.capabilities.directImages ? images || [] : []), { type: 'text', text }] }, onPromptWritten);
  }

  interjectionReady() { return this.isStreaming && !this.cancelSent && !this.sessionRequest; }

  interject(proc, text, images) {
    if (this.capabilities.interjectMode !== 'steer' || !this.interjectionReady()) throw new Error('ACP interjection is not available');
    const id = this.sendPrompt(text, images, error => queueMicrotask(() => this.onSignal(proc, {
      type: error ? 'interjection:undelivered' : 'interjection:delivered', text, interjectionId: id,
      ...(error ? { reason: error.message } : {}),
    })));
    this.promptId = id;
    return id;
  }

  abort(proc) {
    if (this.workspaceHooks?.abort(proc)) return;
    if (!this.isStreaming || this.cancelSent) return;
    if (this.retry?.timer) {
      this.cancelSent = true;
      this.clearRetry();
      this.promptId = null;
      this.workspaceHooks?.turnEnded(proc);
      queueMicrotask(() => this.onSignal(proc, { type: 'done' }));
      return;
    }
    this.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.currentSessionId } }, proc);
    this.cancelSent = true;
  }

  cleanupBackground() {
    this.clearRetry();
    this.workspaceHooks?.stop();
    return 0;
  }

  respondApproval(proc, approval, decision) {
    this.send(approvalResponse(approval, decision, this.description.name), proc);
  }

  takeCredits() {
    const taken = this.pendingCredits;
    this.pendingCredits = null;
    return taken;
  }

  getQuota(sources = {}) {
    return this.runtime.getQuota?.(this.cfg, sources[this.cfg.acp.provider] || this.runtime.quotaSource) || null;
  }
}

AcpRunner.window = require('./acp-window');
module.exports = AcpRunner;
