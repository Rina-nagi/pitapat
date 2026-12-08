import { convertToLlm, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import CodexRemoteCompaction from '../core/codex-compaction/CodexRemoteCompaction.js';

function rawReason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(/\r/g, '\\r').replace(/\n/g, '\\n');
}

export default function remoteCompaction(pi: ExtensionAPI) {
  const policy = new CodexRemoteCompaction();

  function isCodex(ctx: any): boolean {
    return !!(ctx.model && ctx.model.provider === 'openai-codex');
  }

  function attachPackage(payload: any, ctx: any) {
    const record = policy.latestPackage(ctx.sessionManager.getBranch());
    if (!record) return { payload, missingSummary: false, replaced: false };
    const result = policy.withPackage(payload, record);
    if (result.missingSummary) console.error('压缩包这次没带上');
    return { ...result, replaced: result.payload !== payload };
  }

  pi.on('session_before_compact', async (event, ctx) => {
    if (!isCodex(ctx)) return undefined;
    let sentPayload: any;
    let responseText: string | undefined;
    let responseFailure: string | undefined;
    try {
      const sessionContext = ctx.sessionManager.buildSessionContext();
      const previousPackage = policy.latestPackage(ctx.sessionManager.getBranch());
      const retainedSource = [
        ...(previousPackage ? previousPackage.retainedInput : []),
        ...sessionContext.messages,
      ];
      const stream = ctx.modelRegistry.streamSimple(
        ctx.model,
        { messages: convertToLlm(sessionContext.messages) },
        {
          reasoning: ctx.thinkingLevel,
          transport: 'sse',
          maxRetries: 0,
          timeoutMs: 300_000,
          sessionId: ctx.sessionManager.getSessionId(),
          signal: event.signal,
          onPayload(payload: any) {
            const attached = attachPackage(payload, ctx).payload;
            if (!attached || !Array.isArray(attached.input)) {
              throw new Error('Codex provider payload has no input array');
            }
            sentPayload = attached;
            return {
              ...attached,
              input: [...attached.input, { type: 'compaction_trigger' }],
            };
          },
          async fetch(url: string | URL, init: RequestInit) {
            const response = await globalThis.fetch(url, init);
            responseText = await response.clone().text();
            if (!response.ok) responseFailure = `HTTP ${response.status}: ${responseText}`;
            return response;
          },
        },
      );
      try {
        for await (const _event of stream) { /* the raw package is captured at fetch */ }
      } catch (error) {
        throw new Error(responseFailure || rawReason(error));
      }
      const result = await stream.result();
      if (responseFailure) throw new Error(responseFailure);
      if (!result || result.stopReason === 'error' || result.stopReason === 'aborted') {
        throw new Error((result && result.errorMessage) || (result && result.stopReason) || 'unknown error');
      }
      if (!sentPayload) throw new Error('Codex provider did not produce a request payload');
      const item = policy.packageFromResponse(responseText);
      const retainedInput = policy.retainedInput(retainedSource);
      return {
        compaction: {
          summary: policy.readableSummary(retainedInput),
          firstKeptEntryId: null,
          tokensBefore: event.preparation.tokensBefore,
          usage: result.usage,
          details: policy.compactionDetails(item, retainedInput),
        },
      };
    } catch (error) {
      const reason = rawReason(error);
      if (event.reason === 'overflow') {
        console.error(`Codex 服务端压缩失败：${reason}；已回退到 pi 自己的压缩，此前压缩包中的内容只带回了用户原话。`);
        return undefined;
      }
      console.error(`Codex 服务端压缩失败：${reason}`);
      return { cancel: true };
    }
  });

  pi.on('before_provider_request', (event, ctx) => {
    if (!isCodex(ctx)) return undefined;
    const attached = attachPackage(event.payload, ctx);
    return attached.replaced ? attached.payload : undefined;
  });
}
