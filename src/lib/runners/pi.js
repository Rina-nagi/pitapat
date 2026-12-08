// Pi uses the same normalized runtime signals as the other persistent runner. Its
// initialize method is an RPC handshake: runtime calls it once after process listeners
// are attached, and the get_state response supplies the session update and ready signal.

const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const path = require('node:path');
const { spawn } = require('node:child_process');
const McpConfig = require('../McpConfig');
const detectBilling = require('./pi-billing');
const { getKimiQuota } = require('../kimi-quota');
const { getCodexQuota } = require('../codex-quota');
const { PiWashStopReader, signalFrom } = require('../pi-wash-stop');
const cleanupBackgroundLedger = require('../../../kit/core/background/cleanup');
const washDirectories = require('../../../kit/core/wash-dirs/washDirectories');
const { rawSignal, unknownBlockSignals, isSilent } = require('./raw-event');
const PI_SILENT = require('./pi-silent');
const { stringValue, clipped } = require('./clip');
const { interjectionReply, interjectionEcho, turnReply, reportPromptWritten } = require('./pi-prompt-reply');
const PiRunOwner = require('./pi-run-owner');
const { userMessageText } = require('./claude-text');
const EXTENSIONS = require('./pi-extension-paths');
const { threadsFile: compactThreadsFile } = require('../compact-thread-log');
const { selfCompactionFor } = require('../handoff-products');
const { buildPiSystemPrompt } = require('./system-prompt');
const piWorkspaceHooks = require('./pi-workspace-hooks');
const { piToolDisplayName } = require('./tool-display');
const { PiToolEvents } = require('./pi-tool-events');
const PI_CAPABILITIES = require('../runner-capabilities/pi');

const CitationMarkerFilter = require('../citation-marker-filter');
const { usageSignal } = require('./usage-signal');
const QUOTA_PREFIX = 'mousecrew-quota:';
const BACKGROUND_PREFIX = 'mousecrew-background:';
// Content blocks that start a call's output clock; 'start' never counts.
const STEP_CONTENT_STARTS = new Set(
  ['text_start', 'text_delta', 'thinking_start', 'thinking_delta', 'toolcall_start', 'toolcall_delta']);
const SELF_COMPACTION_PREFIX = 'mousecrew-self-compaction:';
const TOOL_EXECUTION_EVENTS = new Set(['tool_execution_start', 'tool_execution_update', 'tool_execution_end']);
const SELF_COMPACTION_FILES = {
  reminderPath: path.resolve(__dirname, '../../../kit/seat/compact-reminder.md'),
  locationPath: path.resolve(__dirname, '../../../kit/seat/compact-location.md'),
  fallbackPath: path.resolve(__dirname, '../../../kit/seat/recall-fallback.md'),
  threadsNotePath: path.resolve(__dirname, '../../../kit/seat/compact-threads-note.md'),
};

