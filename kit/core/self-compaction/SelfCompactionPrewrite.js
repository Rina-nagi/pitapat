const DEFAULT_LEAD_TOKENS = 30_000;

function modelKey(model) {
  if (!model || typeof model !== 'object') return '';
  return [model.provider, model.id, model.api, model.contextWindow].map(value => String(value ?? '')).join('|');
}

function messageToolCallIds(message) {
  if (!message || message.role !== 'assistant' || !Array.isArray(message.content)) return [];
  return message.content
    .filter(block => block && block.type === 'toolCall')
    .flatMap(block => [block.id, block.callId].filter(value => typeof value === 'string' && value));
}

function toolResultCallId(message) {
  if (!message || message.role !== 'toolResult') return null;
  return [message.toolCallId, message.callId].find(value => typeof value === 'string' && value) || null;
}

class SelfCompactionPrewrite {
  static DEFAULT_LEAD_TOKENS = DEFAULT_LEAD_TOKENS;

  constructor({
    policy,
    shouldCompact,
    estimateTokens,
    defaultSettings,
    leadTokens = DEFAULT_LEAD_TOKENS,
    now = Date.now,
    log = message => console.error(message),
  }) {
    this.policy = policy;
    this.shouldCompact = shouldCompact;
    this.estimateTokens = estimateTokens;
    this.defaultSettings = defaultSettings;
    this.leadTokens = leadTokens;
    this.now = now;
    this.log = log;
    this.record = null;
  }

  start({
    contextTokens,
    contextWindow,
    branchEntries,
    sessionId,
    sessionFile,
    contextMessages,
    systemPrompt,
    tools,
    model,
    authType,
    complete,
  }) {
    const leafMessage = Array.isArray(branchEntries) ? branchEntries.at(-1)?.message : null;
    if (leafMessage?.role === 'assistant'
        && (leafMessage.stopReason === 'error' || leafMessage.stopReason === 'aborted')) {
      return null;
    }
    const existingReason = this.record && this.invalidReason(this.record, {
      branchEntries,
      sessionId,
      sessionFile,
      model,
    });
    if (existingReason) this.invalidate(existingReason);
    if (this.record) return this.record.promise;

    if (!Number.isFinite(contextTokens) || !Number.isFinite(contextWindow)
        || !this.shouldCompact(
          contextTokens + this.leadTokens,
          contextWindow,
          this.defaultSettings,
        )) {
      return null;
    }
    if (!Array.isArray(branchEntries) || branchEntries.length < 1) return null;
    const branchLeafId = branchEntries.at(-1)?.id;
    if (typeof branchLeafId !== 'string' || !branchLeafId) return null;
    if (typeof sessionId !== 'string' || !sessionId || typeof sessionFile !== 'string') return null;
    if (!Array.isArray(contextMessages) || contextMessages.length < 1
        || typeof systemPrompt !== 'string' || !Array.isArray(tools)
        || !model || typeof complete !== 'function') return null;

    const controller = new AbortController();
    const record = {
      branchLeafId,
      contextTokens,
      contextWindow,
      prewriteLine: contextWindow - this.defaultSettings.reserveTokens - this.leadTokens,
      sessionId,
      sessionFile,
      modelKey: modelKey(model),
      startedAt: this.now(),
      controller,
      done: false,
      invalidatedReason: null,
    };
    this.record = record;
    this.log(`小机预写开始：branch=${branchLeafId} session=${sessionId} tokens=${contextTokens}`);
    record.promise = this.run({
      record,
      contextMessages,
      systemPrompt,
      tools,
      model,
      authType,
      complete,
    }).then(result => {
      record.done = true;
      record.result = result;
      if (this.record !== record) return result;
      if (record.invalidatedReason) {
        this.record = null;
        return result;
      }
      if (!result.candidate) {
        this.invalidate(`写块失败:${result.reason || 'unknown'}`);
        this.record = null;
        return result;
      }
      record.candidate = result.candidate;
      this.log(`小机预写写成：branch=${record.branchLeafId}`);
      return result;
    });
    return record.promise;
  }

