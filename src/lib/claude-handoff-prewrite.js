'use strict';

const crypto = require('node:crypto');
const path = require('node:path');
const HandoffPrewrite = require('./handoff-prewrite');
const ClaudeRunner = require('./runners/claude');
const ClaudeWakeHooks = require('./runners/claude-wake-hooks');
const ClaudeWashReminderHook = require('./runners/claude-wash-reminder-hook');
const readSessionTail = require('../../kit/import/readSessionTail');
const washDirectories = require('../../kit/core/wash-dirs/washDirectories');
const { createHandoffRequest, readHandoff, withHandoffHeader, sessionStaleReason } = require('./session-handoff');

const GUARD = path.resolve(__dirname, '../../kit/claude/handoffPrewriteGuard.js');

function shellQuote(value) {
  return `'${String(value).replaceAll("'", `'"'"'`)}'`;
}

function addGuard(args, command) {
  const output = [...args];
  const settingsIndexes = output
    .map((value, index) => value === '--settings' ? index : -1)
    .filter(index => index >= 0);
  if (settingsIndexes.length > 1) throw new Error('Claude spawn arguments have multiple settings');
  const index = settingsIndexes[0];
  const settings = index === undefined ? {} : JSON.parse(output[index + 1]);
  const hooks = settings.hooks && typeof settings.hooks === 'object'
    && !Array.isArray(settings.hooks) ? settings.hooks : {};
  const preToolUse = Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : [];
  const merged = {
    ...settings,
    hooks: {
      ...hooks,
      PreToolUse: [
        ...preToolUse,
        { matcher: '*', hooks: [{ type: 'command', command }] },
      ],
    },
  };
  if (index === undefined) output.push('--settings', JSON.stringify(merged));
  else output[index + 1] = JSON.stringify(merged);
  return output;
}

class ClaudeHandoffPrewrite extends HandoffPrewrite {
  constructor(cfg, deps = {}) {
    super(cfg, { ...deps, kind: 'Claude' });
    this.createMcpConfig = deps.createMcpConfig;
    this.readSessionTail = deps.readSessionTail || readSessionTail;
    this.runtimeExecutable = deps.runtimeExecutable || process.execPath;
  }

  privateRoot(cfg) {
    return washDirectories(cfg.workDir, cfg.id).handoffPrewrite;
  }

  prepare(runtime, { sessionId, startedAt, root, access }) {
    const sourceFile = runtime.currentSessionFile();
    if (typeof sourceFile !== 'string' || !path.isAbsolute(sourceFile)
        || !this.fs.statSync(sourceFile).isFile()) throw new Error('当前 Claude 会话文件不可用');
    const tail = this.readSessionTail(sourceFile, 'claude', { fsImpl: this.fs });
    const afterEntryId = tail.sourceEntries?.at(-1)?.uuid;
    if (typeof afterEntryId !== 'string' || !afterEntryId) {
      throw new Error('当前 Claude 会话没有可分叉的末条记录');
    }
    this.fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    const handoffPath = path.join(root, 'handoff.md');
    const requestFor = (product, roundStartedAt) => createHandoffRequest(this.cfg, runtime, {
      fsImpl: this.fs, now: this.now, startedAt: roundStartedAt, handoffPath, product,
    });
    const head = (file, handoff) => withHandoffHeader({ fsImpl: this.fs, config: this.cfg, runtime,
      handoffPath: file, handoff, sessionFile: sourceFile, now: this.now, startedAt,
      say: (_level, text) => this.log(text) });
    const nextSessionId = crypto.randomUUID();
    const runner = new ClaudeRunner(this.cfg, {
      ...(this.createMcpConfig ? { createMcpConfig: this.createMcpConfig } : {}),
    });
    const built = runner.buildSpawnArgs(
      null, sessionId, null, null, nextSessionId, access, true,
    );
    const guardCommand = [
      'ELECTRON_RUN_AS_NODE=1', shellQuote(this.runtimeExecutable),
      shellQuote(GUARD), shellQuote(handoffPath),
    ].join(' ');
    const args = addGuard(ClaudeWashReminderHook.strip(ClaudeWakeHooks.strip(built.args)), guardCommand);
    return {
      afterEntryId,
      sourceFile,
      handoffPath,
      requestFor,
      head,
      runner,
      forkSessionId: nextSessionId,
      forkSessionFile: runner.sessionFile(nextSessionId),
      spawnArgs: { ...built, args },
    };
  }

  invalidReason(runtime, record) {
    return runtime.status().sessionId === record.sessionId ? null : '会话已变';
  }

  staleReason(_runtime, record) {
    return sessionStaleReason({ fsImpl: this.fs, config: this.cfg, record, read: this.readSessionTail });
  }

  cleanup(record) {
    if (!record?.forkSessionFile) return;
    try { this.fs.unlinkSync(record.forkSessionFile); }
    catch (error) { if (error.code !== 'ENOENT') this.log(`Claude 交接预写会话清理失败：${error.message}`); }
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
    let roundStartedAt = record.startedAt;
    const send = () => {
      try {
        const next = record.results.size > 0;
        if (next) roundStartedAt = this.now();
        const request = record.requestFor(this.currentProduct(record), roundStartedAt);
        const note = next ? this.fs.readFileSync(path.resolve(__dirname,
          '../../kit/seat/handoff-prewrite-next-note.md'), 'utf8') + '\n' : '';
        record.runner.write(proc, note + request.prompt);
      } catch (error) { this.settle(record, error); }
    };
    proc.stderr?.on('data', () => {});
    proc.stdout.on('data', raw => {
      buffer += raw.toString();
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (!line) continue;
        this.activity(record);
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        let signals;
        try { signals = record.runner.translate(event); }
        catch (error) { this.settle(record, error); continue; }
        for (const signal of signals) {
          if (signal.type === 'failure') {
            this.settle(record, new Error(signal.message || 'Claude fork failed'));
          } else if (signal.type === 'approval') {
            const target = typeof signal.protocol?.input?.file_path === 'string'
              ? path.resolve(this.cfg.workDir, signal.protocol.input.file_path)
              : null;
            const allow = signal.source === 'builtin' && signal.tool === 'Write'
              && target === path.resolve(record.handoffPath);
            try { record.runner.respondApproval(proc, signal, allow ? 'allow' : 'deny'); }
            catch (error) { this.settle(record, error); }
          } else if (signal.type === 'done' && signal.origin?.kind !== 'task-notification') {
            // Resuming a session whose background task was still running first ends a
            // zero-turn notification run; the handoff prompt's own run comes after it.
            this.finishRound(record, product => {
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
            }, send);
          }
        }
      }
    });
    proc.once('error', error => this.settle(record, error));
    proc.once('close', code => {
      this._revoke(record.access);
      this.cleanup(record);
      if (record.cleanupAfterClose) this._remove(record.root);
      this.processClosed(record, code);
    });
    try {
      record.runner.initialize(proc);
      send();
    } catch (error) {
      this.settle(record, error);
    }
  }
}

module.exports = ClaudeHandoffPrewrite;
