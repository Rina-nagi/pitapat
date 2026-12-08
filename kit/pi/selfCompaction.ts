import {
  DEFAULT_COMPACTION_SETTINGS,
  convertToLlm,
  estimateTokens,
  serializeConversation,
  shouldCompact,
} from '@earendil-works/pi-coding-agent';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import SelfCompaction from '../core/self-compaction/SelfCompaction.js';
import SelfCompactionPrewrite from '../core/self-compaction/SelfCompactionPrewrite.js';

type Options = {
  directory: string;
  skillPath: string;
  detailsPath?: string | null;
  requireDetails?: boolean;
  reminderPath: string;
  locationPath: string;
  fallbackPath: string;
  threadsPath?: string | null;
  threadsNotePath?: string | null;
  openingHandoffFile?: string | null;
};

const SIGNAL_PREFIX = 'mousecrew-self-compaction:';

type NotifyContext = { ui: { notify(message: string, level: 'info'): void } };

function activeToolDefinitions(pi: ExtensionAPI) {
  const all = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
  return pi.getActiveTools().map(name => {
    const tool = all.get(name);
    if (!tool) throw new Error(`active Pi tool is unavailable: ${name}`);
    return { name: tool.name, description: tool.description, parameters: tool.parameters };
  });
}

function reducedContext(preparation: any, contextMessages: any[], systemPrompt: string, tools: any[], now: number) {
  const history = [
    ...(Array.isArray(preparation?.messagesToSummarize) ? preparation.messagesToSummarize : []),
    ...(Array.isArray(preparation?.turnPrefixMessages) ? preparation.turnPrefixMessages : []),
  ];
  if (history.length === 0) return null;
  const historySet = new Set(history);
  const retained = contextMessages.filter(message => !historySet.has(message));
  if (retained.length === contextMessages.length) return null;
  const serialized = serializeConversation(convertToLlm(history));
  if (!serialized.trim()) return null;
  const oldConversation = {
    role: 'user',
    content: `<conversation>\n${serialized}\n</conversation>`,
    timestamp: now,
  };
  const messages = [];
  let insertedConversation = false;
  for (const message of contextMessages) {
    if (historySet.has(message)) {
      if (!insertedConversation) {
        messages.push(oldConversation);
        insertedConversation = true;
      }
      continue;
    }
    messages.push(...convertToLlm([message]));
  }
  if (!insertedConversation) return null;
  const tokens = Math.ceil(Array.from(JSON.stringify({ systemPrompt, tools, messages })).length / 4);
  return { messages, tokens };
}

function openAIAuthType(ctx: any) {
  return ctx.model?.provider === 'openai' && ctx.modelRegistry.isUsingOAuth(ctx.model) ? 'oauth' : null;
}

function notify(ctx: NotifyContext, phase: string, reason?: string) {
  try {
    ctx.ui.notify(`${SIGNAL_PREFIX}${JSON.stringify({ phase, ...(reason ? { reason } : {}) })}`, 'info');
  } catch (error) {
    console.error(`小机自写压缩块状态未显示：${error instanceof Error ? error.message : String(error)}`);
  }
}

