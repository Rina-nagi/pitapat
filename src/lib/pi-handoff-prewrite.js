'use strict';

const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const HandoffPrewrite = require('./handoff-prewrite');
const PiRunner = require('./runners/pi');
const PiHandoffForkSource = require('./pi-handoff-fork-source');
const { retainPiHandoffFailureRecord } = require('./pi-handoff-failure-record');
const PiHandoffDiagnostics = require('./pi-handoff-diagnostics');
const { productsForWindow } = require('./handoff-products');
const { compactBlocks } = require('./session-index');
const { collectPending } = require('./compact-thread-log');
const { metadata: handoffMetadata, writeWithHeader } = require('./handoff-file');
const { fixPrompt, loadPrompt, validate } = require('./pi-handoff-content');
const { sessionStaleReason } = require('./session-handoff');
const readSessionTail = require('../../kit/import/readSessionTail');
const {
  WORK_APPROVAL_POLICY,
  READ_ONLY_APPROVAL_POLICY,
} = require('./pi-handoff-approval-policy');

const APP_ROOT = path.resolve(__dirname, '..', '..');
const GUARD_EXTENSION = path.resolve(__dirname, '../../kit/pi/handoffPrewriteGuard.ts');
const TEMP_DIRECTORY = '.mousecrew-handoff-prewrite';
const THREAD_ROWS_TIMEOUT_MS = 5000;

function replaceFlag(args, name, value) {
  const index = args.indexOf(name);
  if (index < 0 || index + 1 >= args.length) throw new Error(`Pi spawn argument is missing ${name}`);
  args[index + 1] = value;
}

function privateRoot(cfg) {
  return path.join(path.resolve(cfg.pi.sessionDir), TEMP_DIRECTORY, encodeURIComponent(cfg.id));
}

class PiHandoffPrewrite extends HandoffPrewrite {
  constructor(cfg, deps = {}) {
    super(cfg, deps);
    this.createMcpConfig = deps.createMcpConfig;
    this.openThreadRows = deps.openThreadRows;
    this.diagnostics = new PiHandoffDiagnostics();
    this.threadRowsTimeoutMs = deps.threadRowsTimeoutMs ?? THREAD_ROWS_TIMEOUT_MS;
    this.forkSource = deps.forkSource || new PiHandoffForkSource({ fs: this.fs });
    this.readSessionTail = deps.readSessionTail || readSessionTail;
  }

  privateRoot(cfg) {
    return privateRoot(cfg);
  }

  canPrepare(runtime) {
    const sourceFile = runtime.currentSessionFile();
    return typeof sourceFile === 'string' && path.isAbsolute(sourceFile);
  }

