'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const HandoffPrewrite = require('./handoff-prewrite');
const AcpHandoffDiagnostics = require('./acp-handoff-diagnostics');
const { retainAcpHandoffFailureRecord } = require('./acp-handoff-failure-record');
const AcpRunner = require('./runners/acp');
const providers = require('./acp-providers');
const { MEMORY_SERVER } = require('./McpConfig');
const { atomicWrite } = require('./atomic-file');
const washDirectories = require('../../kit/core/wash-dirs/washDirectories');
const { createHandoffRequest, readHandoff, withHandoffHeader } = require('./session-handoff');
const readChatTail = require('./chat-tail');

const NEXT_NOTE = path.resolve(__dirname, '../../kit/seat/handoff-prewrite-next-note.md');
const LEDGER = 'handoff-prewrite-copies';
const COPY_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Copies whose fork process is still running in this backend, across prewrite instances: a
// window's instance is rebuilt on a config change while the previous fork may still be closing.
const liveCopies = new Set();

function sessionCopyOf(provider) {
  return Object.hasOwn(providers, provider) ? providers[provider].runtime.sessionCopy || null : null;
}

function alive(proc) {
  return !!proc && proc.exitCode === null && proc.signalCode == null;
}

// The brain cannot fork itself: its stored session is copied under a new id and a second
// process loads the copy. Every copy is booked in the App's data directory before it is made
// (never in the workspace, which the window itself can write) and unbooked once removed.
class AcpHandoffPrewrite extends HandoffPrewrite {
  constructor(cfg, deps = {}) {
    super(cfg, { ...deps, kind: 'ACP' });
    this.createMcpConfig = deps.createMcpConfig;
    this.dataDir = deps.dataDir || null;
    this.store = deps.store || null;
    this.diagnostics = new AcpHandoffDiagnostics();
    this.sweepCopies();
  }

  privateRoot(cfg) {
    return washDirectories(cfg.workDir, cfg.id).handoffPrewrite;
  }

  ledgerDirectory() {
    return path.join(this.dataDir, LEDGER, encodeURIComponent(this.cfg.id));
  }

  canPrepare() {
    return !!this.dataDir && !!sessionCopyOf(this.cfg.acp?.provider);
  }

  prepare(runtime, { sessionId, startedAt, root, access }) {
    const sessionCopy = sessionCopyOf(this.cfg.acp.provider);
    const copy = { provider: this.cfg.acp.provider, root: sessionCopy.dataRoot(this.cfg), copyId: crypto.randomUUID() };
    this.fs.mkdirSync(this.ledgerDirectory(), { recursive: true, mode: 0o700 });
    atomicWrite(this.fs, path.join(this.ledgerDirectory(), `${copy.copyId}.json`), JSON.stringify(copy));
    try {
      sessionCopy.copySession(copy.root, sessionId, copy.copyId);
      this.fs.mkdirSync(root, { recursive: true, mode: 0o700 });
      const handoffPath = path.join(root, 'handoff.md');
      const runner = new AcpRunner(this.cfg, {
        onSignal: (proc, signal) => {
          const record = this.record;
          if (record?.proc === proc && !record.settled) record.handleSignal(signal);
        },
        cooldown: runtime.runner.cooldown,
        childEnvironment: env => this.childEnvironment(env, access),
        ...(this.createMcpConfig ? { createMcpConfig: this.createMcpConfig } : {}),
      });
      const spawnArgs = runner.buildSpawnArgs(copy.copyId, null, null, null, null, access, true);
      return {
        copy, handoffPath, runner, spawnArgs, sessionCopy, workDir: this.cfg.workDir,
        chatTailAfterMs: startedAt,
        requestFor: (product, roundStartedAt) => createHandoffRequest(this.cfg, runtime, {
          fsImpl: this.fs, now: this.now, startedAt: roundStartedAt, handoffPath, product,
        }),
        head: (file, handoff) => withHandoffHeader({ fsImpl: this.fs, config: this.cfg, runtime,
          handoffPath: file, handoff, sessionFile: null, now: this.now, startedAt,
          say: (_level, text) => this.log(text) }),
      };
    } catch (error) {
      this.removeCopy(copy);
      throw error;
    }
  }

