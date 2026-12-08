'use strict';

const conversationScope = require('../../kit/core/conversationArchive/conversationScope');
const normalizeText = require('../../kit/core/memory/normalizeText');
const selectRecall = require('../../kit/core/memory/selectRecall');
const rawRecall = require('../../kit/core/memory/rawRecall');
const dmLivesAtHome = require('./dm-lives-at-home');
const homeMemory = require('./home-memory');
const MemoryRawArchive = require('./MemoryRawArchive');
const { createSay } = require('./logbook');
const MemoryRecallLog = require('./MemoryRecallLog');
const { memorySwitches } = require('./workspace-validation');

const RECALL_MS = 1500;
const EMBED_MS = 1000;
const VECTOR_TOP = 60;
const RAW_CANDIDATES = 20;
const RAW_TOP = 2;
const RAW_FLOOR = 0.43;
const TIMEOUT = { errorCode: 'vector_timeout' };
const REQUEST_ERRORS = new Set(['unauthorized', 'unreachable', 'bad_response', 'cancelled', 'vector_key_changed']);

function topVectors(vectors, query, checkBudget) {
  const picks = [];
  const sort = () => picks.sort((a, b) => b.score - a.score || b.entryId - a.entryId);
  for (const { entryId, vector } of vectors) {
    let score = 0;
    for (let i = 0; i < query.length; i += 1) score += query[i] * vector[i];
    if (Number.isFinite(score)) picks.push({ entryId, score });
    if (picks.length === VECTOR_TOP * 2) {
      checkBudget();
      sort();
      picks.length = VECTOR_TOP;
    }
  }
  return sort().slice(0, VECTOR_TOP).map(({ entryId }) => entryId);
}