  async run({ record, contextMessages, systemPrompt, tools, model, authType, complete }) {
    try {
      // 名单附上以后放不下 ⇒ 少附（不拿名单换掉小机自写）。
      let { instruction, threadNames } = this.policy.instructionWithRoster();
      let maxTokens = this.policy.responseBudget({
        tokensBefore: record.contextTokens,
        contextWindow: record.contextWindow,
        instruction,
        modelMaxTokens: model.maxTokens,
      });
      if (maxTokens === null && threadNames) {
        instruction = this.policy.instruction();
        threadNames = null;
        maxTokens = this.policy.responseBudget({
          tokensBefore: record.contextTokens,
          contextWindow: record.contextWindow,
          instruction,
          modelMaxTokens: model.maxTokens,
        });
      }
      if (maxTokens === null) {
        return { reason: 'request_too_large', detail: 'prewrite has no usable response budget' };
      }
      const result = await this.policy.request({
        requestMessages: contextMessages,
        systemPrompt,
        tools,
        model,
        authType,
        sessionId: record.sessionId,
        signal: record.controller.signal,
        complete,
        maxTokens,
        instruction,
      });
      if (result.candidate && threadNames) result.threadNames = threadNames;
      return result;
    } catch (error) {
      return {
        reason: 'self_compaction_unavailable',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }

  invalidReason(record, { branchEntries, sessionId, sessionFile, model }) {
    if (sessionId !== record.sessionId || sessionFile !== record.sessionFile) return '会话已切换';
    if (modelKey(model) !== record.modelKey) return '模型已切换';
    if (!Array.isArray(branchEntries)) return '分支不可用';
    const leafIndex = branchEntries.findIndex(entry => entry.id === record.branchLeafId);
    if (leafIndex < 0) return '分支已改变';
    const changed = branchEntries.slice(leafIndex + 1);
    if (changed.some(entry => entry.type === 'compaction')) return '写成后已发生压缩';
    if (changed.some(entry => {
      if (entry.type !== 'context_edit') return false;
      const targetIndex = branchEntries.findIndex(candidate => candidate.id === entry.targetId);
      return targetIndex < 0 || targetIndex <= leafIndex;
    })) return '写成后上下文已改';
    if (changed.some(entry => entry.type === 'model_change')) return '写成后模型已切换';
    return null;
  }

  invalidate(reason) {
    const record = this.record;
    if (!record || record.invalidatedReason) return;
    record.invalidatedReason = reason;
    record.controller.abort();
    this.log(`小机预写作废：${reason}`);
    if (record.done && this.record === record) this.record = null;
  }

  firstKeptEntry(branchEntries, branchLeafId, piFirstKeptEntryId) {
    const leafIndex = branchEntries.findIndex(entry => entry.id === branchLeafId);
    if (leafIndex < 0) return null;
    const after = branchEntries[leafIndex + 1];
    const candidates = [
      after?.id,
      piFirstKeptEntryId,
    ].filter(value => typeof value === 'string' && value);
    const located = candidates
      .map(id => ({ id, index: branchEntries.findIndex(entry => entry.id === id) }))
      .filter(candidate => candidate.index >= 0)
      .sort((left, right) => left.index - right.index);
    return located[0] || null;
  }

  retainedMessages(projection, firstKeptEntryId) {
    if (!projection || !Array.isArray(projection.entries)) return null;
    const index = projection.entries.findIndex(entry => entry.sourceEntry?.id === firstKeptEntryId);
    if (index < 0) return null;
    return projection.entries.slice(index).flatMap(entry => entry.messages || []);
  }

  startsWithOrphanToolResult(messages) {
    const toolCalls = new Set();
    for (const message of messages) {
      const callId = toolResultCallId(message);
      if (callId && !toolCalls.has(callId)) return true;
      for (const id of messageToolCallIds(message)) toolCalls.add(id);
    }
    return false;
  }

  fitsAfterUse({ record, projection, firstKeptEntryId, summary, tokensBefore }) {
    const retained = this.retainedMessages(projection, firstKeptEntryId);
    if (!retained || retained.length < 1 || this.startsWithOrphanToolResult(retained)) return false;
    const system = Array.isArray(projection.messages)
      ? projection.messages.filter(message => message.role === 'system')
      : [];
    const summaryMessage = {
      role: 'compactionSummary',
      summary,
      tokensBefore,
    };
    const messages = [
      ...system,
      summaryMessage,
      ...retained.filter(message => message.role !== 'system'),
    ];
    try {
      const tokens = messages.reduce((total, message) => total + this.estimateTokens(message), 0);
      return tokens <= record.prewriteLine;
    } catch {
      return false;
    }
  }

  async consume({
    reason,
    preparation,
    branchEntries,
    sessionId,
    sessionFile,
    model,
    projection,
    signal,
  }) {
    const record = this.record;
    if (!record) return null;
    if (signal?.aborted) {
      return { cancel: true, reason: 'aborted' };
    }
    if (reason === 'manual') {
      this.invalidate('手动压缩');
      return { fallback: true, reason: 'manual_compaction' };
    }
    const waitStarted = this.now();
    let abortHandler;
    const cancellation = typeof signal?.addEventListener === 'function'
      ? new Promise(resolve => {
        abortHandler = () => {
          resolve({ cancel: true, reason: 'aborted' });
        };
        signal.addEventListener('abort', abortHandler, { once: true });
      })
      : null;
    const waited = cancellation
      ? await Promise.race([
        record.promise.then(result => ({ result })),
        cancellation,
      ])
      : { result: await record.promise };
    if (abortHandler) signal.removeEventListener('abort', abortHandler);
    this.log(`小机预写等待：${Math.max(0, this.now() - waitStarted)}ms`);
    if (waited.cancel || signal?.aborted) {
      return { cancel: true, reason: 'aborted' };
    }
    const result = waited.result;
    if (this.record !== record || record.invalidatedReason) return { fallback: true };
    if (!preparation || !Array.isArray(branchEntries)) {
      this.invalidate('压缩准备或分支不可用');
      return { fallback: true, reason: 'prewrite_invalidated' };
    }
    if (!result.candidate) {
      this.record = null;
      return { fallback: true, reason: result.reason, detail: result.detail };
    }
    const stateReason = this.invalidReason(record, { branchEntries, sessionId, sessionFile, model });
    if (stateReason) {
      this.invalidate(stateReason);
      return { fallback: true, reason: 'prewrite_invalidated', detail: stateReason };
    }
    const firstKept = this.firstKeptEntry(
      branchEntries,
      record.branchLeafId,
      preparation?.firstKeptEntryId,
    );
    if (!firstKept) {
      this.invalidate('没有可用的保留起点');
      return { fallback: true, reason: 'prewrite_invalidated', detail: 'no retained entry' };
    }
    try {
      const rendered = this.policy.composeCompaction({
        candidate: result.candidate,
        branchEntries,
        sessionFile,
        firstKeptEntryId: firstKept.id,
        tokensBefore: preparation.tokensBefore,
        usage: result.response?.usage,
        details: {
          mousecrewSelfCompaction: {
            prewritten: true,
            prewriteBranchLeafId: record.branchLeafId,
            ...(result.threadNames ? { threadNames: result.threadNames } : {}),
          },
        },
      });
      if (!this.fitsAfterUse({
        record,
        projection,
        firstKeptEntryId: firstKept.id,
        summary: rendered.compaction.summary,
        tokensBefore: preparation.tokensBefore,
      })) {
        this.invalidate('写块放进去后仍超过预写线或保留段不完整');
        return { fallback: true, reason: 'prewrite_does_not_fit' };
      }
      if (signal?.aborted) return { cancel: true, reason: 'aborted' };
      this.policy.ensureDirectory();
      const compaction = this.policy.writeCompaction(rendered);
      this.log(`小机预写用上：branch=${record.branchLeafId} waitMs=${Math.max(0, this.now() - waitStarted)}`);
      this.record = null;
      return { compaction };
    } catch (error) {
      this.invalidate(`使用失败:${error instanceof Error ? error.message : String(error)}`);
      return { fallback: true, reason: 'self_compaction_unavailable' };
    }
  }

  shutdown() {
    if (this.record) this.invalidate('会话结束');
  }
}

module.exports = SelfCompactionPrewrite;
