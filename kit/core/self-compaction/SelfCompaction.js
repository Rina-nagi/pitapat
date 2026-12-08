const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_RESERVE_TOKENS = 16_384;
const COMPACTION_BLOCK_RESERVE_TOKENS = 10_000;
const MAX_ATTEMPTS = 3;
const DETAILS_HEADING = '## 手上的事·详情';
const PI_PREVIOUS = 'pi 自己压的那一份，就在对话最前面';
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

const RESPONSE_REASONS = {
  empty_response: '模型没有返回文字',
  non_text_response: '模型返回了工具调用或其它非文本内容',
  missing_details: `缺少「${DETAILS_HEADING}」这一行`,
  empty_summary: `「${DETAILS_HEADING}」前面是空的`,
  truncated: '模型输出被截断，压缩块不完整',
};

function fileText(fsImpl, file) {
  const stat = fsImpl.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`not a regular file: ${file}`);
  return fsImpl.readFileSync(file, 'utf8');
}

function skillBody(source) {
  if (!source.startsWith('---\n')) throw new Error('compact skill has no frontmatter');
  const end = source.indexOf('\n---\n', 4);
  if (end < 0) throw new Error('compact skill frontmatter is not closed');
  return source.slice(end + 5);
}

function filled(source, values) {
  let result = source;
  for (const [name, value] of Object.entries(values)) {
    const marker = `{{${name}}}`;
    if (!result.includes(marker)) throw new Error(`template is missing ${marker}`);
    result = result.replaceAll(marker, value);
  }
  return result;
}

function timestampName(milliseconds) {
  return new Date(milliseconds).toISOString().replaceAll(':', '-').replaceAll('.', '-');
}

function latestPrevious(branchEntries, openingHandoffFile) {
  const entries = Array.isArray(branchEntries) ? branchEntries : [];
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry || entry.type !== 'compaction') continue;
    const file = entry.details?.mousecrewSelfCompaction?.file;
    return typeof file === 'string' && file ? file : PI_PREVIOUS;
  }
  return typeof openingHandoffFile === 'string' && openingHandoffFile
    ? openingHandoffFile
    : '无';
}

function estimateTextTokens(text) {
  return Math.ceil(Array.from(text).length / 4);
}

function lowestReasoningEffort(model) {
  if (!model?.reasoning || !model.thinkingLevelMap) return null;
  return THINKING_LEVELS.find(level => model.thinkingLevelMap[level] != null) || null;
}

function responseText(response, requireDetails) {
  if (!response) return { ok: false, reason: 'empty_response' };
  if (response.stopReason === 'error') return { ok: false, fatal: 'request_failed' };
  if (response.stopReason === 'aborted') return { ok: false, fatal: 'aborted' };
  if (response.stopReason === 'length') return { ok: false, fatal: 'truncated' };
  if (!Array.isArray(response.content) || response.content.length < 1) {
    return { ok: false, reason: 'empty_response' };
  }
  if (response.content.some(block => (
    !block || block.type !== 'text' || typeof block.text !== 'string'
  ))) {
    return { ok: false, reason: 'non_text_response' };
  }

  const text = response.content.map(block => block.text).join('');
  if (!text.trim()) return { ok: false, reason: 'empty_response' };
  // 不要详情的那份：整份回复就是压完以后带着的那一段，文件里存同一份。
  if (!requireDetails) return { ok: true, text, summary: text.trimEnd() };
  const lines = text.split(/\r?\n/);
  const details = lines.indexOf(DETAILS_HEADING);
  if (details < 0) return { ok: false, reason: 'missing_details' };
  const summary = lines.slice(0, details).join('\n').trimEnd();
  if (!summary.trim()) return { ok: false, reason: 'empty_summary' };
  return { ok: true, text, summary };
}

function nextFile(fsImpl, directory, milliseconds) {
  let candidateTime = milliseconds;
  for (;;) {
    const file = path.join(directory, `${timestampName(candidateTime)}.md`);
    try {
      fsImpl.lstatSync(file);
      candidateTime += 1;
    } catch (error) {
      if (error.code === 'ENOENT') return file;
      throw error;
    }
  }
}

class SelfCompaction {
  static DEFAULT_RESERVE_TOKENS = DEFAULT_RESERVE_TOKENS;