export default function selfCompaction(pi: ExtensionAPI) {
  pi.registerFlag('mousecrew-self-compaction', {
    description: 'JSON paths for agent-written Pi compaction',
    type: 'string',
  });

  let policy: SelfCompaction | null = null;
  let prewrite: SelfCompactionPrewrite | null = null;

  pi.on('session_start', () => {
    const raw = pi.getFlag('mousecrew-self-compaction');
    if (typeof raw !== 'string') throw new Error('--mousecrew-self-compaction is required');
    const options = JSON.parse(raw) as Options;
    for (const name of ['directory', 'skillPath', 'reminderPath', 'locationPath', 'fallbackPath'] as const) {
      if (typeof options[name] !== 'string') throw new Error(`--mousecrew-self-compaction requires ${name}`);
    }
    if (options.openingHandoffFile !== undefined && options.openingHandoffFile !== null
        && typeof options.openingHandoffFile !== 'string') {
      throw new Error('--mousecrew-self-compaction requires openingHandoffFile to be a string or null');
    }
    if (options.detailsPath !== undefined && options.detailsPath !== null
        && typeof options.detailsPath !== 'string') {
      throw new Error('--mousecrew-self-compaction requires detailsPath to be a string or null');
    }
    if (options.requireDetails !== undefined && typeof options.requireDetails !== 'boolean') {
      throw new Error('--mousecrew-self-compaction requires requireDetails to be a boolean');
    }
    for (const name of ['threadsPath', 'threadsNotePath'] as const) {
      if (options[name] !== undefined && options[name] !== null && typeof options[name] !== 'string') {
        throw new Error(`--mousecrew-self-compaction requires ${name} to be a string or null`);
      }
    }
    policy = new SelfCompaction(options);
    prewrite = new SelfCompactionPrewrite({
      policy,
      shouldCompact,
      estimateTokens,
      defaultSettings: DEFAULT_COMPACTION_SETTINGS,
    });
  });

  pi.on('turn_end', (_event, ctx) => {
    try {
      if (!policy || !prewrite || typeof ctx.getContextUsage !== 'function') return;
      const usage = ctx.getContextUsage();
      if (!usage || !Number.isFinite(usage.tokens) || !Number.isFinite(usage.contextWindow)) return;
      const sessionManager = ctx.sessionManager;
      if (!sessionManager || typeof sessionManager.getBranch !== 'function') return;
      const sessionMessages = sessionManager.buildSessionContext().messages;
      const contextMessages = convertToLlm(sessionMessages);
      const tools = activeToolDefinitions(pi);
      prewrite.start({
        contextTokens: usage.tokens,
        contextWindow: usage.contextWindow,
        branchEntries: sessionManager.getBranch(),
        sessionId: sessionManager.getSessionId(),
        sessionFile: sessionManager.getSessionFile(),
        contextMessages,
        systemPrompt: ctx.getSystemPrompt(),
        tools,
        model: ctx.model,
        authType: openAIAuthType(ctx),
        complete: ctx.model
          ? (request, options) => ctx.modelRegistry.complete(ctx.model, request, options)
          : null,
      });
    } catch (error) {
      console.error(`小机预写未启动：${error instanceof Error ? error.message : String(error)}`);
    }
  });

  pi.on('session_before_compact', async (event, ctx) => {
    try {
      const systemPrompt = ctx.getSystemPrompt();
      const tools = activeToolDefinitions(pi);
      const sessionMessages = ctx.sessionManager.buildSessionContext().messages;
      const contextMessages = convertToLlm(sessionMessages);
      const reduced = reducedContext(event.preparation, sessionMessages, systemPrompt, tools, Date.now());
      const authType = openAIAuthType(ctx);
      if (prewrite) {
        const prewritten = await prewrite.consume({
          reason: event.reason,
          preparation: event.preparation,
          branchEntries: event.branchEntries,
          sessionId: ctx.sessionManager.getSessionId(),
          sessionFile: ctx.sessionManager.getSessionFile(),
          model: ctx.model,
          projection: typeof ctx.sessionManager.buildSessionProjection === 'function'
            ? ctx.sessionManager.buildSessionProjection()
            : null,
          signal: event.signal,
        });
        if (prewritten?.cancel || event.signal?.aborted) return { cancel: true };
        if (prewritten?.compaction) return { compaction: prewritten.compaction };
      }
      const result = policy && await policy.onBeforeCompact({
        reason: event.reason,
        preparation: event.preparation,
        branchEntries: event.branchEntries,
        contextMessages,
        reducedContextMessages: reduced?.messages,
        reducedContextTokens: reduced?.tokens,
        systemPrompt,
        tools,
        model: ctx.model,
        authType,
        sessionId: ctx.sessionManager.getSessionId(),
        signal: event.signal,
        sessionFile: ctx.sessionManager.getSessionFile(),
        complete: ctx.model
          ? (request, options) => ctx.modelRegistry.complete(ctx.model, request, options)
          : null,
      });
      if (result?.notice) notify(ctx, result.notice.phase, result.notice.reason);
      if (result?.fallbackLog) {
        console.error(`小机自写压缩块重试：${result.fallbackLog}`);
      }
      if (result && result.compaction) return { compaction: result.compaction };
      const reason = result ? result.reason : 'extension_unavailable';
      notify(ctx, 'fallback', reason);
      if (!result?.fallbackLog) {
        console.error(`小机自写压缩块未使用：${result ? result.detail || result.reason : 'extension state is unavailable'}；交回 pi 自己压缩。`);
      }
      return undefined;
    } catch (error) {
      notify(ctx, 'fallback', 'extension_unavailable');
      console.error(`小机自写压缩块未使用：${error instanceof Error ? error.message : String(error)}；交回 pi 自己压缩。`);
      return undefined;
    }
  });

  pi.on('session_shutdown', () => {
    prewrite?.shutdown();
    prewrite = null;
    policy = null;
  });
}
