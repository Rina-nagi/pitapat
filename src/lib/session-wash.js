'use strict';

const fs = require('node:fs');
const path = require('node:path');
const toClaudeCodeSession = require('../../kit/import/toClaudeCodeSession');
const toPiSession = require('../../kit/import/toPiSession');
const readSessionTail = require('../../kit/import/readSessionTail');
const washDirectories = require('../../kit/core/wash-dirs/washDirectories');
const { capabilitiesFor, washProfileFor } = require('./runners');
const { runnerKey } = require('./runner-capabilities');
const readChatTail = require('./chat-tail');
const {
  DEFAULT_TIMEOUT_MS, failure, hasResumableContent, currentSessionFile, requiredSessionFile,
  readHandoff, readLatestHandoff, createHandoffRequest,
} = require('./session-handoff');
const { writeHandoffProducts, handoffProductSummary } = require('./handoff-product-write');
const finishHandoffEntries = require('./handoff-memory-entries');
const forgeWashedSession = require('./wash-forge');
const { autoWashEnding } = require('./wash-auto-ending');
const BUSY_SWITCH_RETRY_MS = 500;

function compactFiles(fsImpl, workDir, id) {
  const directory = washDirectories(workDir, id).compact;
  try {
    const files = fsImpl.readdirSync(directory, { withFileTypes: true })
      .filter(entry => entry.isFile())
      .map(entry => {
        const file = path.join(directory, entry.name);
        return { file, name: entry.name, mtimeMs: fsImpl.statSync(file).mtimeMs };
      })
      .sort((left, right) => right.mtimeMs - left.mtimeMs || right.name.localeCompare(left.name));
    return { directory, files };
  } catch (error) {
    if (error.code === 'ENOENT') return { directory, files: [] };
    throw error;
  }
}

// A brain with no session file to read back (acp) still gets the last stretch of its own chat in
// the opening handoff. With a prewritten handoff only the stretch after the copy was taken is
// carried; when that alone is over the budget the prewrite is too stale and is dropped, and when the
// chat cannot be read at all what was said after the copy is unknown, so it is dropped as well.
function readAcpChatTail(manager, id, runtime, prewritten) {
  const read = afterMs => readChatTail({ store: manager.deps && manager.deps.store, agent: id,
    localSessionId: runtime.localSessionId, afterMs });
  try {
    let chatTail = read(prewritten?.chatTailAfterMs);
    if (prewritten && chatTail.overflow) {
      manager.discardHandoffPrewrite(id, `预写之后的原话超过普通换窗带的 ${readChatTail.DEFAULT_KEEP_RECENT_TOKENS} tokens`);
      prewritten = null;
      chatTail = read();
    }
    if (!chatTail.text && !prewritten) manager._say?.('warn', 'wash chat tail unavailable: no_messages', { agent: id });
    return { chatTail, prewritten };
  } catch (error) {
    const code = error.code || 'read_failed';
    manager._say?.('warn', `wash chat tail unavailable: ${code}`, { agent: id });
    if (prewritten) manager.discardHandoffPrewrite(id, `原话起点不可用：${code}`);
    return { chatTail: { entries: [], estimatedTokens: 0 }, prewritten: null };
  }
}

function retireCompactFiles(fsImpl, workDir, id, timestamp) {
  const { directory, files } = compactFiles(fsImpl, workDir, id);
  if (!files.length) return;
  const retired = path.join(directory, 'retired', timestamp);
  fsImpl.mkdirSync(retired, { recursive: true });
  for (const file of files) fsImpl.renameSync(file.file, path.join(retired, file.name));
}

