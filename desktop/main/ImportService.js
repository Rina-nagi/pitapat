const fs = require('node:fs');
const path = require('node:path');
const claudeHome = require('../../kit/import/claudeHome');
const codexHome = require('../../kit/import/codexHome');
const readClaudeWebExport = require('../../kit/import/readClaudeWebExport');
const readClaudeCodeConversation = require('../../kit/import/readClaudeCodeConversation');
const readCodexConversation = require('../../kit/import/readCodexConversation');
const readPiConversation = require('../../kit/import/readPiConversation');
const listClaudeCodeSessions = require('../../kit/import/listClaudeCodeSessions');
const listCodexSessions = require('../../kit/import/listCodexSessions');
const listPiSessions = require('../../kit/import/listPiSessions');
const flattenClaudeWebConversation = require('../../kit/import/flattenClaudeWebConversation');
const planImport = require('../../kit/import/planImport');
const chunkCompressionMessages = require('../../kit/import/chunkCompressionMessages');
const toPiSession = require('../../kit/import/toPiSession');
const toClaudeCodeSession = require('../../kit/import/toClaudeCodeSession');
const compressChunks = require('./compressChunks');

const PAGE_SIZE = 10;
const SOURCES = ['web', 'claude-code', 'codex', 'pi'];
const READERS = {
  'claude-code': readClaudeCodeConversation,
  codex: readCodexConversation,
  pi: readPiConversation,
};
const DEFAULT_KIT = {
  readClaudeWebExport,
  listClaudeCodeSessions,
  listCodexSessions,
  listPiSessions,
  flattenClaudeWebConversation,
  planImport,
  chunkCompressionMessages,
  toPiSession,
  toClaudeCodeSession,
};

function sliceConversation(handle, { start, end }) {
  const bytes = Buffer.alloc(end - start);
  fs.readSync(handle, bytes, 0, bytes.length, start);
  try {
    return JSON.parse(bytes.toString('utf8'));
  } catch {
    return null;
  }
}

function nonEmptyString(value, name) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new TypeError(`${name} must be a non-empty string`);
  }
  return value;
}

function webCursor(value) {
  if (value === null) return 0;
  if (!Number.isInteger(value) || value < 0) {
    throw new TypeError('cursor must be a non-negative integer or null');
  }
  return value;
}

function realFile(filePath) {
  try {
    return fs.realpathSync(filePath);
  } catch {
    throw new TypeError('path must point at an existing session file');
  }
}

function insideDirectory(filePath, directory) {
  let real;
  try {
    real = fs.realpathSync(directory);
  } catch {
    return false;
  }
  return filePath === real || filePath.startsWith(`${real}${path.sep}`);
}

function importWindowId(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    throw new TypeError('args must be an object');
  }
  if (!SOURCES.includes(args.source)) throw new TypeError(`source must be one of ${SOURCES.join(', ')}`);
  if (args.compress !== undefined && args.compress !== true) {
    throw new TypeError('compress must be true when provided');
  }
  return nonEmptyString(args.windowId, 'windowId');
}

class ImportService {
  constructor({
    dialog,
    connection,
    homeDir,
    env,
    fetchImpl = globalThis.fetch,
    kit = DEFAULT_KIT,
    serverRequest = null,
    compressor,
    piCompressor,
    sendEvent,
  }) {
    if (!dialog || typeof dialog.showOpenDialog !== 'function') {
      throw new TypeError('dialog.showOpenDialog is required');
    }
    if (typeof connection !== 'function') throw new TypeError('connection must be a function');
    if (!env || typeof env !== 'object') throw new TypeError('env must be an object');
    if (serverRequest !== null && typeof serverRequest !== 'function') {
      throw new TypeError('serverRequest must be a function or null');
    }
    if (!compressor || typeof compressor.compress !== 'function') {
      throw new TypeError('compressor is required');
    }
    if (!piCompressor || typeof piCompressor.compress !== 'function') {
      throw new TypeError('piCompressor is required');
    }
    if (typeof sendEvent !== 'function') throw new TypeError('sendEvent must be a function');
    this.dialog = dialog;
    this.connection = connection;
    this.homeDir = nonEmptyString(homeDir, 'homeDir');
    this.env = env;
    this.fetch = fetchImpl;
    this.kit = kit;
    this.serverRequest = serverRequest;
    this.compressor = compressor;
    this.piCompressor = piCompressor;
    this.sendEvent = sendEvent;
    this.activeCompression = null;
    this.exportSummary = null;
  }

