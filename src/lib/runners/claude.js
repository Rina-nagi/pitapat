// AgentRuntime consumes normalized signals: ready marks an initialized process,
// delta carries turn text, context reports the current token level, and done closes a
// turn. A separate session update carries the persisted conversation id. The activity
// flag preserves idle-timeout resets without exposing protocol event names to runtime.

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const McpConfig = require('../McpConfig');
const claudeProjectDirectory = require('../../../kit/import/claudeProjectDirectory');
const { ClaudeAccount } = require('./claude-account');
const insideWashDirs = require('../../../kit/core/wash-dirs/insideWashDirs');
const mkdirPArg = require('../../../kit/core/wash-dirs/mkdirPArg');
const washDirectories = require('../../../kit/core/wash-dirs/washDirectories');
const claudeQuotaWindows = require('./claude-quota');
const { rawSignal, rawBlockSignal, isSilent } = require('./raw-event');
const CLAUDE_SILENT = require('./claude-silent');
const { ASSISTANT_BLOCK_KNOWN, USER_BLOCK_KNOWN } = require('./claude-silent');
const ClaudeWakeHooks = require('./claude-wake-hooks');
const { stringValue, clipped } = require('./clip');
const { buildClaudeSystemPrompt } = require('./system-prompt');
const toolDisplay = require('./tool-display');
const { finalContextSignal } = require('./claude-context-window');
const CLAUDE_CAPABILITIES = require('../runner-capabilities/claude');
const translateBackground = require('./claude-background');
const ClaudeDelivery = require('./claude-delivery');
const ClaudeAssistantBoundary = require('./ClaudeAssistantBoundary');
const slashCommands = require('./claude-slash-commands');
const workspaceHooks = require('./claude-workspace-hooks');
const spawnArgs = require('./claude-spawn-args');
const ClaudeWorkspaceNotices = require('./claude-workspace-notices');
const { contentText, userMessageText } = require('./claude-text');

class ClaudeRunner {
  static capabilities = CLAUDE_CAPABILITIES;
  static quotaProfile = require('./claude-quota-profile');
  static washProfile = require('./claude-wash').washProfile;
  static recallRecord = require('./claude-recall');
  sessionSpawnInput = require('./claude-wash').sessionSpawnInput;

  constructor(cfg, deps = {}) {
    this.cfg = cfg;
    this.createMcpConfig = deps.createMcpConfig || ((config, context) => new McpConfig(config, context));
    this.persistent = this.constructor.capabilities.persistent;
    this.account = new ClaudeAccount();
    this.mainModel = null;
    this.toolNames = new Map();
    this.turnContextTokens = null;
    this.currentSessionId = null;
    this.sessionLookup = null;
    this.retryGroup = null;
    this.retryGroupCount = 0;
    this.thinkingBlocks = new Map();
    this.thinkingSerial = 0;
    this.textBlockStreamed = false;
    this.flowSerial = 0;
    this.turnTruncated = false;
    this.turnRefused = false;
    this.pendingUsage = null;
    this.localCommand = null;
    this.wakeHooks = new ClaudeWakeHooks(deps.runtimeExecutable);
    this.authenticationFailure = null;
    this.delivery = new ClaudeDelivery();
    this.assistantBoundary = new ClaudeAssistantBoundary();
    this.workspaceDeps = deps.workspaceHooks || {};
    this.workspaceSession = null;
    this.workspaceNotices = new ClaudeWorkspaceNotices();
    // The current model call's output-streaming start (its first content block),
    // consumed by the flush that ends that call's pending usage.
    this.callStartedAt = null;
  }

  _selectSession(sessionId) {
    if (!sessionId || sessionId === this.currentSessionId) return;
    this.currentSessionId = sessionId;
    this.sessionLookup = null;
  }