async function washSession(manager, id, options = {}) {
  const config = manager.get(id);
  const runtime = manager.runtime(id);
  if (!config || config.transport !== 'local' || !runtime) {
    throw new Error(`wash target is not a local window: ${id}`);
  }
  if (typeof options.onProgress !== 'function') {
    throw new TypeError('onProgress must be a function');
  }
  const sessionChangeToken = runtime.beginSessionChange();
  if (!sessionChangeToken) return { status: 'busy' };
  const progress = event => options.onProgress({ ...event, ...(options.auto ? { auto: true } : {}) });
  const capabilities = capabilitiesFor(config.runner, config.acp?.provider);
  if (!hasResumableContent(config, runtime) && !runtime.startupBlocked()) {
    try {
      return { status: 'plain', ...runtime.newSession(sessionChangeToken) };
    } finally {
      runtime.endSessionChange(sessionChangeToken);
    }
  }

  const fsImpl = options.fs || fs;
  const now = options.now || Date.now;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const appRoot = options.appRoot || path.resolve(__dirname, '..', '..');
  const writeClaude = options.toClaudeCodeSession || toClaudeCodeSession;
  const writePi = options.toPiSession || toPiSession;
  const previousLocalSessionId = runtime.localSessionId;
  let completedWash;
  let entriesPath;
  let prewritten = null;
  let washFailure = runtime.washFailure?.() || null;
  try {
    if (options.auto && !options.rotate) {
      const claim = runtime.claimAutoWash(sessionChangeToken);
      if (!claim.ok) {
        if (claim.reason === 'state_save_failed') {
          progress({ type: 'wash', phase: 'skipped', reason: claim.reason });
        }
        return { status: 'skipped', washed: false, reason: claim.reason };
      }
    }
    progress({ type: 'wash', phase: 'start' });
    if (runtime.startupBlocked()) throw failure('failed');
    if (capabilities.handoffPrewrite && typeof manager.takeHandoffPrewrite === 'function') {
      prewritten = await manager.takeHandoffPrewrite(id, runtime);
    }
    washFailure = runtime.washFailure?.() || washFailure;
    const deadline = Date.now() + timeoutMs;
    const sessionFile = currentSessionFile(fsImpl, config, runtime);
    let sessionTail = { entries: [], estimatedTokens: 0 };
    if (sessionFile) {
      try {
        const readerOptions = washProfileFor(config).readTailOptions(fsImpl);
        if (prewritten) readerOptions.afterEntryId = prewritten.afterEntryId;
        sessionTail = readSessionTail(sessionFile, config.runner, readerOptions);
      } catch (error) {
        if (prewritten && typeof manager.discardHandoffPrewrite === 'function') {
          manager.discardHandoffPrewrite(id, `原话起点不可用：${error.message}`);
          prewritten = null;
          try {
            sessionTail = readSessionTail(sessionFile, config.runner,
              washProfileFor(config).readTailOptions(fsImpl));
          } catch (fallbackError) {
            if (typeof manager._say === 'function') {
              manager._say('warn', `wash session tail unavailable (${config.runner}): ${fallbackError.message}; no prior transcript retained`, { agent: id });
            }
          }
        } else if (typeof manager._say === 'function') {
          manager._say('warn', `wash session tail unavailable (${config.runner}): ${error.message}; no prior transcript retained`, { agent: id });
        }
      }
      if (prewritten?.afterEntryId && sessionTail.estimatedTokens > readSessionTail.KEEP_RECENT_TOKENS
          && typeof manager.discardHandoffPrewrite === 'function') {
        manager.discardHandoffPrewrite(id, `预写之后的原话约 ${sessionTail.estimatedTokens} tokens，超过普通换窗带的 ${readSessionTail.KEEP_RECENT_TOKENS}`);
        prewritten = null;
        try {
          sessionTail = readSessionTail(sessionFile, config.runner, washProfileFor(config).readTailOptions(fsImpl));
        } catch (error) {
          sessionTail = { entries: [], estimatedTokens: 0 };
          manager._say?.('warn', `wash session tail unavailable (${config.runner}): ${error.message}; no prior transcript retained`, { agent: id });
        }
      }
    } else if (capabilities.sessionFile) {
      if (prewritten && typeof manager.discardHandoffPrewrite === 'function') {
        manager.discardHandoffPrewrite(id, '原话起点不可用：当前会话文件不可用');
        prewritten = null;
      }
      if (typeof manager._say === 'function') {
        manager._say('warn', `wash session tail unavailable (${config.runner}): current session file unavailable; no prior transcript retained`, { agent: id });
      }
    }
    let chatTail = { entries: [], estimatedTokens: 0 };
    if (!capabilities.sessionFile && runnerKey(config.runner) === 'acp') {
      ({ chatTail, prewritten } = readAcpChatTail(manager, id, runtime, prewritten));
    }
    const startedAt = now();
    let fallbackStarted = false;
    const products = await writeHandoffProducts(manager, config, runtime, {
      fsImpl, now, appRoot, startedAt, sessionFile, prewritten, deadline, sessionChangeToken, progress,
      beforeForeground: () => {
        if (washFailure && !fallbackStarted) {
          fallbackStarted = true;
          runtime.beginWashFallback(sessionChangeToken);
        }
      },
    });
    entriesPath = products.entriesPath;
    if (products.opening.error) {
      if (products.pointers.some(pointer => pointer.prewritten)) {
        manager.useHandoffPrewrite(id, prewritten);
        prewritten = null;
      }
      throw products.opening.error;
    }
    const { timestamp, handoffPath } = products.opening.request;
    const requiredFile = capabilities.sessionFile ? requiredSessionFile(fsImpl, sessionFile) : null;
    const summary = handoffProductSummary(fsImpl, appRoot, products, requiredFile);
    let forged;
    try {
      forged = forgeWashedSession(config, runtime, {
        fsImpl, summary, sessionTail, chatTail, writeClaude, writePi,
      });
    } catch (error) {
      throw failure('forge_failed', `write: ${error.message}`);
    }

    let switched;
    if (forged.openingHandoffFile) {
      const replaced = runtime.newSession(sessionChangeToken, forged.openingHandoffFile, 'wash');
      if (replaced.ok === false) throw failure('forge_failed', `switch: ${replaced.reason}`);
      switched = { ok: true, sessionId: runtime.sessionId, localSessionId: runtime.localSessionId };
    } else {
      if (!runtime.adoptSession(forged.sessionId, null, config.runner, handoffPath)) {
        throw failure('forge_failed', 'adopt: refused');
      }
      const adopted = runtime.listSessions().sessions.find(
        entry => entry.sessionId === forged.sessionId,
      );
      if (!adopted) throw failure('forge_failed', 'adopt: not listed');
      // A notification folded into the handoff turn can keep the window busy for a while after
      // it ends. Retry here rather than in a helper: whatever follows a successful switch must
      // run in the same tick, before the scheduler's queued check reconciles the prewrite.
      // The retries share the handoff's deadline and never switch once it has passed.
      switched = runtime.switchSession(adopted.localSessionId, 'wash', sessionChangeToken);
      const waitStart = Date.now();
      while (switched.reason === 'busy' && Date.now() < deadline) {
        const pause = Math.min(BUSY_SWITCH_RETRY_MS, deadline - Date.now());
        await new Promise(resolve => setTimeout(resolve, pause));
        if (Date.now() >= deadline) break;
        switched = runtime.switchSession(adopted.localSessionId, 'wash', sessionChangeToken);
      }
      if (!switched.ok) {
        const waited = switched.reason === 'busy' ? ` after waiting ${Date.now() - waitStart}ms` : '';
        throw failure('forge_failed', `switch: ${switched.reason}${waited}`);
      }
    }
    // 换定了：写这份交接的那段会话把交接文件和「## 标题」记到自己名下（会话索引用）。
    if (typeof handoffPath === 'string' && switched.localSessionId && runtime._sessionLedger) {
      const ended = runtime._sessionLedger.recordSessionHandoff(
        previousLocalSessionId, handoffPath, products.titles, products.handoffTitleFromParts);
      if (ended) runtime._saveSession();
    }
    if (prewritten && typeof manager.useHandoffPrewrite === 'function') {
      manager.useHandoffPrewrite(id, prewritten);
      prewritten = null;
    }
    try {
      retireCompactFiles(fsImpl, config.workDir, id, timestamp);
    } catch (error) {
      if (typeof manager._say === 'function') {
        manager._say('warn', `wash compact archive failed: ${error.message}`, { agent: id });
      }
    }
    progress({
      type: 'wash', phase: 'done', localSessionId: switched.localSessionId,
    });
    completedWash = {
      status: 'done', washed: true,
      sessionId: switched.sessionId,
      localSessionId: switched.localSessionId,
    };
    if (washFailure) manager.emit('wash-failure:outcome', { agent: id, phase: 'done', incident: washFailure });
  } catch (error) {
    const reason = error.washReason || 'wash_failed';
    if (error.washDetail) manager._say?.('warn', `wash ${reason} at ${error.washDetail}`, { agent: id });
    if (prewritten && typeof manager.discardHandoffPrewrite === 'function') {
      manager.discardHandoffPrewrite(id, reason);
      prewritten = null;
    }
    runtime.cancelSessionChangeWork(sessionChangeToken, reason);
    if (runtime.humanReviewHeld?.()) {
      if (washFailure) runtime.failWashFallback(reason);
      progress({ type: 'wash', phase: 'skipped', reason: 'cybersecurity_hold' });
      return { status: 'cybersecurity_hold', washed: false, reason: 'cybersecurity_hold' };
    }
    const autoEnding = autoWashEnding(manager, runtime,
      { id, error, reason, washFailure, progress, options });
    if (autoEnding) return autoEnding;
    const replacement = runtime.newSession(sessionChangeToken);
    progress({ type: 'wash', phase: 'fallback', reason });
    return { status: 'fallback', washed: false, reason, ...replacement };
  } finally {
    runtime.endSessionChange(sessionChangeToken, { opening: !!options.auto && !!completedWash });
    finishHandoffEntries(manager, config, fsImpl, entriesPath, !!completedWash);
  }

  if (options.auto) {
    const opening = (async () => {
      try {
        const openingMessage = fsImpl.readFileSync(
          path.join(appRoot, 'kit', 'seat', 'opening-message.md'), 'utf8');
        await manager.sendBackgroundMessage(
          id, openingMessage, { showReply: true, caller: 'wash',
            ...(config.side?.parentThread ? { threadName: config.side.parentThread } : {}) });
      } catch (error) {
        if (typeof manager._say === 'function') {
          manager._say('warn', `automatic wash opening reminder failed: ${error.message}`, { agent: id });
        }
      }
    })();
    if (!options.rotate) await opening;
  }
  return completedWash;
}

washSession.compactFiles = compactFiles;
washSession.createHandoffRequest = createHandoffRequest;
washSession.readHandoff = readHandoff;
washSession.readLatestHandoff = readLatestHandoff;
module.exports = washSession;
