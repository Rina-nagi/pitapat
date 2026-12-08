'use strict';

const memoryErrorResponse = require('./memory-error-response');

const RECALL_MS = 2000;
const IMPORT_MS = 60_000;

const unavailable = () => Object.assign(new Error('家里的记忆库这次没连上，请等家连通后再试。'), { code: 'home_unreachable' });

async function request(bridge, window, action, body, options) {
  try {
    return await bridge.requestData('post', `/api/agent/${encodeURIComponent(window.homeIdentity.id)}/memory/${action}`,
      body, window.id, options);
  } catch (error) {
    const body = error?.upstreamBody;
    const problem = typeof body?.error === 'string'
      ? memoryErrorResponse({ code: body.code, message: body.error }) : null;
    if (problem && problem.status === error?.statusCode) {
      throw Object.assign(new Error(problem.body.error), { code: problem.body.code });
    }
    if (Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode < 500) {
      throw Object.assign(new Error('家里的记忆库拒绝了这次请求，请检查家里这扇窗口的状态。'), { code: 'home_rejected' });
    }
    throw unavailable();
  }
}

async function write(bridge, window, items) {
  const reply = await request(bridge, window, 'add', { items });
  if (!Array.isArray(reply?.results) || reply.results.length !== items.length) throw unavailable();
  return reply.results;
}

async function search(bridge, window, query) {
  const reply = await request(bridge, window, 'search', { query });
  if (!Array.isArray(reply?.entries)) throw unavailable();
  return reply.entries;
}

async function recall(bridge, { runtime, message, homeDmId }) {
  const controller = new AbortController();
  let timer;
  try {
    const localSessionId = runtime.localSessionId ?? runtime.ensureLocalSession();
    const state = runtime.listSessions();
    const session = state.sessions.find(entry => (localSessionId != null && entry.localSessionId === localSessionId)
      || (state.current != null && entry.sessionId === state.current));
    const expiry = new Promise((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(unavailable()); }, RECALL_MS);
    });
    const reply = await Promise.race([expiry, request(bridge, runtime.cfg, 'recall', {
      message, dmId: homeDmId, localSessionId,
      sessionStartedAt: session?.startedAt ?? null,
    }, { signal: controller.signal, timeoutMs: RECALL_MS })]);
    if (typeof reply?.prefix !== 'string') throw unavailable();
    return { homePrefix: reply.prefix };
  } catch (error) {
    return { homeError: error?.code === 'home_rejected' ? 'home_rejected' : 'home_unreachable' };
  } finally {
    clearTimeout(timer);
  }
}

function validEntry(entry) {
  return entry && positiveId(entry.id)
    && typeof entry.workspaceId === 'string' && typeof entry.content === 'string'
    && ['title', 'focus', 'happenedAt', 'type', 'quote', 'reviewReason']
      .every(key => nullableText(entry[key]))
    && ['triggers', 'aliases', 'antiTriggers', 'topics'].every(key => Array.isArray(entry[key])
      && entry[key].every(value => typeof value === 'string'))
    && ['valence', 'arousal', 'tension', 'confidence']
      .every(key => entry[key] === null || (typeof entry[key] === 'number' && Number.isFinite(entry[key])))
    && Array.isArray(entry.links) && entry.links.every(link => link && positiveId(link.to)
      && typeof link.why === 'string'
      && (link.label === undefined || link.label === null || typeof link.label === 'string'))
    && typeof entry.quoteChecked === 'boolean'
    && ['hand', 'import'].includes(entry.source) && ['current', 'review'].includes(entry.status)
    && typeof entry.createdAt === 'string' && typeof entry.updatedAt === 'string';
}

async function listPage(bridge, window, query) {
  const reply = await request(bridge, window, 'list', query);
  if (!Array.isArray(reply?.entries) || !reply.entries.every(validEntry)) throw unavailable();
  if (query.ids === undefined && (!Array.isArray(reply.related) || !reply.related.every(validEntry)
      || (reply.nextCursor !== null && typeof reply.nextCursor !== 'string')
      || ['total', 'reviewCount', 'matched'].some(key => !Number.isSafeInteger(reply[key]) || reply[key] < 0))) {
    throw unavailable();
  }
  return reply;
}

const nullableText = value => value === null || typeof value === 'string';
const validScore = item => item.score === undefined || (typeof item.score === 'number' && Number.isFinite(item.score));
const positiveId = value => Number.isSafeInteger(value) && value > 0;

function validRound(row) {
  return row && positiveId(row.id) && typeof row.at === 'string'
    && typeof row.windowId === 'string' && typeof row.windowName === 'string'
    && positiveId(row.messageId) && nullableText(row.messageExcerpt)
    && typeof row.mode === 'string' && nullableText(row.errorCode)
    && Array.isArray(row.surfaced) && row.surfaced.every(item => item && positiveId(item.entryId)
      && nullableText(item.title) && nullableText(item.focus) && validScore(item)
      && Array.isArray(item.hits) && item.hits.every(hit => hit
        && typeof hit.kind === 'string' && typeof hit.word === 'string'))
    && Array.isArray(row.blocked) && row.blocked.every(item => item && positiveId(item.entryId)
      && nullableText(item.title) && typeof item.reason === 'string' && nullableText(item.word) && validScore(item))
    && Array.isArray(row.raw) && row.raw.every(item => item && positiveId(item.messageId)
      && nullableText(item.at) && nullableText(item.speaker) && nullableText(item.excerpt) && validScore(item));
}

async function recallLog(bridge, window, limit) {
  const reply = await request(bridge, window, 'recall-log', { limit });
  if (!Array.isArray(reply?.rounds) || !reply.rounds.every(validRound)) throw unavailable();
  return reply;
}

async function update(bridge, window, id, patch) {
  const reply = await request(bridge, window, 'update', { id, patch });
  if (!validEntry(reply?.entry) || reply.entry.id !== id
      || !Array.isArray(reply.demoted) || reply.demoted.some(item => !item
        || typeof item.word !== 'string' || typeof item.reason !== 'string')
      || !Array.isArray(reply.warnings) || reply.warnings.some(item => !item || typeof item.code !== 'string')) {
    throw unavailable();
  }
  return reply;
}

async function remove(bridge, window, id) {
  const reply = await request(bridge, window, 'remove', { id });
  if (reply?.deleted !== id) throw unavailable();
  return reply;
}

async function approve(bridge, window, id) {
  const reply = await request(bridge, window, 'approve', { id });
  if (!validEntry(reply?.entry) || reply.entry.id !== id || reply.entry.status !== 'current') throw unavailable();
  return reply;
}

async function importEntries(bridge, window, items, dryRun) {
  const reply = await request(bridge, window, 'import', { items, dryRun }, { timeoutMs: IMPORT_MS });
  if (!Array.isArray(reply?.results) || reply.results.length !== items.length) throw unavailable();
  for (const result of reply.results) {
    if (!result || ['inserted', 'duplicate', 'rejected'].filter(key => result[key] === true).length !== 1) throw unavailable();
    if (result.rejected) {
      if (typeof result.code !== 'string' || typeof result.detail !== 'string') throw unavailable();
    } else {
      if (!Number.isSafeInteger(result.id) || result.id <= 0) throw unavailable();
      if (result.inserted && (!['current', 'review'].includes(result.status) || !Array.isArray(result.demoted)
          || (result.reviewReason !== null && typeof result.reviewReason !== 'string'))) throw unavailable();
    }
  }
  return reply.results;
}

module.exports = { write, search, recall, listPage, recallLog, update, remove, approve, importEntries };