  _sessionBytes(sessionId) {
    this._selectSession(sessionId);
    if (!sessionId) return { bytes: null, log: null };

    if (!this.sessionLookup) {
      let matches = [];
      let reason = null;
      try {
        const projects = path.join(this.cfg.claudeHome, 'projects');
        matches = fs.readdirSync(projects, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => path.join(projects, entry.name, `${sessionId}.jsonl`))
          .filter((candidate) => {
            try { return fs.statSync(candidate).isFile(); }
            catch (error) {
              if (error.code === 'ENOENT') return false;
              throw error;
            }
          });
        if (matches.length === 0) reason = `Claude session file not found for ${sessionId}`;
        if (matches.length > 1) reason = `multiple Claude session files found for ${sessionId}`;
      } catch {
        reason = `Claude session lookup unavailable for ${sessionId}`;
      }
      this.sessionLookup = {
        path: matches.length === 1 ? matches[0] : null,
        reason,
        reported: false,
        statReported: false,
      };
    }

    const lookup = this.sessionLookup;
    let log = null;
    if (!lookup.path) {
      if (!lookup.reported) {
        lookup.reported = true;
        log = lookup.reason;
      }
      return { bytes: null, log };
    }

    try {
      return { bytes: fs.statSync(lookup.path).size, log: null };
    } catch {
      if (!lookup.statReported) {
        lookup.statReported = true;
        log = `Claude session file unavailable for ${sessionId}`;
      }
      return { bytes: null, log };
    }
  }

  buildSpawnArgs(sessionId, forkSessionId, _approvalPolicy, recallEnv, nextSessionId, processAccess, handoffPrewrite) {
    const args = spawnArgs.spawnArgsHeader(
      this, forkSessionId, sessionId, nextSessionId, processAccess, handoffPrewrite,
    );
    const spawn = { command: this.cfg.cliCommand || 'claude', args };
    const env = spawnArgs.spawnEnvironment(this.cfg, recallEnv);
    if (env) spawn.env = env;
    if (handoffPrewrite) return spawn;
    this.workspaceNotices.clear();
    this.workspaceSession = { host: null };
    workspaceHooks.attachWorkspaceHooks(this, spawn, this.cfg, this.workspaceDeps);
    return spawn;
  }

  _workspaceNotice(key, text, session = this.workspaceSession) {
    this.workspaceNotices.notice(key, text, session);
  }


  sessionFile(sessionId) {
    if (typeof sessionId !== 'string' || !sessionId) return null;
    return path.resolve(
      this.cfg.claudeHome, 'projects', claudeProjectDirectory(this.cfg.workDir),
      `${sessionId}.jsonl`,
    );
  }