const oneLine = (text) => text?.replace(/[\r\n\v\f\u0085\u2028\u2029]+/g, ' ').trim();
const pad = (value) => String(value).padStart(2, '0');
const localMinute = (iso) => {
  const date = new Date(iso);
  return Number.isFinite(date.getTime())
    ? `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    : '';
};

function createMemoryRecall({ memory, store, manager, homeBridge, logbook, now = Date.now }) {
  const say = createSay({ logbook, kind: 'memory-recall' });
  let logs;
  const log = () => (logs ??= new MemoryRecallLog(store));
  const clip = (text, length) => Array.from(text).slice(0, length).join('');
  let archive;
  const archiveOf = () => {
    if (archive === undefined) {
      archive = memory.archive?.repository ? new MemoryRawArchive({ repository: memory.archive.repository }) : null;
    }
    return archive;
  };
  let sessionMeta;
  // 她这句落库时 localSessionId 还是 null，开轮才写上；跳「当前这段会话」要按 id 回库现读。
  const sessionOf = (messageId) => {
    sessionMeta ??= store.db.prepare('SELECT metadata FROM messages WHERE id = ?');
    try {
      const data = JSON.parse(sessionMeta.get(messageId)?.metadata || '{}');
      return typeof data.localSessionId === 'string' ? data.localSessionId : null;
    } catch {
      return null;
    }
  };

  function scopeOf({ runtime, caller, message }) {
    const cfg = runtime?.cfg;
    if (cfg?.bridged && caller === 'dm:home') return conversationScope(cfg);
    if (!cfg || !memorySwitches(cfg.memory).recall
      || cfg.transport !== 'local' || cfg.compactKind === 'work'
      || (dmLivesAtHome(homeBridge?.config?.kind, cfg) ? caller !== 'dm:home'
        : (caller !== 'dm' && caller !== 'dm:telegram')) || normalizeText(message).length < 4) return null;
    return conversationScope(cfg);
  }

  // 869 的挑条目 / 873 的挑向量排重那一套，只在这一处；prepare 判「零条目」和 prefix 拼块都用它。
  function choose(prepared, entries, message, state, scope) {
    const isRanked = !!(prepared?.select && prepared.scope.workspaceId === scope.workspaceId
      && prepared.scope.partition === scope.partition);
    if (!isRanked) return { isRanked, ...selectRecall({ entries, message, ...state }) };
    const live = new Map(entries.filter(entry => entry.status === 'current').map(entry => [entry.id, entry]));
    const ranked = prepared.candidates.filter(({ entry }) => {
      const current = live.get(entry.id);
      return current && current.updatedAt === entry.updatedAt && current.content === entry.content && current.title === entry.title;
    });
    return { isRanked, ...prepared.select(ranked, state) };
  }

  function prepare(recall) {
    const deadline = performance.now() + RECALL_MS;
    let round, scope;
    try {
      scope = scopeOf(recall);
      if (!scope) return null;
      if (dmLivesAtHome(homeBridge?.config?.kind, recall.runtime.cfg)) return homeMemory.recall(homeBridge, recall);
      round = memory.vectorIndex?.beginRecall();
    } catch {
      return Promise.resolve({ errorCode: 'vector_unavailable' });
    }
    if (!round) return null;
    const controller = new AbortController();
    let timer;
    const expiry = new Promise(resolve => {
      timer = setTimeout(() => {
        resolve(TIMEOUT);
        controller.abort();
      }, Math.max(0, deadline - performance.now()));
    });
    const checkBudget = () => {
      if (controller.signal.aborted || performance.now() >= deadline) throw Object.assign(new Error(), { code: 'timeout' });
    };
    const calculate = async () => {
      const { message } = recall;
      checkBudget();
      const vectors = await round.embed(message, { signal: controller.signal, timeoutMs: EMBED_MS });
      const query = vectors?.[0];
      checkBudget();
      if (!Array.isArray(query) || !query.length || !query.every(Number.isFinite) || !query.some(value => value !== 0)) {
        return { errorCode: 'bad_response' };
      }
      const topIds = topVectors(round.vectors(scope, query.length), query, checkBudget);
      const { candidates, select } = selectRecall({ entries: memory.list(scope), message, topIds });
      checkBudget();
      if (!candidates.length) return { scope, candidates, select };
      const docs = candidates.map(({ entry }) => clip(`${entry.title ? `${entry.title}\n` : ''}${entry.content}`, 600));
      checkBudget();
      const ranked = await round.rerank(message, docs, { signal: controller.signal });
      checkBudget();
      const scores = new Map(ranked.map(({ index, score }) => [index, score]));
      if (ranked.length !== docs.length || scores.size !== docs.length || docs.some((_, index) => !scores.has(index))) {
        return { errorCode: 'bad_response' };
      }
      return { scope, select, candidates: candidates.map((candidate, index) => ({ ...candidate, score: scores.get(index) })) };
    };
    return Promise.race([expiry, calculate().catch(({ code } = {}) => {
      if (code === 'timeout' || performance.now() >= deadline) return TIMEOUT;
      return { errorCode: REQUEST_ERRORS.has(code) ? code : 'vector_unavailable' };
    })]).finally(() => clearTimeout(timer)).then(prepared => rawPhase(recall, prepared, scope, round, deadline));
  }

  // 原话兜底：只在配了 key 那档、这一轮零条目、也不在冷却时翻；同一轮 deadline 的剩余时间、同一轮的 rerank。
  async function rawPhase(recall, prepared, scope, round, deadline) {
    if (!prepared) return prepared;
    try {
      const index = archiveOf();
      if (!index || memory.archive?.ready !== true || typeof Intl?.Segmenter !== 'function') {
        say('warn', '原话兜底跳过：raw_unavailable');
        return prepared;
      }
      const { runtime, message, messageId } = recall;
      const windowId = runtime.cfg.id;
      const { seen, lastAt } = log().windowState(windowId, runtime.localSessionId);
      const at = now();
      if (choose(prepared, memory.list(scope), message, { seen, lastAt, now: at }, scope).surfaced.length) return prepared;
      if (selectRecall.inCooldown(message, lastAt, at)) return prepared;
      if (performance.now() >= deadline) {
        say('warn', '原话兜底跳过：raw_timeout');
        return { ...prepared, raw: [], rawGeneration: index.generation(scope), rawError: 'raw_timeout' };
      }
      const snapshot = index.read(scope);
      const session = runtime.localSessionId;
      const rows = [];
      for (const candidate of rawRecall({ message, messageId, messages: snapshot.entries, now: at, windowId })) {
        if ((session != null && sessionOf(candidate.messageId) === session)
          || (Object.hasOwn(recall, 'sessionStartedAt') && (recall.sessionStartedAt === null
            || Date.parse(candidate.at) >= Date.parse(recall.sessionStartedAt)))) continue;
        rows.push(candidate);
        if (rows.length === RAW_CANDIDATES) break;
      }
      const empty = { ...prepared, raw: [], rawGeneration: snapshot.generation };
      if (!rows.length) return empty;
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        say('warn', '原话兜底跳过：raw_timeout');
        return { ...empty, rawError: 'raw_timeout' };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), remaining);
      try {
        const ranked = await round.rerank(message, rows.map(({ snippet }) => snippet), { signal: controller.signal });
        const scores = new Map(ranked.map(({ index, score }) => [index, score]));
        if (controller.signal.aborted) throw Object.assign(new Error(), { code: 'timeout' });
        if (ranked.length !== rows.length || scores.size !== rows.length) throw Object.assign(new Error(), { code: 'bad_response' });
        const picked = rows.map((row, index) => ({ ...row, score: scores.get(index) }))
          .filter(({ score }) => score >= RAW_FLOOR)
          .sort((a, b) => b.score - a.score)
          .slice(0, RAW_TOP)
          .map(({ messageId: id, score, at: when, speaker, channel, snippet }) => ({
            messageId: id, score, at: when, speaker, channel, snippet,
          }));
        return { ...prepared, raw: picked, rawGeneration: snapshot.generation };
      } catch (failure) {
        const aborted = controller.signal.aborted || failure?.code === 'cancelled';
        const code = aborted ? 'raw_timeout' : (REQUEST_ERRORS.has(failure?.code) ? failure.code : 'raw_unavailable');
        say('warn', `原话兜底跳过：${code}`);
        return aborted || REQUEST_ERRORS.has(failure?.code) ? { ...empty, rawError: code } : empty;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      try { say('warn', '原话兜底跳过：raw_unavailable'); } catch { /* 递话不依赖日志 */ }
      return prepared;
    }
  }

  // 撤回删话一响就整份作废：代号对不上（算的中间那段被删了）就不拼。
  function rawOf(prepared, scope) {
    if (!prepared?.raw?.length) return [];
    const index = archiveOf();
    return index && index.generation(scope) === prepared.rawGeneration ? prepared.raw : [];
  }

  function prefix(recall, prepared) {
    try {
      const { runtime, message, messageId, messageAt } = recall;
      const scope = scopeOf(recall);
      if (!scope) return '';
      if (dmLivesAtHome(homeBridge?.config?.kind, runtime.cfg)) {
        if (prepared?.homeError) say('warn', `家里的记忆召回失败（${prepared.homeError}），本轮照常递话。`);
        return prepared?.homePrefix ?? '';
      }
      const entries = memory.list(scope);
      const windowId = runtime.cfg.id;
      const { seen, lastAt } = log().windowState(windowId, runtime.localSessionId);
      const at = now();
      const { isRanked, surfaced, blocked } = choose(prepared, entries, message, { seen, lastAt, now: at }, scope);
      // 拼块这一刻再核一次现成的两道门：同窗前一句刚把原话浮出来（记号行写了），这句就不拼；
      // 条目这会儿浮了，原话也不拼。
      const raw = surfaced.length === 0 && !selectRecall.inCooldown(message, lastAt, at) ? rawOf(prepared, scope) : [];
      if (!isRanked && !prepared?.errorCode && !surfaced.length && !blocked.length && !raw.length) return '';
      const lines = surfaced.map(({ entry }) => {
        const date = oneLine(entry.happenedAt);
        const title = oneLine(entry.title);
        return `· ${date ? `${date}｜` : ''}${title ? `${title}：` : ''}${oneLine(clip(entry.content, 300))}`;
      });
      const rawLines = raw.map(({ at: when, speaker, snippet }) => `· 原话｜${localMinute(when)}｜${speaker}：${snippet}`);
      log().record({ at: new Date(at).toISOString(), scope, windowId,
        localSessionId: runtime.localSessionId ?? runtime.ensureLocalSession(), messageId, messageAt,
        mode: isRanked ? 'keys+vector' : 'keys', errorCode: prepared?.errorCode ?? prepared?.rawError ?? null,
        surfaced: surfaced.map(({ entry, hits, score }) => ({ entryId: entry.id, hits, score })),
        blocked, raw: raw.map(({ messageId: id, score, at: when, channel }) => ({
          messageId: id, at: when, channel, score,
        })) });
      if (!lines.length && !rawLines.length) return '';
      return `【记忆库翻出来的旧事，不是她刚说的话】\n${[...lines, ...rawLines].join('\n')}\n\n`;
    } catch {
      try { say('warn', '记忆库召回失败（recall_unavailable），本轮照常递话。'); } catch { /* 递话不依赖日志 */ }
      return '';
    }
  }

  // 原话那几行只存号、时刻、频道和分（⛔ 正文）；回读时三样都对上才算那一条，
  // 号被新话复用（SQLite 删最新一行会复用编号）就认不出来 ⇒ 三样全给 null。
  let rawRead;
  const rawMessage = (id, when, channel) => {
    if (typeof when !== 'string' || typeof channel !== 'string') return null;
    rawRead ??= store.db.prepare(`SELECT m.content, m.ts, m.role, o.window_json FROM messages m
      LEFT JOIN conversation_message_origins o ON o.message_id = m.id
      WHERE m.id = ? AND m.channel = ? AND m.ts = ?`);
    const row = rawRead.get(id, channel, when);
    if (!row) return null;
    let speaker = null;
    if (row.role === 'user') speaker = '她';
    else if (row.window_json) {
      try { speaker = JSON.parse(row.window_json).displayName ?? null; } catch { speaker = null; }
    }
    return { at: row.ts, speaker, excerpt: clip(row.content, 120) };
  };

  function list(scope, limit) {
    const rows = log().list(scope, limit);
    if (!rows.length) return [];
    const entries = new Map(memory.list(scope).map((entry) => [entry.id, entry]));
    return rows.map((row) => ({
      id: row.id, at: row.at, windowId: row.window_id,
      windowName: manager.get(row.window_id)?.displayName || row.window_id,
      messageId: row.message_id, messageExcerpt: row.message === null ? null : clip(row.message, 120),
      mode: row.mode,
      surfaced: JSON.parse(row.surfaced).map(({ entryId, hits, score }) => ({
        entryId, title: entries.get(entryId)?.title ?? null, focus: entries.get(entryId)?.focus ?? null, hits,
        ...(score !== undefined ? { score } : {}),
      })),
      blocked: JSON.parse(row.blocked).map(({ entryId, reason, word, score }) => ({
        entryId, title: entries.get(entryId)?.title ?? null, reason, word: word ?? null,
        ...(score !== undefined ? { score } : {}),
      })),
      errorCode: row.error_code ?? null,
      raw: JSON.parse(row.raw || '[]').map(({ messageId: id, at: when, channel, score }) => {
        const live = rawMessage(id, when, channel);
        return { messageId: id, at: live?.at ?? null, speaker: live?.speaker ?? null, score,
          excerpt: live ? live.excerpt : null };
      }),
    }));
  }
  return { prefix, prepare, list };
}

module.exports = createMemoryRecall;