  static RESPONSE_RESERVE_TOKENS = COMPACTION_BLOCK_RESERVE_TOKENS;

  static MAX_ATTEMPTS = MAX_ATTEMPTS;

  static DETAILS_HEADING = DETAILS_HEADING;

  constructor(options) {
    this.directory = options.directory;
    this.skillPath = options.skillPath;
    this.detailsPath = options.detailsPath || null;
    this.requireDetails = options.requireDetails !== false;
    this.reminderPath = options.reminderPath;
    this.locationPath = options.locationPath;
    this.fallbackPath = options.fallbackPath;
    this.threadsPath = options.threadsPath || null;
    this.threadsNotePath = options.threadsNotePath || null;
    this.openingHandoffFile = options.openingHandoffFile || null;
    this.fs = options.fs || fs;
    this.now = options.now || Date.now;
  }

  instruction() {
    const reminder = fileText(this.fs, this.reminderPath).split(/\r?\n/, 1)[0].trimEnd();
    if (!reminder) throw new Error('compact reminder has no first line');
    const skill = skillBody(fileText(this.fs, this.skillPath));
    const details = this.detailsPath ? `\n${fileText(this.fs, this.detailsPath)}` : '';
    return `${reminder}\n\n${skill}${details}`;
  }

  // 开着的线的名单：后台每窗写一份（拉不到、为空、陪伴窗就没有这份文件）。
  // 读不到或没有名单行就当没附——提示和没有名单时一字不差。
  threadRoster() {
    if (!this.threadsPath) return null;
    let parsed;
    try {
      parsed = JSON.parse(fileText(this.fs, this.threadsPath));
    } catch {
      return null;
    }
    const names = Array.isArray(parsed?.names)
      ? parsed.names.filter(name => typeof name === 'string' && name.trim()) : [];
    const prompt = typeof parsed?.prompt === 'string' ? parsed.prompt.trim() : '';
    // names 空不等于没有名单：全是同名线时 names 为空、名单照样附，
    // 归线行一条都对不上、全进待认领（不任选一条）。
    if (!prompt) return null;
    const note = this.threadsNotePath ? fileText(this.fs, this.threadsNotePath).trim() : '';
    return { text: `${note ? `${note}\n\n` : ''}${prompt}`, names };
  }

  // 名单拼进写块指令；名字清单一起带回来——它跟这份块一起走（写线的后台只认
  // 这一次附上的名单，不拿名单文件或全库对）。
  instructionWithRoster() {
    const base = this.instruction();
    const roster = this.threadRoster();
    if (!roster) return { instruction: base, threadNames: null };
    return { instruction: `${base}\n\n${roster.text}`, threadNames: roster.names };
  }

  ensureDirectory() {
    this.fs.mkdirSync(this.directory, { recursive: true });
    const stat = this.fs.lstatSync(this.directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new Error(`compact directory is not a regular directory: ${this.directory}`);
    }
  }

  responseBudget({ tokensBefore, contextWindow, instruction, modelMaxTokens }) {
    if (!Number.isFinite(tokensBefore) || !Number.isFinite(contextWindow)) return null;
    const available = contextWindow - tokensBefore - estimateTextTokens(instruction);
    const minimumBudget = Number.isFinite(modelMaxTokens) && modelMaxTokens > 0
      ? Math.min(COMPACTION_BLOCK_RESERVE_TOKENS, modelMaxTokens)
      : COMPACTION_BLOCK_RESERVE_TOKENS;
    const budget = Math.min(
      SelfCompaction.RESPONSE_RESERVE_TOKENS,
      available,
      Number.isFinite(modelMaxTokens) ? modelMaxTokens : Infinity,
    );
    return budget >= minimumBudget ? budget : null;
  }