  initialize(proc) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    this.delivery.resetProcess();
    this.assistantBoundary.reset();
    proc.stdin.write(`${JSON.stringify({
      type: 'control_request',
      request_id: this.account.initializeRequest(this.cfg),
      request: { subtype: 'initialize', perTaskStopAffordance: true },
    })}\n`);
    // Claude accepts a user message immediately after this declaration. Its init
    // event belongs to that turn, so the runtime must not wait for it before writing.
    return false;
  }

  // translate() is the contract-facing wrapper: whatever _translate left
  // unclaimed and unlisted becomes one raw gray row in the terminal. Internal
  // side-signals do not count as shown: a session_id echo accompanies every
  // event and must not swallow an unknown type or subtype.
  translate(event) {
    this.assistantBoundary.observe(event);
    this.account.read(event);
    if (translateBackground.shouldFilter(this, event)) return [];
    const signals = this._translate(event);
    const contentSignals = signals.filter((signal) => signal.type !== 'session');
    if (!contentSignals.length && !isSilent(CLAUDE_SILENT, event)) {
      signals.push(rawSignal(event));
    }
    this.workspaceNotices.drain(this.workspaceSession, signals);
    return signals;
  }

  _translate(event) {
    const signals = [];
    if (event.session_id) {
      this._selectSession(event.session_id);
      signals.push({ type: 'session', sessionId: event.session_id });
    }
    const wakeHook = this.wakeHooks.claim(event);
    if (wakeHook) return workspaceHooks.foreignHookSignals(this, wakeHook, event, signals);

    if (event.type === 'rate_limit_event') {
      const windows = claudeQuotaWindows(event.rate_limit_info && event.rate_limit_info.unifiedWindows);
      if (windows.length) signals.push({ type: 'quota', provider: 'claude', windows,
        ...(this.account.quotaAccount ? { account: this.account.quotaAccount } : {}) });
      return signals;
    }

    if (event.type === 'system' && event.subtype === 'api_retry') {
      if (event.attempt === 1 || !this.retryGroup) {
        this.retryGroupCount++;
        this.retryGroup = {
          number: this.retryGroupCount,
          startedAt: Date.now(),
          lastError: '',
          lastAttempt: 0,
          lastId: null,
        };
      }
      const status = event.error_status === null || event.error_status === undefined
        ? ''
        : `${event.error_status} `;
      const error = `${status}${stringValue(event.error || 'unknown')}`;
      const delaySeconds = Number.isFinite(event.retry_delay_ms)
        ? event.retry_delay_ms / 1000
        : 0;
      const id = `retry-${this.retryGroup.number}-${event.attempt}`;
      this.retryGroup.lastError = error;
      this.retryGroup.lastAttempt = event.attempt;
      this.retryGroup.lastId = id;
      signals.push({
        type: 'flow', id, kind: 'retry',
        attempt: Number.isFinite(event.attempt) ? event.attempt : null,
        maxAttempts: Number.isFinite(event.max_retries) ? event.max_retries : null,
        text: `retry ${event.attempt}/${event.max_retries} in ${delaySeconds}s · ${error}`,
      });
      return signals;
    }

    if (event.type === 'control_request'
        && event.request && event.request.subtype === 'can_use_tool') {
      const request = event.request;
      const mcpServer = typeof request.mcp_server === 'string'
        ? request.mcp_server
        : request.mcp_server && typeof request.mcp_server.name === 'string'
          ? request.mcp_server.name
          : null;
      signals.push({
        type: 'approval',
        requestId: event.request_id,
        tool: request.tool_name,
        title: clipped(request.display_name || request.description || request.tool_name, 160),
        input: clipped(request.input, 1000),
        source: mcpServer ? 'mcp' : 'builtin',
        ...(mcpServer ? { server: mcpServer } : {}),
        protocol: { input: request.input },
        ...(this._washAllow(request) ? { instantAllow: true } : {}),
      });
      return signals;
    }

    const background = translateBackground(event);
    if (background) return signals.concat(background);
    signals.push(...translateBackground.outputCandidate(event));

    if (event.type === 'system' && event.subtype === 'init') {
      this.turnTruncated = false;
      this.turnRefused = false;
      this.toolNames.clear();
      this.turnContextTokens = null;
      this.retryGroup = null;
      this.retryGroupCount = 0;
      this.thinkingBlocks.clear();
      this.thinkingSerial = 0;
      this.textBlockStreamed = false;
      this.pendingUsage = null;
      this.callStartedAt = null;
      this.localCommand = null;
      this.mainModel = typeof event.model === 'string' ? event.model : null;
      if (Array.isArray(event.slash_commands)) {
        signals.push({ type: 'commands:replace', commands: slashCommands(event) });
      }
      signals.push({ type: 'ready' });
      signals.push(this.assistantBoundary.startSignal());
      return signals;
    }

    if (event.type === 'stream_event') {
      const stream = event.event || {};
      // The call's clock starts when its first content block arrives — text,
      // thinking or tool-call args, whichever is first. message_start only means
      // the response opened; subagent streams share the shape and never count.
      if (!event.parent_tool_use_id && this.callStartedAt === null
          && (stream.type === 'content_block_start' || stream.type === 'content_block_delta')) {
        this.callStartedAt = Date.now();
      }
      if (stream.type === 'message_start') {
        this.textBlockStreamed = false;
        // Subagent calls are not in this ledger: their events, if a future
        // Claude Code streams them at all, arrive marked parent_tool_use_id —
        // they never open, merge into, or settle the main line's pending call.
        if (!event.parent_tool_use_id) {
          this._flushUsage(signals);
          const message = stream.message || {};
          const usage = message.usage;
          this.pendingUsage = usage && typeof usage === 'object'
            ? {
              model: typeof message.model === 'string' && message.model ? message.model : null,
              input: Number.isFinite(usage.input_tokens) ? usage.input_tokens : null,
              cacheRead: Number.isFinite(usage.cache_read_input_tokens) ? usage.cache_read_input_tokens : null,
              cacheWrite: Number.isFinite(usage.cache_creation_input_tokens) ? usage.cache_creation_input_tokens : null,
              output: Number.isFinite(usage.output_tokens) ? usage.output_tokens : null,
            }
            : null;
        }
        return signals;
      }
      if (stream.type === 'message_delta') {
        const usage = stream.usage;
        if (usage && this.pendingUsage && !event.parent_tool_use_id) {
          // The delta's counts are the final ones for every field it carries.
          if (Number.isFinite(usage.input_tokens)) this.pendingUsage.input = usage.input_tokens;
          if (Number.isFinite(usage.cache_read_input_tokens)) this.pendingUsage.cacheRead = usage.cache_read_input_tokens;
          if (Number.isFinite(usage.cache_creation_input_tokens)) this.pendingUsage.cacheWrite = usage.cache_creation_input_tokens;
          if (Number.isFinite(usage.output_tokens)) this.pendingUsage.output = usage.output_tokens;
        }
        return signals;
      }
      if (stream.type === 'message_stop') {
        if (!event.parent_tool_use_id) this._flushUsage(signals);
        return signals;
      }
      if (stream.type === 'content_block_start'
          && stream.content_block && stream.content_block.type === 'text') {
        this.textBlockStreamed = false;
        return signals;
      }
      if (stream.type === 'content_block_start'
          && Number.isInteger(stream.index)
          && stream.content_block && stream.content_block.type === 'thinking') {
        const block = {
          id: `thought-${++this.thinkingSerial}`,
          startedAt: Date.now(),
        };
        this.thinkingBlocks.set(stream.index, block);
        signals.push({
          type: 'thinking', phase: 'start', id: block.id,
          startedAt: block.startedAt, activity: true,
        });
        return signals;
      }
      if (stream.type === 'content_block_delta'
        && stream.delta && stream.delta.type === 'text_delta'
        && typeof stream.delta.text === 'string') {
        this.textBlockStreamed = true;
        signals.push({ type: 'delta', text: stream.delta.text, activity: true });
        return signals;
      }
      const thinking = Number.isInteger(stream.index)
        ? this.thinkingBlocks.get(stream.index)
        : null;
      if (stream.type === 'content_block_delta'
          && stream.delta && stream.delta.type === 'thinking_delta'
          && thinking && typeof stream.delta.thinking === 'string') {
        signals.push({
          type: 'thinking', phase: 'delta', id: thinking.id,
          text: stream.delta.thinking, activity: true,
        });
        return signals;
      }
      if (stream.type === 'content_block_stop' && thinking) {
        this.thinkingBlocks.delete(stream.index);
        signals.push({
          type: 'thinking', phase: 'end', id: thinking.id,
          durationMs: Math.max(0, Date.now() - thinking.startedAt), activity: true,
        });
      }
      return signals;
    }

    if (event.type === 'assistant') {
      this.turnTruncated = event.message?.stop_reason === 'max_tokens';
      this.turnRefused = event.message?.stop_reason === 'refusal';
      if (event.is_api_error_message) {
        if (event.error === 'authentication_failed') {
          const message = contentText(event.message && event.message.content);
          this.authenticationFailure = message;
          signals.push({ type: 'login-required', message });
          signals.push({ type: 'flow', id: `error-${++this.flowSerial}`, kind: 'error', text: message });
        }
        return signals;
      }
      const message = event.message || {};
      const localRun = event.local_command_run;
      if (message.model === '<synthetic>' && (localRun
          || event.local_command_source || event.local_command_outcome)) {
        this.localCommand = {
          command: localRun && typeof localRun.command === 'string' && localRun.command
            ? localRun.command
            : null,
          text: contentText(message.content),
        };
        return signals;
      }
      const turnSignals = [];
      let recovered = null;
      if (this.retryGroup) {
        const group = this.retryGroup;
        this.retryGroup = null;
        recovered = {
          type: 'flow', id: group.lastId, kind: 'recovered',
          text: `recovered after ${group.lastAttempt} ${group.lastAttempt === 1 ? 'retry' : 'retries'} · ${group.lastError}`,
          durationMs: Math.max(0, Date.now() - group.startedAt),
        };
      }
      const usage = event.message && event.message.usage;
      if (usage) {
        const tokens = (usage.cache_read_input_tokens || 0)
          + (usage.cache_creation_input_tokens || 0)
          + (usage.input_tokens || 0);
        if (tokens > 0) {
          this.turnContextTokens = tokens;
          turnSignals.push({ type: 'context', tokens });
        }
      }
      const blocks = (event.message && event.message.content) || [];
      for (const block of blocks) {
        if (block.type === 'text' && typeof block.text === 'string') {
          if (!this.textBlockStreamed && block.text) {
            turnSignals.push({ type: 'delta', text: block.text, activity: true });
          }
          turnSignals.push({ type: 'text:end', content: block.text });
          this.textBlockStreamed = false;
        } else if (block.type === 'tool_use') {
          this.toolNames.set(block.id, block.name);
          const display = toolDisplay(block.name, block.input, this.cfg.workDir);
          turnSignals.push({
            type: 'tool', phase: 'start', id: block.id, name: block.name,
            input: clipped(block.input, 300),
            ...(display ? { display } : {}),
          });
        } else if (!ASSISTANT_BLOCK_KNOWN.has(block.type)) {
          turnSignals.push(rawBlockSignal('assistant', block));
        }
      }
      const activity = turnSignals.find(signal => ['context', 'tool'].includes(signal.type));
      if (activity) activity.activity = true;
      if (recovered) turnSignals.push(recovered);
      signals.push(...turnSignals);
      return signals;
    }

    signals.push(...translateBackground.replay(event));
    if (event.type === 'user' && event.isReplay === true) {
      const delivered = this.delivery.claimReplay(
        userMessageText(event.message && event.message.content),
      );
      if (delivered) signals.push(delivered);
      return signals;
    }

    if (event.type === 'user') {
      for (const block of (event.message && event.message.content) || []) {
        if (block.type === 'tool_result') {
          const name = this.toolNames.get(block.tool_use_id);
          this.toolNames.delete(block.tool_use_id);
          signals.push({
            type: 'tool', phase: 'end', id: block.tool_use_id, name,
            output: clipped(contentText(block.content), 2000), isError: !!block.is_error,
          });
        } else if (!USER_BLOCK_KNOWN.has(block.type)) {
          signals.push(rawBlockSignal('user', block));
        }
      }
      if (signals.length > 0) signals[0].activity = true;
      return signals;
    }

    if (event.type === 'result') {
      const turn = this.delivery.settleResult();
      this.toolNames.clear();
      this._flushUsage(signals);
      if (event.num_turns === 0 && this.localCommand) {
        signals.push({
          type: 'command:done',
          command: typeof event.local_command === 'string'
            ? event.local_command
            : this.localCommand.command,
          text: typeof event.result === 'string' ? event.result : this.localCommand.text,
        });
        this.localCommand = null;
        this.turnContextTokens = null;
        this.retryGroup = null;
        this.retryGroupCount = 0;
        this.thinkingBlocks.clear();
        this.thinkingSerial = 0;
        this.textBlockStreamed = false;
        return signals;
      }
      this.localCommand = null;
      const sessionId = event.session_id || this.currentSessionId;
      const session = this._sessionBytes(sessionId);
      signals.push(finalContextSignal(event.modelUsage, {
        tokens: this.turnContextTokens, model: this.mainModel,
        fallback: this.cfg.contextLimit, sessionBytes: session.bytes,
      }));
      if (session.log) signals.push({ type: 'log', message: session.log });
      const authenticationFailure = this.authenticationFailure;
      const emptyNotification = event.num_turns === 0 && event.result === ''
        && event.origin?.kind === 'task-notification';
      if (event.is_error === true && !turn.abortRequested) {
        const error = typeof event.result === 'string'
          ? event.result
          : Array.isArray(event.errors)
            ? event.errors.map(stringValue).join('\n')
            : 'Claude turn failed';
        if (authenticationFailure === null) signals.push({
          type: 'flow', id: `error-${++this.flowSerial}`, kind: 'error', text: error,
        });
        signals.push({
          type: 'failure', message: error, reported: true,
          ...(emptyNotification ? { emptyNotification: true } : {}),
          ...(authenticationFailure !== null ? { loginRequired: true } : {}),
          ...(event.origin && typeof event.origin === 'object' ? { origin: {
            kind: typeof event.origin.kind === 'string' ? event.origin.kind : null,
            runId: typeof event.origin.runId === 'string' ? event.origin.runId : null,
          } } : {}),
        });
      } else {
        signals.push({
          type: 'done',
          ...(emptyNotification ? { emptyNotification: true } : {}),
          text: event.is_error === true ? undefined : event.result || undefined,
          sessionId: event.session_id || null,
          cost: event.total_cost_usd || 0,
          ...(this.turnTruncated ? { truncated: true } : {}),
          ...(this.turnRefused ? { refused: true } : {}),
          ...(turn.openerUndelivered ? { openerUndelivered: true } : {}),
          ...(event.origin && typeof event.origin === 'object' ? { origin: {
            kind: typeof event.origin.kind === 'string' ? event.origin.kind : null,
            runId: typeof event.origin.runId === 'string' ? event.origin.runId : null,
          } } : {}),
        });
      }
      this.turnContextTokens = null;
      this.retryGroup = null;
      this.retryGroupCount = 0;
      this.thinkingBlocks.clear();
      this.thinkingSerial = 0;
      this.textBlockStreamed = false;
      this.turnTruncated = false;
      this.turnRefused = false;
      this.authenticationFailure = null;
    }
    return signals;
  }

  _flushUsage(signals) {
    const pending = this.pendingUsage;
    this.pendingUsage = null;
    // The flush moment is the call's end — message_stop, the next call's
    // message_start, the result event or teardown, whichever comes first.
    const stepMs = this.callStartedAt === null ? null : Math.max(0, Date.now() - this.callStartedAt);
    this.callStartedAt = null;
    if (!pending) return;
    // One usage row per model call. Claude messages carry token counts but no
    // per-call price — the list-price field stays empty and the summary says so.
    signals.push({
      type: 'usage',
      input: pending.input,
      cacheRead: pending.cacheRead,
      cacheWrite: pending.cacheWrite,
      output: pending.output,
      reasoning: null,
      listPriceUsd: null,
      billing: this.account.billing(),
      provider: 'claude',
      model: pending.model,
      stepMs,
    });
  }

  // The process is ending with a call's counts still buffered: hand them out,
  // once. Null when nothing is pending, so teardown never fabricates a row.
  settleUsage() {
    const signals = [];
    this._flushUsage(signals);
    return signals.length ? signals[0] : null;
  }

  write(proc, text, images = [], onPromptWritten) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    this.abortRequested = false;
    this.turnTruncated = false;
    this.turnRefused = false;
    this.turnContextTokens = null;
    this.retryGroup = null;
    this.retryGroupCount = 0;
    this.thinkingBlocks.clear();
    this.thinkingSerial = 0;
    this.textBlockStreamed = false;
    this.pendingUsage = null;
    this.callStartedAt = null;
    this.localCommand = null;
    this.authenticationFailure = null;
    this.delivery.startTurn(text);
    proc.stdin.write(`${JSON.stringify({
      type: 'user',
      message: { role: 'user', content: ClaudeDelivery.content(text, images) },
    })}\n`, ...(onPromptWritten ? [onPromptWritten] : []));
  }

  interject(proc, text, images = []) {
    this.delivery.interject(proc, text, images);
  }

  clearInterjections() {
    this.delivery.clear();
  }

  interjectionReady() {
    return this.delivery.ready();
  }

  abort(proc) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    proc.stdin.write(`${JSON.stringify({
      type: 'control_request',
      request_id: crypto.randomUUID(),
      request: { subtype: 'interrupt' },
    })}\n`);
    this.delivery.markAbort();
  }

  _washDirs() {
    if (!this._wash) this._wash = washDirectories(this.cfg.workDir, this.cfg.id);
    return this._wash;
  }

  // Session-wash allowance: Write/Edit inside THIS window's own handoff or
  // compaction-block directory, and a bare `mkdir -p` of a path inside them, are
  // answered without a card. The runtime honors the instantAllow flag on the
  // approval signal; the decision lives only here.
  _washAllow(request) {
    if ((this.cfg.permissions || 'ask') !== 'ask') return false;
    const input = request.input && typeof request.input === 'object' ? request.input : {};
    if (request.tool_name === 'Write' || request.tool_name === 'Edit') {
      return insideWashDirs(input.file_path, this._washDirs());
    }
    if (request.tool_name === 'Bash') {
      const arg = mkdirPArg(input.command);
      return arg !== null && insideWashDirs(arg, this._washDirs());
    }
    return false;
  }

  respondApproval(proc, approval, decision) {
    if (!proc || !proc.stdin.writable) throw new Error('process not running');
    const response = decision === 'allow' || decision === 'allow_session'
      ? { behavior: 'allow', updatedInput: approval.protocol.input }
      : { behavior: 'deny', message: decision === 'cancelled' ? 'Request cancelled' : 'User denied this tool call' };
    proc.stdin.write(`${JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: approval.requestId,
        response,
      },
    })}\n`);
  }
}

ClaudeRunner.window = require('./claude-window');
module.exports = ClaudeRunner;