  async _request(method, route, body) {
    if (this.serverRequest) return this.serverRequest(method, route, body);
    const { baseUrl, token } = this.connection();
    const response = await this.fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error(`后台服务返回了无效的 JSON（HTTP ${response.status}）。`);
    }
    if (!response.ok) {
      const error = new Error(data.error || `后台服务请求失败（HTTP ${response.status}）。`);
      error.status = response.status;
      error.code = data.code;
      throw error;
    }
    return data;
  }

  async _window(windowId) {
    const id = nonEmptyString(windowId, 'windowId');
    return this._request('GET', `/api/agents/${encodeURIComponent(id)}/seat`);
  }

  _webConversation(filePath, uuid) {
    nonEmptyString(filePath, 'filePath');
    nonEmptyString(uuid, 'uuid');
    const conversation = this._withExport(filePath, (handle) => {
      const range = this._exportSummary(filePath, handle).ranges.get(uuid);
      if (!range) throw new Error(`在所选导出文件中找不到会话 ${uuid}。`);
      const sliced = sliceConversation(handle, range);
      if (sliced?.uuid === uuid) return sliced;
      throw new Error('所选导出文件刚刚变过，请重新选一次这条会话。');
    });
    return {
      title: typeof conversation.name === 'string' ? conversation.name : null,
      messages: this.kit.flattenClaudeWebConversation(conversation),
    };
  }

  _unsupported(message) {
    return { code: 'unsupported', error: message };
  }

  async _adopt(windowId, body) {
    const result = await this._request(
      'POST',
      `/api/agents/${encodeURIComponent(windowId)}/session/adopt`,
      body,
    );
    if (!result || result.ok !== true) throw new Error('后台服务未确认已接上这段会话。');
  }

  async _writeAndAdopt(windowId, title, runner, write) {
    const result = write();
    try {
      await this._adopt(windowId, {
        sessionId: result.sessionId,
        title,
        runner,
      });
    } catch (error) {
      // Transport and server failures can happen after adoption; only a client rejection
      // confirms that the new file is not already referenced by the target window.
      if (!Number.isInteger(error.status) || error.status < 400 || error.status >= 500) {
        throw error;
      }
      try {
        fs.unlinkSync(result.path);
      } catch (cleanupError) {
        throw new Error(`导入失败，且无法删除本次新建的会话文件：${cleanupError.message}`);
      }
      throw error;
    }
    return { ok: true, sessionId: result.sessionId };
  }

  async pickImportFile() {
    const result = await this.dialog.showOpenDialog({
      title: '导入对话',
      properties: ['openFile'],
      filters: [{ name: 'JSON files', extensions: ['json'] }],
    });
    return result.canceled ? null : (result.filePaths[0] || null);
  }

  _withExport(filePath, use) {
    const handle = fs.openSync(filePath, 'r');
    try {
      return use(handle);
    } finally {
      fs.closeSync(handle);
    }
  }

  _exportSummary(filePath, handle) {
    const stat = fs.fstatSync(handle);
    const key = [filePath, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join('\u0000');
    if (this.exportSummary?.key === key) return this.exportSummary;
    const summary = this.kit.readClaudeWebExport(handle);
    this.exportSummary = { key, total: summary.total, items: summary.items, ranges: summary.ranges };
    return this.exportSummary;
  }

  listWebConversations(filePath, cursor = null) {
    nonEmptyString(filePath, 'filePath');
    const { total, items } = this._withExport(filePath, (handle) => this._exportSummary(filePath, handle));
    const start = webCursor(cursor);
    return {
      total,
      items: items.slice(start, start + PAGE_SIZE),
      nextCursor: start + PAGE_SIZE < total ? start + PAGE_SIZE : null,
    };
  }

  async listCliSessions(source, windowId, cursor = null) {
    nonEmptyString(windowId, 'windowId');
    await this._window(windowId);
    if (source === 'claude-code') {
      return this.kit.listClaudeCodeSessions(this._claudeHomes(await this._seats()), { cursor, limit: PAGE_SIZE });
    }
    if (source === 'codex') {
      return this.kit.listCodexSessions(
        codexHome({ env: this.env, homeDir: this.homeDir }),
        { cursor, limit: PAGE_SIZE },
      );
    }
    if (source === 'pi') {
      return this.kit.listPiSessions(this._piSessionDirs(await this._seats()), { cursor, limit: PAGE_SIZE });
    }
    throw new TypeError('source must be "claude-code", "codex", or "pi"');
  }

  async _seats() {
    const seats = [];
    let cursor = null;
    do {
      const page = await this._request('GET', `/api/agents/seats?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
      seats.push(...page.seats);
      cursor = page.nextCursor;
    } while (cursor);
    return seats;
  }

  _claudeHomes(seats) {
    const configured = seats
      .filter((seat) => seat.runner === 'claude' && typeof seat.claudeHome === 'string' && seat.claudeHome)
      .map((seat) => seat.claudeHome);
    return [...configured, claudeHome({ env: this.env, homeDir: this.homeDir })];
  }

  _piSessionDirs(seats) {
    const directories = seats
      .filter((seat) => seat.runner === 'pi' && typeof seat.pi?.sessionDir === 'string' && seat.pi.sessionDir)
      .map((seat) => path.dirname(seat.pi.sessionDir));
    const terminal = this.env.PI_CODING_AGENT_SESSION_DIR
      || path.join(
        this.env.PI_CODING_AGENT_DIR || path.join(this.homeDir, '.pi', 'agent'),
        'sessions',
      );
    return [...directories, terminal];
  }

  async _sourceDirectories(source) {
    if (source === 'codex') return [path.join(codexHome({ env: this.env, homeDir: this.homeDir }), 'sessions')];
    const seats = await this._seats();
    if (source === 'claude-code') return this._claudeHomes(seats).map((home) => path.join(home, 'projects'));
    return this._piSessionDirs(seats);
  }

  async _sourceFile(args) {
    const file = nonEmptyString(args.path, 'path');
    const directories = await this._sourceDirectories(args.source);
    const resolved = realFile(file);
    if (path.extname(resolved) !== '.jsonl'
      || !directories.some((directory) => insideDirectory(resolved, directory))) {
      throw new TypeError('path must be a .jsonl session file under this source\'s session directories');
    }
    return resolved;
  }

  async _readSource(args) {
    if (args.source === 'web') {
      const { title, messages } = this._webConversation(args.filePath, args.uuid);
      return { title, messages, skipped: {} };
    }
    if (args.title !== undefined && args.title !== null && typeof args.title !== 'string') {
      throw new TypeError('title must be a string or null');
    }
    const file = await this._sourceFile(args);
    const { messages, skipped } = await READERS[args.source](file);
    return { title: args.title ?? null, messages, skipped };
  }

  _planMessages(window, messages) {
    const plan = this.kit.planImport(messages, { contextWindow: window.contextWindow });
    const chunks = plan.fits ? [] : this.kit.chunkCompressionMessages(messages, {
      keepFromIndex: plan.keepFromIndex,
      contextWindow: window.contextWindow,
    });
    return { plan, chunks };
  }

  _refusedWindow(window) {
    if (window.runner !== 'claude' && window.runner !== 'pi') {
      return this._unsupported(`暂不支持向 ${window.runner} 窗口导入会话。`);
    }
    if (!Number.isInteger(window.contextWindow) || window.contextWindow < 1) {
      return this._unsupported('读不到这个型号的窗口大小，没法判断装不装得下。');
    }
    return null;
  }

  _needsCompression(plan, chunks, skipped) {
    return {
      needsCompression: true,
      compressCount: plan.compressCount,
      keepCount: plan.keepCount,
      compressCalls: chunks.length,
      skipped,
    };
  }

  async planImport(args) {
    const windowId = importWindowId(args);
    const window = await this._window(windowId);
    const refused = this._refusedWindow(window);
    if (refused) return refused;
    const { messages, skipped } = await this._readSource(args);
    const { plan, chunks } = this._planMessages(window, messages);
    return { ...plan, compressCalls: chunks.length, skipped };
  }

  cancelCompression() {
    if (!this.activeCompression) return false;
    this.activeCompression.controller.abort();
    return true;
  }

  async importConversation(args) {
    const windowId = importWindowId(args);
    const window = await this._window(windowId);
    const refused = this._refusedWindow(window);
    if (refused) return refused;
    const conversation = await this._readSource(args);
    return window.runner === 'pi'
      ? this._importToPi(windowId, window, conversation, args.compress === true)
      : this._importToClaude(windowId, window, conversation, args.compress === true);
  }

  async _importToPi(windowId, window, { title, messages, skipped }, compress) {
    const { plan, chunks } = this._planMessages(window, messages);
    if (plan.fits) {
      const result = await this._writeAndAdopt(windowId, title, 'pi', () => this.kit.toPiSession(messages, {
        sessionDir: nonEmptyString(window.pi?.sessionDir, 'window pi.sessionDir'),
        cwd: nonEmptyString(window.workDir, 'window workDir'),
        provider: nonEmptyString(window.pi?.provider, 'window pi.provider'),
        model: nonEmptyString(window.pi?.model, 'window pi.model'),
      }));
      return { ...result, skipped };
    }
    if (!compress) return this._needsCompression(plan, chunks, skipped);
    return this._compressToPi(windowId, window, { title, messages, skipped }, { plan, chunks });
  }

  async _compressToPi(windowId, window, { title, messages, skipped }, { plan, chunks }) {
    const result = await this._runCompression(
      chunks,
      (signal) => this.piCompressor.compress({
        chunks,
        signal,
        post: this._piSummaryPost(windowId),
        onProgress: (progress) => this.sendEvent({ type: 'compression_progress', ...progress }),
      }),
      (summary) => this._writeAndAdopt(windowId, title, 'pi', () => this.kit.toPiSession(messages, {
        sessionDir: nonEmptyString(window.pi?.sessionDir, 'window pi.sessionDir'),
        cwd: nonEmptyString(window.workDir, 'window workDir'),
        provider: nonEmptyString(window.pi?.provider, 'window pi.provider'),
        model: nonEmptyString(window.pi?.model, 'window pi.model'),
        summary,
        keepFromIndex: plan.keepFromIndex,
      })),
    );
    return { ...result, skipped };
  }

  _piSummaryPost(windowId) {
    const { baseUrl, token } = this.connection();
    return (prompt, { signal } = {}) => this.fetch(
      `${baseUrl}/api/agents/${encodeURIComponent(windowId)}/import/summarize`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt }),
        signal,
      },
    );
  }

  async _importToClaude(windowId, window, conversation, compress) {
    const { messages } = conversation;
    const planned = this._planMessages(window, messages);
    if (planned.plan.fits) {
      const result = await this._writeAndAdopt(windowId, conversation.title, 'claude', () => (
        this.kit.toClaudeCodeSession(messages, {
          cwd: nonEmptyString(window.workDir, 'window workDir'),
          claudeHome: nonEmptyString(window.claudeHome, 'window claudeHome'),
        })
      ));
      return { ...result, skipped: conversation.skipped };
    }
    if (!compress) return this._needsCompression(planned.plan, planned.chunks, conversation.skipped);
    return this._compressToClaude(windowId, window, conversation, planned);
  }

  async _compressToClaude(windowId, window, conversation, { plan, chunks }) {
    const { title, messages, skipped } = conversation;
    const result = await this._runCompression(
      chunks,
      (signal) => this.compressor.compress({
        chunks,
        claudeHome: nonEmptyString(window.claudeHome, 'window claudeHome'),
        claudeHomeExplicit: window.claudeHomeExplicit,
        signal,
        onProgress: (progress) => this.sendEvent({
          type: 'compression_progress',
          ...progress,
        }),
      }),
      (summary) => this._writeAndAdopt(windowId, title, 'claude', () => (
        this.kit.toClaudeCodeSession(messages, {
          cwd: nonEmptyString(window.workDir, 'window workDir'),
          claudeHome: nonEmptyString(window.claudeHome, 'window claudeHome'),
          summary,
          keepFromIndex: plan.keepFromIndex,
        })
      )),
    );
    return { ...result, skipped };
  }

  async _runCompression(chunks, compress, adoptWithSummary) {
    if (chunks.length === 0) {
      throw new Error('无法压缩这段会话：没有可移除的前部内容。');
    }
    if (this.activeCompression) throw new Error('已有会话正在压缩，请等完成后再导入。');
    const controller = new AbortController();
    this.activeCompression = { controller };
    try {
      const summary = await compress(controller.signal);
      if (controller.signal.aborted) throw compressChunks.cancelled();
      // Keep single-flight ownership until adoption reaches a terminal result.
      return await adoptWithSummary(summary);
    } finally {
      if (this.activeCompression?.controller === controller) this.activeCompression = null;
    }
  }
}

module.exports = ImportService;