  async request({
    requestMessages,
    systemPrompt,
    tools,
    model,
    authType,
    sessionId,
    signal,
    complete,
    maxTokens,
    maxAttempts = MAX_ATTEMPTS,
    instruction = this.instruction(),
  }) {
    const request = {
      systemPrompt,
      tools,
      messages: [
        ...requestMessages.filter(message => message.role !== 'system'),
        { role: 'user', content: instruction, timestamp: this.now() },
      ],
    };
    const reasoningEffort = model.api === 'openai-codex-responses'
      ? 'none' : model.api === 'openai-responses' && authType === 'oauth' ? lowestReasoningEffort(model) : null;
    const options = {
      signal,
      sessionId,
      maxTokens,
      ...(reasoningEffort ? { reasoningEffort } : {}),
    };
    let lastReason = 'empty_response';
    let response;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      if (signal?.aborted) return { reason: 'aborted', detail: 'compaction signal is aborted', retry: false };
      try {
        response = await complete(request, options);
      } catch (error) {
        const aborted = signal?.aborted;
        return {
          reason: aborted ? 'aborted' : 'request_failed',
          detail: error instanceof Error ? error.message : String(error),
          retry: !aborted,
        };
      }
      if (signal?.aborted) return { reason: 'aborted', detail: 'compaction signal is aborted', retry: false };
      const checked = responseText(response, this.requireDetails);
      if (checked.ok) return { candidate: checked, response };
      if (checked.fatal) {
        return {
          reason: checked.fatal,
          detail: RESPONSE_REASONS[checked.fatal] || checked.fatal,
          retry: checked.fatal !== 'aborted',
        };
      }
      lastReason = checked.reason;
    }
    return {
      reason: lastReason,
      detail: RESPONSE_REASONS[lastReason] || 'response was not a valid compaction block',
      retry: true,
    };
  }

  composeCompaction({
    candidate,
    branchEntries,
    sessionFile,
    firstKeptEntryId,
    tokensBefore,
    usage,
    details = {},
  }) {
    const previous = latestPrevious(branchEntries, this.openingHandoffFile);
    const file = nextFile(this.fs, this.directory, this.now());
    const location = filled(fileText(this.fs, this.locationPath), {
      file,
      previous,
      sessionFile,
    }).trimEnd();
    const fallback = filled(fileText(this.fs, this.fallbackPath), { full: file }).trimEnd();
    return {
      file,
      text: candidate.text,
      compaction: {
        summary: `${candidate.summary}\n\n${location}\n${fallback}`,
        firstKeptEntryId,
        tokensBefore,
        usage,
        details: {
          ...details,
          mousecrewSelfCompaction: {
            note: '这一次用的是小机自己写的',
            file,
            ...(details.mousecrewSelfCompaction || {}),
          },
        },
      },
    };
  }

  writeCompaction(rendered) {
    this.fs.writeFileSync(rendered.file, rendered.text, 'utf8');
    return rendered.compaction;
  }

  async onBeforeCompact({
    reason,
    preparation,
    branchEntries,
    contextMessages,
    reducedContextMessages,
    reducedContextTokens,
    systemPrompt,
    tools,
    model,
    authType,
    sessionId,
    signal,
    sessionFile,
    complete,
  }) {
    try {
      if (!preparation || typeof preparation.firstKeptEntryId !== 'string'
          || !Number.isFinite(preparation.tokensBefore)) {
        return { reason: 'extension_unavailable', detail: 'compaction preparation is unavailable' };
      }
      if (!model || typeof model !== 'object') {
        return { reason: 'extension_unavailable', detail: 'current model is unavailable' };
      }
      if (typeof complete !== 'function') {
        return { reason: 'extension_unavailable', detail: 'model completion is unavailable' };
      }
      if (!Array.isArray(contextMessages) || contextMessages.length < 1) {
        return { reason: 'extension_unavailable', detail: 'session context is unavailable' };
      }
      if (typeof systemPrompt !== 'string' || !Array.isArray(tools)) {
        return { reason: 'extension_unavailable', detail: 'current prompt or tools are unavailable' };
      }
      if (typeof sessionId !== 'string' || !sessionId) {
        return { reason: 'extension_unavailable', detail: 'session id is unavailable' };
      }
      if (typeof sessionFile !== 'string' || !path.isAbsolute(sessionFile)) {
        return { reason: 'session_unavailable', detail: 'session file is unavailable' };
      }
      const sessionStat = this.fs.lstatSync(sessionFile);
      if (!sessionStat.isFile() || sessionStat.isSymbolicLink()) {
        return { reason: 'session_unavailable', detail: 'session file is unavailable' };
      }

      // 名单附上以后放不下 ⇒ 少附（不拿名单换掉小机自写）。
      const withRoster = this.instructionWithRoster();
      let { instruction, threadNames } = withRoster;
      this.ensureDirectory();
      let fullMaxTokens = this.responseBudget({
        tokensBefore: preparation.tokensBefore,
        contextWindow: model.contextWindow,
        instruction,
        modelMaxTokens: model.maxTokens,
      });
      if (fullMaxTokens === null && threadNames) {
        instruction = this.instruction();
        threadNames = null;
        fullMaxTokens = this.responseBudget({
          tokensBefore: preparation.tokensBefore,
          contextWindow: model.contextWindow,
          instruction,
          modelMaxTokens: model.maxTokens,
        });
      }
      const needsReducedContext = reason === 'overflow' || fullMaxTokens === null;
      if (signal?.aborted) return { reason: 'aborted', detail: 'compaction signal is aborted' };

      const reducedAvailable = Array.isArray(reducedContextMessages)
        && reducedContextMessages.length > 0 && Number.isFinite(reducedContextTokens);
      const reducedFailure = reason === 'overflow'
        ? 'overflow has no usable reduced context'
        : 'context plus compact instruction leaves no usable response budget';
      const reducedBudget = () => this.responseBudget({
        tokensBefore: reducedContextTokens,
        contextWindow: model.contextWindow,
        instruction,
        modelMaxTokens: model.maxTokens,
      });
      const stripRoster = () => {
        if (!threadNames) return;
        instruction = this.instruction();
        threadNames = null;
      };

      let usedReducedContext = false;
      let fallbackLog;
      let result;
      if (needsReducedContext) {
        if (!reducedAvailable) return { reason: reason === 'overflow' ? 'overflow' : 'request_too_large', detail: reducedFailure };
        let maxTokens = reducedBudget();
        if (maxTokens === null && threadNames) {
          stripRoster();
          maxTokens = reducedBudget();
        }
        if (maxTokens === null) {
          return {
            reason: reason === 'overflow' ? 'overflow' : 'request_too_large',
            detail: 'reduced context plus compact instruction leaves no usable response budget',
          };
        }
        usedReducedContext = true;
        result = await this.request({
          requestMessages: reducedContextMessages,
          systemPrompt,
          tools,
          model,
          authType,
          sessionId,
          signal,
          complete,
          maxTokens,
          instruction,
        });
      } else {
        result = await this.request({
          requestMessages: contextMessages,
          systemPrompt,
          tools,
          model,
          authType,
          sessionId,
          signal,
          complete,
          maxTokens: fullMaxTokens,
          instruction,
        });
        if (!result.candidate && result.retry && reducedAvailable) {
          let maxTokens = reducedBudget();
          if (maxTokens === null && threadNames) {
            stripRoster();
            maxTokens = reducedBudget();
          }
          if (maxTokens !== null) {
            const fullResult = result;
            usedReducedContext = true;
            result = await this.request({
              requestMessages: reducedContextMessages,
              systemPrompt,
              tools,
              model,
              authType,
              sessionId,
              signal,
              complete,
              maxTokens,
              instruction,
            });
            fallbackLog = `完整写块 ${fullResult.reason}；缩小写块 ${result.candidate ? '成功' : result.reason}`;
          }
        }
      }
      if (!result.candidate) {
        return {
          reason: result.reason,
          detail: result.detail,
          ...(fallbackLog ? { fallbackLog: `${fallbackLog}；交回 pi` } : {}),
        };
      }

      const rendered = this.composeCompaction({
        candidate: result.candidate,
        branchEntries,
        sessionFile,
        firstKeptEntryId: preparation.firstKeptEntryId,
        tokensBefore: preparation.tokensBefore,
        usage: result.response.usage,
        details: threadNames ? { mousecrewSelfCompaction: { threadNames } } : {},
      });
      this.writeCompaction(rendered);
      return {
        compaction: rendered.compaction,
        ...(needsReducedContext ? { notice: { phase: 'fallback', reason: 'request_shrunk' } } : {}),
        ...(!needsReducedContext && usedReducedContext
          ? { notice: { phase: 'fallback', reason: 'request_shrunk' } }
          : {}),
        ...(fallbackLog ? { fallbackLog } : {}),
      };
    } catch (error) {
      return {
        reason: 'self_compaction_unavailable',
        detail: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

module.exports = SelfCompaction;