  invalidReason(runtime, record) {
    return runtime.status().sessionId === record.sessionId ? null : '会话已变';
  }

  // No session file to read back: the window's own chat from the copy on, each reply counted with
  // its tool calls and thinking. When that chat cannot be read, what happened since is unknown.
  staleReason(runtime, record) {
    try {
      return readChatTail({ store: this.store, agent: this.cfg.id, localSessionId: runtime.localSessionId,
        afterMs: record.chatTailAfterMs }).overflow
        ? `预写之后的原话和工具活一共超过普通换窗带的 ${readChatTail.DEFAULT_KEEP_RECENT_TOKENS} tokens` : null;
    } catch (error) { return `原话起点不可用：${error.code || 'read_failed'}`; }
  }

  removeCopy(copy) {
    try {
      sessionCopyOf(copy.provider).removeCopy(copy.root, copy.copyId);
      this.fs.rmSync(path.join(this.ledgerDirectory(), `${copy.copyId}.json`), { force: true });
      return true;
    } catch (error) {
      this.log(`ACP 交接预写副本没删掉：${error?.code || error?.name || 'Error'}`);
      return false;
    }
  }

  // A copy is removed only after its process has exited; the close handler comes back here.
  cleanup(record) {
    if (!record?.copy || record.copyRemoved || alive(record.proc)) return;
    if (!record.proc) record.spawnArgs?.cleanup?.();
    record.copyRemoved = this.removeCopy(record.copy);
  }

  sweepCopies() {
    if (!this.dataDir) return;
    let names;
    try {
      names = this.fs.readdirSync(this.ledgerDirectory());
    } catch (error) {
      if (error.code !== 'ENOENT') this.log(`ACP 交接预写副本账本读不了：${error.code || error.name}`);
      return;
    }
    for (const name of names) {
      const copyId = name.endsWith('.json') ? name.slice(0, -'.json'.length) : '';
      if (!COPY_ID.test(copyId) || liveCopies.has(copyId)) continue;
      let copy;
      try {
        copy = JSON.parse(this.fs.readFileSync(path.join(this.ledgerDirectory(), name), 'utf8'));
      } catch {
        copy = null;
      }
      if (copy?.copyId !== copyId || !sessionCopyOf(copy.provider)
          || typeof copy.root !== 'string' || !path.isAbsolute(copy.root)) {
        this.log(`ACP 交接预写副本账本有一笔认不出：${copyId}`);
        continue;
      }
      this.removeCopy(copy);
    }
  }

  settle(record, error) {
    const timedOut = ['prewrite_stalled', 'prewrite_timeout'].includes(error?.prewriteReason);
    if (timedOut && record.runner?.waitingForRateLimit) error.code = 'rate_limited';
    if (!record.settled && error?.code === 'rate_limited') this.attempted.delete(record.sessionId);
    const results = [...record.results.values()];
    const partialError = error || results.find(result => result.error)?.error;
    if (!record.settled && partialError && results.some(result => result.handoffPath)) {
      record.failureCause ??= { reason: this.failures.reason(partialError, 'prewrite_failed'),
        detail: partialError.code || partialError.name || null };
      this.failures.retain(record);
      this.failures.diagnostic(record, partialError, 'partial');
    }
    super.settle(record, error);
  }

  retainFailureRecord(record) {
    return retainAcpHandoffFailureRecord(this.fs, this.cfg, record);
  }

  failureDiagnostic(record, _error, phase) {
    return this.diagnostics.format(record, phase);
  }