  prepare(runtime, { status, sessionId, startedAt, root, access }) {
    const products = productsForWindow(this.cfg);
    const threadTools = products.some(product => product.threadTools);
    const needsPending = products.some(product => product.pendingLines);
    const sourceFile = runtime.currentSessionFile();
    if (!this.fs.statSync(sourceFile).isFile()) throw new Error('当前 Pi 会话文件不可用');
    const forkSource = this.forkSource.create(sourceFile, root);
    const metadata = handoffMetadata(runtime, sourceFile, startedAt, startedAt);
    const sessionStartedAt = new Date(metadata.startedAt).getTime();
    let compactFiles = [];
    if (needsPending && status.compactions > 0) {
      try {
        // 归段和会话索引用同一份（session-index.compactBlocks）：只取这段会话
        // 开起来以后落的块；开着的那段没有上界。
        compactFiles = compactBlocks(this.fs, this.cfg.workDir, this.cfg.id,
          { sinceMs: sessionStartedAt });
      } catch {}
    }
    // 这段会话压缩块里标了待认领的归线行，交给换窗分叉整理（它有线工具）。
    const pendingLines = needsPending
      ? collectPending(this.fs, this.cfg.workDir, this.cfg.id, { sinceMs: sessionStartedAt })
      : [];
    const promptFor = (product, rows, next) => loadPrompt(this.fs, {
      appRoot: path.resolve(__dirname, '..', '..'), product, threadTools,
      compactFiles, pendingLines, rows, next,
    });
    const forkCfg = {
      ...this.cfg,
      pi: { ...this.cfg.pi, sessionDir: path.join(root, 'sessions') },
    };
    const runner = new PiRunner(forkCfg, {
      spawn: this.spawn,
      ...(this.createMcpConfig ? { createMcpConfig: this.createMcpConfig } : {}),
    });
    const opening = typeof runtime.currentOpeningHandoffFile === 'function'
      ? runtime.currentOpeningHandoffFile()
      : null;
    const built = runner.buildSpawnArgs(
      null, forkSource.file, threadTools ? WORK_APPROVAL_POLICY : READ_ONLY_APPROVAL_POLICY, null, opening, access, true,
    );
    const args = [...built.args];
    replaceFlag(args, '--mousecrew-background-ledger', path.join(root, 'background', 'tasks.json'));
    replaceFlag(args, '--mousecrew-background-log-dir', path.join(root, 'background', 'logs'));
    replaceFlag(args, '--mousecrew-wash-stop-gate', path.join(root, 'wash-stop', 'gate.json'));
    const wakeIndex = args.indexOf('--mousecrew-wake-state-dir');
    if (wakeIndex >= 0) {
      const foregroundWake = args[wakeIndex + 1];
      const forkWake = path.join(root, 'wake');
      try { this.fs.cpSync(foregroundWake, forkWake, { recursive: true }); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      replaceFlag(args, '--mousecrew-wake-state-dir', forkWake);
    }
    const compactIndex = args.indexOf('--mousecrew-self-compaction');
    if (compactIndex >= 0) {
      const compact = JSON.parse(args[compactIndex + 1]);
      args[compactIndex + 1] = JSON.stringify({ ...compact, directory: path.join(root, 'compact') });
    }
    const extensionIndex = args.indexOf('-e');
    if (extensionIndex < 0) throw new Error('Pi spawn arguments have no extension position');
    args.splice(extensionIndex, 0,
      '-e', GUARD_EXTENSION, ...(threadTools ? ['--mousecrew-handoff-crew-tools'] : []));
    const forkIndex = args.indexOf('--fork');
    if (forkIndex < 0) throw new Error('Pi spawn arguments have no fork source');
    args.splice(forkIndex + 2, 0, '--session-id', sessionId);
    return {
      compactions: status.compactions,
      afterEntryId: forkSource.afterEntryId,
      sourceFile,
      forkSourceFile: forkSource.file,
      handoffMetadata: metadata,
      promptFor,
      runner,
      spawnArgs: { ...built, args },
    };
  }

  invalidReason(runtime, record) {
    const status = runtime.status();
    if (status.sessionId !== record.sessionId) return '会话已变';
    if (status.compactions !== record.compactions) return '分叉后发生过压缩';
    return null;
  }

  staleReason(_runtime, record) {
    return sessionStaleReason({ fsImpl: this.fs, config: this.cfg, record, read: this.readSessionTail });
  }

  retainFailureRecord(record) {
    const retained = retainPiHandoffFailureRecord(
      this.fs, this.cfg.pi.sessionDir, this.cfg.id, record,
    );
    record.failureRecordUnavailable = !retained;
    return retained;
  }

  failureDiagnostic(record, _error, phase) {
    return this.diagnostics.format(record, phase);
  }

  _threadRows() {
    if (typeof this.openThreadRows !== 'function') return Promise.resolve([]);
    return new Promise(resolve => {
      let finished = false;
      let timer;
      const finish = rows => {
        if (finished) return;
        finished = true;
        this.clearTimer(timer);
        resolve(Array.isArray(rows) ? rows : []);
      };
      timer = this.setTimer(() => finish([]), this.threadRowsTimeoutMs);
      timer?.unref?.();
      Promise.resolve().then(() => this.openThreadRows()).then(finish, () => finish([]));
    });
  }

  async _sendPrompt(record, proc) {
    const product = this.currentProduct(record);
    const rows = product.threadTools ? await this._threadRows() : [];
    if (this.record !== record || record.settled || record.proc !== proc || proc.exitCode !== null) return;
    record.lastAssistantMessage = null;
    record.handoffValidation = null;
    record.runner.write(proc, record.promptFor(product, rows, record.results.size > 0));
  }

  _finishTurn(record, proc, send) {
    const product = this.currentProduct(record);
    const checked = product && !record.settled ? validate(record.lastAssistantMessage, product) : null;
    if (checked?.fixable && this._askFix(record, proc, product, checked.error)) return;
    this.finishRound(record, () => {
      if (checked.error) {
        record.handoffValidation = checked.error;
        const error = new Error('Pi handoff reply is invalid');
        error.code = 'INVALID_HANDOFF';
        throw error;
      }
      const handoffPath = path.join(record.root, record.products.length === 1 ? 'handoff.md' : `${product.name}.md`);
      const written = writeWithHeader(this.fs, handoffPath, checked.text, {
        ...record.handoffMetadata,
        endedAt: this.now(),
      });
      if (written.error) {
        this.log(`Pi 交接抬头没盖成：code=${written.error.code || written.error.name || 'Error'}`);
      }
      return { handoff: written.handoff, handoffPath };
    }, send);
  }

  _askFix(record, proc, product, reason) {
    const asked = record.fixAsked ??= new Set();
    if (asked.has(product.name) || this.record !== record || proc.exitCode !== null) return false;
    asked.add(product.name);
    try {
      record.runner.write(proc, fixPrompt(this.fs, { appRoot: APP_ROOT, reason }));
      record.lastAssistantMessage = null;
    } catch (error) {
      this.log(`Pi 交接预写重交提醒没发出去：${product.name} code=${error?.code || error?.name || 'Error'}`);
      return false;
    }
    this.log(`Pi 交接预写没过校验，带原因让分叉重交一次：${product.name} ${reason}`);
    return true;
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
      if (record.access.token) this.scopedTokens.activate(record.access.token);
    } catch (error) {
      this.settle(record, error);
      return;
    }
    let buffer = '';
    const decoder = new StringDecoder('utf8');
    let prompted = false;
    let turnStarted = false;
    const send = () => this._sendPrompt(record, proc).catch(error => this.settle(record, error));
    proc.stderr?.on('data', () => {});
    proc.stdout.on('data', raw => {
      buffer += decoder.write(raw);
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        this.activity(record);
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        this.diagnostics.recordAssistantMessage(record, event);
        this.diagnostics.recordRawToolStart(record, event);
        let signals;
        try { signals = record.runner.translate(event); }
        catch (error) { this.settle(record, error); continue; }
        for (const signal of signals) {
          if (signal.type === 'tool' && signal.phase === 'start') {
            this.diagnostics.recordToolStart(record, signal);
          } else if (signal.type === 'tool' && signal.phase === 'end') {
            this.diagnostics.recordToolEnd(record, signal);
          } else if (signal.type === 'ready' && !prompted) {
            prompted = true;
            send();
          } else if (signal.type === 'agent:start') {
            turnStarted = true;
          } else if (signal.type === 'failure' && turnStarted) {
            this.settle(record, new Error(signal.message || 'Pi fork failed'));
          } else if (signal.type === 'approval') {
            this.diagnostics.recordDeniedApproval(record, signal);
            try { record.runner.respondApproval(proc, signal, 'deny'); }
            catch (error) { this.settle(record, error); }
          } else if (signal.type === 'done' && turnStarted) {
            turnStarted = false;
            this._finishTurn(record, proc, send);
          }
        }
      }
    });
    proc.once('error', error => this.settle(record, error));
    // A fork exiting mid-round breaks this pipe (EPIPE, EOF on Windows); an unlistened stream error kills the backend.
    proc.stdin.on('error', error => { if (this.currentProduct(record)) this.settle(record, error); });
    proc.once('close', code => {
      this._revoke(record.access);
      if (record.cleanupAfterClose) this._remove(record.root);
      this.processClosed(record, code);
    });
    try { proc.stdin.write(`${JSON.stringify({ type: 'get_state' })}\n`); }
    catch (error) { this.settle(record, error); }
  }
}

module.exports = PiHandoffPrewrite;