function quotaSignal(event) {
  if (event.type !== 'extension_ui_request' || event.method !== 'notify'
      || typeof event.message !== 'string' || !event.message.startsWith(QUOTA_PREFIX)) return null;
  let value;
  try { value = JSON.parse(event.message.slice(QUOTA_PREFIX.length)); }
  catch { return null; }
  if (!value || value.type !== 'quota' || value.provider !== 'codex' || !Array.isArray(value.windows)) {
    return null;
  }
  const windows = value.windows.filter((window) => (
    Number.isFinite(window.minutes) && window.minutes > 0
    && Number.isFinite(window.usedPercent) && window.usedPercent >= 0 && window.usedPercent <= 100
    && typeof window.resetsAt === 'string' && Number.isFinite(Date.parse(window.resetsAt))
  )).map((window) => ({
    minutes: window.minutes,
    usedPercent: window.usedPercent,
    resetsAt: new Date(window.resetsAt).toISOString(),
  }));
  return windows.length ? { type: 'quota', provider: 'codex', windows } : null;
}
const FIRE_AND_FORGET_METHODS = new Set(['notify', 'setStatus', 'setWidget', 'setTitle', 'set_editor_text']);
// Fire-and-forget UI methods get no response and no "cancelled" log line: pi never
// waits for them (rpc.md). A plain notify is the only one worth a logbook line — its
// notifyType maps to the log level. The text is NOT clipped here: clipping belongs to
// the logbook's clipText alone (it caps every line at 500 code units and backs off a
// trailing high surrogate), and a second clip here would only get cut away there.
// The event carries no extension name (rpc-mode.js), so the source label is just "pi 扩展".
function uiNotifySignal(event) {
  const text = typeof event.message === 'string' ? event.message : String(event.message ?? '');
  const level = event.notifyType === 'warning' ? 'warn' : event.notifyType === 'error' ? 'error' : 'info';
  return { type: 'ui:notify', level, message: `pi 扩展：${text}` };
}
function backgroundSignal(event) {
  if (event.type !== 'extension_ui_request' || event.method !== 'notify'
      || typeof event.message !== 'string' || !event.message.startsWith(BACKGROUND_PREFIX)) return null;
  let value;
  try { value = JSON.parse(event.message.slice(BACKGROUND_PREFIX.length)); }
  catch { return null; }
  if (!value || !['started', 'finished', 'observed'].includes(value.type)) return null;
  if (value.type === 'observed') return typeof value.taskId === 'string' && /^[a-f0-9-]{36}$/.test(value.taskId)
    ? { type: 'background:observed', taskId: value.taskId } : null;
  const task = value.task;
  if (!task || typeof task.id !== 'string' || !/^[a-f0-9-]{36}$/.test(task.id)) return null;
  return { type: `background:${value.type}`, taskId: task.id, taskType: 'pi',
    description: task.label || task.command || '', startedAt: task.startedAt, endedAt: task.endedAt,
    status: task.status === 'exited' ? (task.exitCode === 0 ? 'completed' : 'failed') : task.status,
    exitCode: Number.isInteger(task.exitCode) ? task.exitCode : null,
    outputFile: task.logPath };
}
function selfCompactionSignal(event) {
  if (event.type !== 'extension_ui_request' || event.method !== 'notify'
      || typeof event.message !== 'string' || !event.message.startsWith(SELF_COMPACTION_PREFIX)) return null;
  let value;
  try { value = JSON.parse(event.message.slice(SELF_COMPACTION_PREFIX.length)); }
  catch { return null; }
  if (!value || !['rewrite', 'remind', 'fallback'].includes(value.phase)) return null;
  return {
    type: 'self-compaction', phase: value.phase,
    ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
  };
}
function approvalSignal(event) {
  if (event.type !== 'extension_ui_request'
      || !['select', 'confirm'].includes(event.method)
      || typeof event.id !== 'string') return null;
  let request = null;
  if (typeof event.title === 'string') {
    try {
      const parsed = JSON.parse(event.title);
      if (parsed && parsed.type === 'mousecrew_approval') request = parsed;
    } catch { /* another extension's human title */ }
  }
  return {
    type: 'approval',
    requestId: event.id,
    tool: request && typeof request.tool === 'string' ? request.tool : 'extension',
    title: request && typeof request.title === 'string'
      ? clipped(request.title, 160)
      : clipped(event.title || event.message || 'Pi extension request', 160),
    input: request && typeof request.input === 'string'
      ? clipped(request.input, 1000)
      : clipped({ options: event.options, message: event.message }, 1000),
    source: request && request.source === 'builtin' ? 'builtin' : 'mcp',
    ...(request && typeof request.server === 'string' ? { server: request.server } : {}),
    protocol: {
      method: event.method,
      options: Array.isArray(event.options) ? event.options.filter(value => typeof value === 'string') : [],
    },
    ...(request && request.washRecall === true ? { washRecall: true } : {}),
  };
}
class PiRunner {
  static capabilities = PI_CAPABILITIES;
  static quotaProfile = require('./pi-quota-profile');
  static washProfile = require('./pi-wash').washProfile;
  static recallRecord = require('./pi-recall');
  sessionSpawnInput = require('./pi-wash').sessionSpawnInput;
  constructor(cfg, deps = {}) {
    this.cfg = cfg;
    this._spawn = deps.spawn || spawn;
    this.createMcpConfig = deps.createMcpConfig || ((config, context) => new McpConfig(config, context));
    this.persistent = this.constructor.capabilities.persistent;
    this.turnText = [];
    this.turnTruncated = false;
    this.turnCost = 0;
    this.turnFailure = null;
    this.turnFailureReported = false;
    this.washStopTriggered = false; this.washStopCompaction = false;
    this.washStopReader = new PiWashStopReader(cfg.workDir, cfg.id);
    this.retryGroup = null;
    this.retryGroupCount = 0;
    this.thinkingBlocks = new Map();
    this.toolEvents = new PiToolEvents(cfg.workDir);
    this.thinkingSerial = 0;
    this.flowSerial = 0;
    this.citationFilter = new CitationMarkerFilter();
    this.currentSessionId = null;
    this.currentSessionFile = null;
    this.billing = 'unknown'; // until _detectBilling answers, rows say 'unknown' — never guessed
    this.lastCallProvider = null;
    this.lastCallModel = null;
    this.pendingInterjections = [];
    this.pendingCommandInterjections = new Map();
    this.turnPromptId = null;
    this.turnOpenerDelivered = false;
    this.callStartedAt = null; // output clock's start; message_end consumes it
    this.runs = new PiRunOwner();
  }
  _detectBilling = detectBilling;
  toolDisplayName = piToolDisplayName;
  buildSpawnArgs(sessionId, forkSessionId, approvalPolicy, recallEnv, openingHandoffFile, processAccess, handoffPrewrite) {
    if (this.cfg.pi.args.some(argument => (
      argument === '--system-prompt' || argument.startsWith('--system-prompt=')
    ))) {
      throw new Error(`Pi window ${this.cfg.id} configuration pi.args must not include --system-prompt`);
    }
    const systemPrompt = buildPiSystemPrompt(this.cfg);
    const mcp = this.createMcpConfig(this.cfg, { processAccess }).pi(handoffPrewrite);
    const backgroundDirectory = path.join(this.cfg.workDir, '.mousecrew', 'background', this.cfg.id);
    this.backgroundLedger = path.join(backgroundDirectory, 'tasks.json');
    const args = [
      ...this.cfg.pi.command.slice(1),
      '--mode', 'rpc',
      '--no-context-files',
      '-e', EXTENSIONS.washStop, '--mousecrew-wash-stop-gate', this.washStopReader.gate,
      '-e', EXTENSIONS.pgrepFlGuard, '-e', EXTENSIONS.bashDescription,
      '--system-prompt', systemPrompt.file,
    ];
    for (const prompt of systemPrompt.append) args.push('--append-system-prompt', prompt);
    const skills = path.resolve(this.cfg.workDir, '.agents', 'skills');
    try {
      if (fs.statSync(skills).isDirectory()) args.push('--skill', skills);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error.code)) throw error;
    }
    if ((this.cfg.permissions || 'ask') === 'ask') {
      if (!approvalPolicy) throw new Error('Pi approval policy is required in ask mode');
      args.push('-e', EXTENSIONS.approval);
      args.push('--mousecrew-approval-policy', JSON.stringify({
        ...approvalPolicy,
        mcpServers: mcp.serverNames,
        appMcpServers: mcp.appServerNames,
        mcpExtension: EXTENSIONS.mcp,
        backgroundExtension: EXTENSIONS.background,
        bashDescriptionExtension: EXTENSIONS.bashDescription,
        webExtension: EXTENSIONS.web,
        washDirs: washDirectories(this.cfg.workDir, this.cfg.id),
      }));
    }
    args.push(
      '-e', EXTENSIONS.background,
      '--mousecrew-background-ledger', this.backgroundLedger,
      '--mousecrew-background-log-dir', path.join(backgroundDirectory, 'logs'),
    );
    args.push('-e', EXTENSIONS.web);
    // Duplicate check must mirror the loader: pi resolves extension paths against its
    // own cwd (the window workDir, agent-runtime spawns with it) and expands '~' with
    // the pi process HOME — resolving against our cwd would skip or duplicate the mount.
    const quotaListed = this.cfg.pi.extensions.some((extension) => {
      const expanded = extension === '~' || extension.startsWith('~/')
        ? (this.cfg.pi.env?.HOME || os.homedir()) + extension.slice(1)
        : extension;
      return path.resolve(this.cfg.workDir, expanded) === EXTENSIONS.quota;
    });
    if (!quotaListed) args.push('-e', EXTENSIONS.quota);
    if (this.cfg.autoCompact) args.push('-e', EXTENSIONS.autoCompact);
    args.push('--no-mcp', '-e', EXTENSIONS.mcp, '--mcp-config', mcp.path);
    if (this.cfg.wakeItems?.length) {
      args.push(
        '-e', EXTENSIONS.wake,
        '--mousecrew-wake-items', JSON.stringify(this.cfg.wakeItems),
        '--mousecrew-wake-state-dir', path.join(this.cfg.workDir, '.mousecrew', 'wake', this.cfg.id),
      );
    }
    args.push(
      '--provider', this.cfg.pi.provider,
      '--model', this.cfg.pi.model,
      '--session-dir', this.cfg.pi.sessionDir,
    );
    if (forkSessionId) args.push('--fork', forkSessionId);
    else if (sessionId) args.push('--session', sessionId);
    for (const extension of this.cfg.pi.extensions) args.push('-e', extension);
    args.push(...piWorkspaceHooks(this, mcp, handoffPrewrite));
    if (!this.cfg.pi.extensions.some(extension => path.resolve(extension) === EXTENSIONS.remoteCompaction)) {
      args.push(
        '-e', EXTENSIONS.selfCompaction,
        '--mousecrew-self-compaction', JSON.stringify({
          directory: washDirectories(this.cfg.workDir, this.cfg.id).compact,
          openingHandoffFile: openingHandoffFile || null,
          threadsPath: compactThreadsFile(this.cfg.workDir, this.cfg.id),
          ...selfCompactionFor(this.cfg.compactKind), ...SELF_COMPACTION_FILES,
        }),
      );
    }
    args.push(...this.cfg.pi.args);
    if (this.cfg.effort) args.push('--thinking', this.cfg.effort);
    args.push(...(this.cfg.extraArgs || []));
    const spawn = {
      command: this.cfg.pi.command[0],
      args,
      ...(handoffPrewrite ? { mcpToolSources: { serverNames: mcp.serverNames, appServerNames: mcp.appServerNames } } : {}),
      env: {
        ...(this.cfg.pi.env || {}),
        PI_MCP_CONFIG_MODE: 'exclusive',
        ...(recallEnv || {}),
      },
    };
    return spawn;
  }
  initialize(proc) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    this._proc = proc;
    this.billing = 'unknown';
    this._detectBilling();
    this.turnTruncated = false;
    this.turnText = [];
    this.turnCost = 0;
    this.turnFailure = null;
    this.turnFailureReported = false;
    this.washStopTriggered = false; this.washStopCompaction = false;
    this.retryGroup = null;
    this.retryGroupCount = 0;
    this.thinkingBlocks.clear();
    this.thinkingSerial = 0;
    this.citationFilter = new CitationMarkerFilter();
    this.lastCallProvider = null;
    this.lastCallModel = null;
    this.pendingInterjections = [];
    this.pendingCommandInterjections.clear();
    this.turnOpenerDelivered = false;
    this.callStartedAt = null;
    this.runs.reset();
    proc.stdin.write(`${JSON.stringify({ type: 'get_state' })}\n`);
  }
  sessionFile(sessionId) {
    if (typeof sessionId !== 'string' || sessionId !== this.currentSessionId) return null;
    return this.currentSessionFile;
  }

  _usageSignal(usage, provider, model, stepMs = null) {
    return usageSignal(usage, { billing: this.billing, provider, model, stepMs });
  }

  // Contract-facing wrapper: whatever _translate left unclaimed and
  // unlisted becomes one raw gray row.
  translate(event) {
    return this.runs.translate(this, event, () => {
      const signals = this._translate(event);
      if (!signals.length && !isSilent(PI_SILENT, event)) signals.push(rawSignal(event));
      return signals;
    });
  }

  _translate(event) {
    const washStop = signalFrom(event);
    if (washStop && this.washStopReader.stopBelongs(washStop, this.currentSessionId)) {
      this.washStopTriggered = true; return [washStop];
    }
    const background = backgroundSignal(event);
    if (background) return [background];
    const quota = quotaSignal(event);
    if (quota) return [quota];
    const selfCompaction = selfCompactionSignal(event);
    if (selfCompaction) return [selfCompaction];
    const approval = approvalSignal(event);
    if (approval) return [approval];
    if (event.type === 'extension_ui_request' && typeof event.id === 'string') {
      if (FIRE_AND_FORGET_METHODS.has(event.method)) {
        const notify = event.method === 'notify' ? uiNotifySignal(event) : null;
        return notify ? [notify] : [];
      }
      return [{
        type: 'ui:cancel', requestId: event.id,
        message: `unsupported Pi extension UI method "${event.method || 'unknown'}" was cancelled`,
      }];
    }

    if (event.type === 'response' && event.command === 'get_state' && event.success) {
      const data = event.data || {};
      if (data.sessionId !== this.currentSessionId) {
        this.currentSessionId = typeof data.sessionId === 'string' ? data.sessionId : null;
        this.currentSessionFile = null;
      }
      if (typeof data.sessionFile === 'string' && data.sessionFile) {
        this.currentSessionFile = data.sessionFile;
      }
      const signals = [];
      if (data.sessionId) signals.push({ type: 'session', sessionId: data.sessionId });
      signals.push({ type: 'ready' });
      return signals;
    }

    if (event.type === 'response' && event.command === 'prompt' && typeof event.id === 'string') {
      const interjection = interjectionReply(event, this.pendingCommandInterjections, this.pendingInterjections);
      if (interjection) return interjection;
      const rejected = turnReply(event, this.turnPromptId);
      if (event.id === this.turnPromptId && (event.success === true || rejected)) {
        const written = this.onPromptWritten;
        this.onPromptWritten = null;
        return reportPromptWritten(event, written) || rejected || [];
      }
    }

    if (event.type === 'response' && event.command === 'get_commands') {
      const listed = event.success && Array.isArray(event.data && event.data.commands)
        ? event.data.commands
        : [];
      const extensionNames = new Set(listed.filter(command => (
        command && typeof command.name === 'string' && command.name
        && command.source === 'extension'
      )).map(command => command.name));
      const commands = listed.filter(command => (
        command && typeof command.name === 'string' && command.name
        && (command.source === 'prompt' || command.source === 'skill')
        && !extensionNames.has(command.name)
      )).map(command => ({
        name: command.name,
        ...(typeof command.description === 'string' && command.description
          ? { description: command.description }
          : {}),
        execution: 'model',
      }));
      return [{
        type: 'commands:response', requestId: event.id,
        known: event.success === true, commands,
      }];
    }

    if (event.type === 'response' && event.command === 'get_session_stats') {
      const data = event.success ? (event.data || {}) : {};
      const usage = data.contextUsage;
      let sessionBytes = null;
      if (typeof data.sessionFile === 'string' && data.sessionFile) {
        this.currentSessionFile = data.sessionFile;
        try { sessionBytes = fs.statSync(data.sessionFile).size; }
        catch { /* unavailable is represented as null */ }
      } else if (Object.hasOwn(data, 'sessionFile')) {
        this.currentSessionFile = null;
      }
      return [{
        type: 'context',
        tokens: this.washStopReader.remember(usage),
        window: usage && Number.isFinite(usage.contextWindow) ? usage.contextWindow : null,
        sessionBytes,
        final: true,
      }];
    }

    if (event.type === 'message_start' && event.message && event.message.role === 'user') {
      const text = userMessageText(event.message.content);
      if (!this.turnOpenerDelivered) {
        this.turnOpenerDelivered = true;
        return [];
      }
      return interjectionEcho(text, this.pendingInterjections);
    }
    if (event.type === 'compaction_start') {
      this.washStopCompaction = this.washStopTriggered
        || this.washStopReader.armed(this.currentSessionId) || this.washStopReader.crossed(this.currentSessionId);
      return [{ type: 'compaction', phase: 'start', reason: event.reason,
        ...(this.washStopCompaction ? { hidden: true } : {}) }];
    }

    if (event.type === 'turn_end') return [{ type: 'turn:end' }];

    if (event.type === 'compaction_end') {
      const result = event.result && typeof event.result === 'object' ? event.result : null;
      const hidden = this.washStopCompaction; this.washStopCompaction = false;
      const selfWritten = result?.details?.mousecrewSelfCompaction;
      const signals = [{
        type: 'compaction', phase: 'end', reason: event.reason,
        ...(hidden ? { hidden: true } : {}),
        ok: !event.aborted && !!result,
        tokensBefore: result && Number.isFinite(result.tokensBefore) ? result.tokensBefore : null,
        tokensAfter: result && Number.isFinite(result.estimatedTokensAfter)
          ? result.estimatedTokensAfter
          : null,
        // 小机自写的块真用上了：把块路径和那一次附上的名单带出去，后台照它归线。
        ...(typeof selfWritten?.file === 'string' && !event.aborted
          ? { compactFile: selfWritten.file,
              ...(Array.isArray(selfWritten.threadNames)
                ? { threadNames: selfWritten.threadNames } : {}) }
          : {}),
      }, { type: 'context:refresh' }];
      // pi's own summary call (two merged into one for a split turn). It names no
      // model: compaction runs on the session's current one — the last reply's, or
      // the window's configured one before any reply. A compaction that made no
      // call (an extension handed back its own summary) carries no usage.
      if (!event.aborted && result && result.usage && typeof result.usage === 'object') {
        signals.push({
          ...this._usageSignal(
            result.usage,
            this.lastCallProvider || this.cfg.pi?.provider || null,
            this.lastCallModel || this.cfg.pi?.model || null,
          ),
          caller: 'compaction',
        });
      }
      return signals;
    }

    if (event.type === 'agent_start') {
      this.turnTruncated = false;
      this.thinkingBlocks.clear();
      this.thinkingSerial = 0;
      this.citationFilter = new CitationMarkerFilter();
      return [{ type: 'agent:start' }];
    }

    if (event.type === 'auto_retry_start') {
      if (event.attempt === 1 || !this.retryGroup) {
        this.retryGroupCount++;
        this.retryGroup = { number: this.retryGroupCount, startedAt: Date.now(), lastError: '' };
      }
      const message = stringValue(event.errorMessage || 'Unknown error');
      this.retryGroup.lastError = message;
      const delaySeconds = Number.isFinite(event.delayMs) ? event.delayMs / 1000 : 0;
      const id = `retry-${this.retryGroup.number}-${event.attempt}`;
      this.retryGroup.lastId = id;
      return [{
        type: 'flow', id, kind: 'retry',
        attempt: Number.isFinite(event.attempt) ? event.attempt : null,
        maxAttempts: Number.isFinite(event.maxAttempts) ? event.maxAttempts : null,
        text: `retry ${event.attempt}/${event.maxAttempts} in ${delaySeconds}s · ${message}`,
      }];
    }

    if (event.type === 'auto_retry_end') {
      const group = this.retryGroup;
      if (event.success) {
        this.turnFailure = null;
        this.turnFailureReported = false;
        this.retryGroup = null;
        if (!group) return [];
        const attempts = Number.isFinite(event.attempt) ? event.attempt : 0;
        return [{
          type: 'flow', id: group.lastId, kind: 'recovered',
          text: `recovered after ${attempts} ${attempts === 1 ? 'retry' : 'retries'} · ${group.lastError}`,
          durationMs: Math.max(0, Date.now() - group.startedAt),
        }];
      }
      const finalError = stringValue(event.finalError || 'Unknown error');
      this.retryGroup = null;
      if (finalError === 'Retry cancelled') {
        this.turnFailure = null;
        this.turnFailureReported = false;
        return [];
      }
      const attempts = Number.isFinite(event.attempt) ? event.attempt : 0;
      this.turnFailure = finalError;
      this.turnFailureReported = true;
      return [{
        type: 'flow', id: `retry-failed-${group?.number || this.retryGroupCount}`, kind: 'error',
        text: `Retry failed after ${attempts} ${attempts === 1 ? 'attempt' : 'attempts'}: ${finalError}`,
      }];
    }

    if (event.type === 'message_update') {
      const update = event.assistantMessageEvent || {};
      if (this.callStartedAt === null && STEP_CONTENT_STARTS.has(update.type)) {
        this.callStartedAt = Date.now();
      }
      if (update.type === 'text_delta' && typeof update.delta === 'string') {
        const text = this.citationFilter.push(update.delta);
        return text ? [{ type: 'delta', text, activity: true }] : [];
      }
      const key = Number.isInteger(update.contentIndex) ? update.contentIndex : null;
      if (update.type === 'thinking_start' && key !== null) {
        const block = {
          id: `thought-${++this.thinkingSerial}`,
          startedAt: Date.now(),
        };
        this.thinkingBlocks.set(key, block);
        return [{
          type: 'thinking', phase: 'start', id: block.id,
          startedAt: block.startedAt, activity: true,
        }];
      }
      const block = key === null ? null : this.thinkingBlocks.get(key);
      if (update.type === 'thinking_delta' && block && typeof update.delta === 'string') {
        return [{
          type: 'thinking', phase: 'delta', id: block.id,
          text: update.delta, activity: true,
        }];
      }
      if (update.type === 'thinking_end' && block) {
        this.thinkingBlocks.delete(key);
        return [{
          type: 'thinking', phase: 'end', id: block.id,
          durationMs: Math.max(0, Date.now() - block.startedAt), activity: true,
        }];
      }
      return [];
    }

    if (TOOL_EXECUTION_EVENTS.has(event.type)) return [this.toolEvents.signal(event)];

    if (event.type === 'message_end' && event.message && event.message.role === 'assistant') {
      this.turnTruncated = event.message.stopReason === 'length';
      const text = CitationMarkerFilter.strip((event.message.content || [])
        .filter((block) => block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join(''));
      const usage = event.message.usage || {};
      const cost = usage.cost && Number.isFinite(usage.cost.total) ? usage.cost.total : 0;
      this.turnText.push(text);
      this.turnCost += cost;
      // One usage row per model call — numbers and names only, and the model that
      // actually answered (responseModel first, like pi's own ledger). A call that
      // ended in an error still spent its tokens, so it reports the same.
      const named = event.message.responseModel || event.message.model;
      const stepMs = this.callStartedAt === null
        ? null : Math.max(0, Date.now() - this.callStartedAt);
      this.callStartedAt = null;
      const usageSignal = this._usageSignal(
        usage,
        typeof event.message.provider === 'string' && event.message.provider ? event.message.provider : null,
        typeof named === 'string' && named ? named : null,
        stepMs,
      );
      if (usageSignal.provider) this.lastCallProvider = usageSignal.provider;
      if (usageSignal.model) this.lastCallModel = usageSignal.model;
      // 消息边界收拢流式尾巴：没闭合的记号到下一条消息就不能再配对了。
      const tail = this.citationFilter.flush();
      if (event.message.stopReason === 'error'
          && !(this.washStopTriggered && event.message.errorMessage === 'This operation was aborted')) {
        this.turnFailure = stringValue(event.message.errorMessage || 'unknown error');
        this.turnFailureReported = false;
      }
      // Unknown blocks still draw a row. Known = pi-ai's MessageContent
      // union; toolCalls draw as tool_execution_*.
      const unknownBlocks = unknownBlockSignals('message_end', event.message.content, ['text', 'thinking', 'toolCall']);
      return [
        ...(tail ? [{ type: 'delta', text: tail, activity: true }] : []),
        { type: 'text:end', content: text },
        usageSignal,
        // Every model call nudges the context window — ask pi for the fresh number now
        // instead of waiting for end of turn, so the status line tracks during the turn.
        { type: 'context:refresh' },
        ...unknownBlocks,
      ];
    }

    if (event.type === 'agent_settled') {
      if (!this.pendingInterjections.length && !this.pendingCommandInterjections.size) {
        this.turnOpenerDelivered = false;
      }
      const tail = this.citationFilter.flush();
      const failure = this.turnFailure;
      const failureReported = this.turnFailureReported;
      const signal = failure
        ? { type: 'failure', message: failure, reported: true }
        : {
          type: 'done',
          text: this.turnText.join(''),
          sessionId: null,
          cost: this.turnCost,
          ...(this.turnTruncated ? { truncated: true } : {}),
        };
      this.turnTruncated = false;
      this.turnText = [];
      this.turnCost = 0;
      this.turnFailure = null;
      this.turnFailureReported = false;
      this.washStopTriggered = false;
      this.retryGroup = null;
      this.retryGroupCount = 0;
      this.thinkingBlocks.clear();
      this.thinkingSerial = 0;
      const signals = tail ? [{ type: 'delta', text: tail, activity: true }] : [];
      signals.push({ type: 'context:refresh' });
      if (failure && !failureReported) {
        signals.push({
          type: 'flow', id: `error-${++this.flowSerial}`, kind: 'error', text: failure,
        });
      }
      signals.push(signal);
      return signals;
    }

    if (event.type === 'extension_error') {
      const source = event.extensionPath || 'extension';
      const phase = event.event ? ` during ${event.event}` : '';
      return [{
        type: 'flow', id: `extension-${++this.flowSerial}`, kind: 'process',
        text: `extension error · ${source}${phase}: ${event.error || 'unknown error'}`,
      }];
    }

    return [];
  }

  cleanupBackground(onWarning) {
    if (!this.backgroundLedger) {
      const directory = path.join(this.cfg.workDir, '.mousecrew', 'background', this.cfg.id);
      this.backgroundLedger = path.join(directory, 'tasks.json');
    }
    return cleanupBackgroundLedger(this.backgroundLedger, onWarning);
  }

  write(proc, text, images = [], onPromptWritten) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    const message = { type: 'prompt', message: text, streamingBehavior: 'followUp', id: crypto.randomUUID() };
    if (images.length) message.images = images;
    this.turnPromptId = message.id;
    this.runs.wrote(text);
    this.onPromptWritten = onPromptWritten;
    this.turnTruncated = false;
    this.turnOpenerDelivered = false;
    proc.stdin.write(`${JSON.stringify(message)}\n`);
  }

  interject(proc, text, images = [], opts = {}) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    const message = { type: 'prompt', message: text, streamingBehavior: 'steer', id: crypto.randomUUID() };
    if (images.length) message.images = images;
    const id = message.id;
    if (opts.command) {
      this.pendingCommandInterjections.set(id, text);
    } else {
      this.pendingInterjections.push({ id, text });
    }
    try { proc.stdin.write(`${JSON.stringify(message)}\n`); }
    catch (error) {
      if (opts.command) this.pendingCommandInterjections.delete(id);
      else this.pendingInterjections.pop();
      throw error;
    }
    return opts.command ? id : null;
  }

  interjectionWaitLeft(now, wait) {
    return this.runs.interjectionWaitLeft(this, now, wait);
  }

  clearInterjections() {
    this.pendingInterjections = [];
    this.pendingCommandInterjections.clear();
  }

  interjectionReady() {
    return this.turnOpenerDelivered;
  }

  abort(proc) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    this.runs.aborted();
    proc.stdin.write(`${JSON.stringify({ type: 'abort' })}\n`);
  }

  respondApproval(proc, approval, decision) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    const response = { type: 'extension_ui_response', id: approval.requestId };
    if (decision === 'cancelled') {
      response.cancelled = true;
    } else if (approval.protocol.method === 'confirm') {
      response.confirmed = decision === 'allow' || decision === 'allow_session';
    } else {
      const options = approval.protocol.options;
      const find = pattern => options.find(option => pattern.test(option));
      if (decision === 'allow_session') {
        response.value = find(/session/i) || find(/allow|yes/i) || options[0];
      } else if (decision === 'allow') {
        response.value = find(/once/i) || find(/allow|yes/i) || options[0];
      } else {
        response.value = find(/deny|block|no/i);
        if (response.value === undefined) response.cancelled = true;
      }
    }
    proc.stdin.write(`${JSON.stringify(response)}\n`);
  }

  requestContext(proc) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    proc.stdin.write(`${JSON.stringify({ type: 'get_session_stats' })}\n`);
  }

  requestCommands(proc, requestId) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    proc.stdin.write(`${JSON.stringify({ type: 'get_commands', id: requestId })}\n`);
  }

  getQuota(sources) {
    return getKimiQuota(this.cfg.pi, sources.kimi) || getCodexQuota(this.cfg.pi, this.billing, sources.codex);
  }
}

PiRunner.window = require('./pi-window');
module.exports = PiRunner;