  approve(record, proc, signal, requests) {
    const request = requests.get(signal.requestId);
    requests.delete(signal.requestId);
    const names = this.diagnostics.state(record).names;
    const name = names.get(request?.toolCall?.toolCallId);
    names.delete(request?.toolCall?.toolCallId);
    const readOnly = record.sessionCopy.readOnlyTool(request, name);
    const target = record.sessionCopy.writeTarget(request, this.cfg);
    const allow = signal.source === 'builtin'
      ? !!readOnly || (typeof target === 'string' && target === path.resolve(record.handoffPath))
      : signal.server === MEMORY_SERVER && signal.tool === 'memory_search';
    this.diagnostics.approval(record, this.fs, signal, readOnly || name, allow, this.log);
    record.runner.respondApproval(proc, signal, allow ? 'allow' : 'deny');
  }

  collect(record, product, roundStartedAt) {
    const scratch = record.handoffPath;
    if (record.products.length === 1) {
      return { handoff: readHandoff(this.fs, scratch, roundStartedAt), handoffPath: scratch };
    }
    try {
      const handoff = readHandoff(this.fs, scratch, roundStartedAt);
      const handoffPath = path.join(record.root, `${product.name}.md`);
      this.fs.renameSync(scratch, handoffPath);
      return { handoff: record.head(handoffPath, handoff), handoffPath };
    } finally {
      this.fs.rmSync(scratch, { recursive: true, force: true });
    }
  }

  run(record) {
    const { command, args, env } = record.spawnArgs;
    let proc;
    try {
      proc = this.spawn(command, args, {
        cwd: this.cfg.workDir,
        env: this.childEnvironment(env, record.access),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      record.proc = proc;
      liveCopies.add(record.copy.copyId);
      if (record.access.token) this.scopedTokens.activate(record.access.token);
    } catch (error) {
      this.settle(record, error);
      return;
    }
    const requests = new Map();
    let prompted = false;
    let roundStartedAt = record.startedAt;
    const send = () => {
      try {
        const next = record.results.size > 0;
        if (next) roundStartedAt = this.now();
        const request = record.requestFor(this.currentProduct(record), roundStartedAt);
        this.diagnostics.state(record).lastReply = '';
        const note = next ? `${this.fs.readFileSync(NEXT_NOTE, 'utf8')}\n` : '';
        record.runner.write(proc, note + request.prompt);
      } catch (error) { this.settle(record, error); }
    };
    const handle = signal => {
      if (signal.type === 'delta') {
        this.diagnostics.reply(record, signal.text);
      } else if (signal.type === 'ready' && !prompted) {
        prompted = true;
        send();
      } else if (signal.type === 'startup-blocked' || signal.type === 'failure') {
        const error = new Error(signal.message || 'ACP fork failed');
        if (signal.code) error.code = signal.code;
        this.settle(record, error);
      } else if (signal.type === 'approval') {
        try { this.approve(record, proc, signal, requests); }
        catch (error) { this.settle(record, error); }
      } else if (signal.type === 'done') {
        this.finishRound(record, product => this.collect(record, product, roundStartedAt), send);
      }
    };
    record.handleSignal = handle;
    let buffer = '';
    const decoder = new StringDecoder('utf8');
    proc.stdin.on('error', error => this.settle(record, error));
    proc.stderr?.on('data', () => {});
    proc.stdout.on('data', raw => {
      if (record.settled) return;
      buffer += decoder.write(raw);
      let newline;
      while (!record.settled && (newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        this.activity(record);
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        this.diagnostics.observe(record, this.fs, event, this.log);
        if (event.method === 'session/request_permission') requests.set(event.id, event.params);
        let signals;
        try { signals = record.runner.translate(event); }
        catch (error) { this.settle(record, error); continue; }
        for (const signal of signals) handle(signal);
      }
    });
    proc.once('error', error => this.settle(record, error));
    proc.once('close', code => {
      liveCopies.delete(record.copy.copyId);
      this._revoke(record.access);
      this.processClosed(record, code);
      this.cleanup(record);
      if (record.cleanupAfterClose) this._remove(record.root);
    });
    try {
      record.runner.initialize(proc);
    } catch (error) {
      this.settle(record, error);
    }
  }
}

module.exports = AcpHandoffPrewrite;
