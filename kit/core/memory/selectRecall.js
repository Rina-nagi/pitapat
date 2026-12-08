'use strict';

const isLongAlias = require('./isLongAlias');

const PAST_RE = /以前|之前|上次|上回|那天|那次|那晚|还记得|记不记得|记得吗|当时|那时候|去年|昨天|前天|上个月|上周|第一次|最早|当初|几月|月份/;
const COOLDOWN_MS = 30 * 60 * 1000;

function dateOf(entry) {
  const happened = Date.parse(entry.happenedAt);
  return Number.isFinite(happened) ? happened : (Date.parse(entry.createdAt) || 0);
}

const inCooldown = (message, lastAt, now) => lastAt !== null && now - lastAt < COOLDOWN_MS && !PAST_RE.test(message);

function keyCandidates(entries, message) {
  const text = message.toLowerCase();
  const usage = new Map();
  const candidates = [];
  for (const entry of entries) {
    if (entry.status !== 'current') continue;
    for (const key of new Set(entry.triggers.map((word) => word.toLowerCase()))) {
      usage.set(key, (usage.get(key) || 0) + 1);
    }
    const triggers = entry.triggers.filter((word) => text.includes(word.toLowerCase()));
    const aliases = entry.aliases.filter((word) => isLongAlias(word) && text.includes(word.toLowerCase()));
    const hits = [...triggers.map((word) => ({ kind: 'trigger', word })),
      ...aliases.map((word) => ({ kind: 'long_alias', word }))];
    if (!hits.length) continue;
    const words = new Set(hits.map(({ word }) => word.toLowerCase()));
    candidates.push({ entry, hits, words, triggers });
  }
  return { candidates, usage };
}

function rankKeys(candidates, usage) {
  return candidates.map((candidate) => ({ ...candidate,
    uniqueTrigger: candidate.triggers.some((word) => usage.get(word.toLowerCase()) === 1),
    longestTrigger: Math.max(0, ...candidate.triggers.map((word) => Array.from(word).length)),
    date: dateOf(candidate.entry),
  })).sort((a, b) => b.words.size - a.words.size || b.uniqueTrigger - a.uniqueTrigger
    || b.longestTrigger - a.longestTrigger || b.date - a.date || b.entry.id - a.entry.id);
}

function selectRecall({ entries, message, seen, lastAt, now, topIds }) {
  const { candidates, usage } = keyCandidates(entries, message);
  if (topIds) {
    const vector = vectorCandidates(entries, candidates, usage, topIds);
    return { candidates: vector.candidates, select: (ranked, state) => selectVectorRecall({
      candidates: ranked, blocked: vector.blocked, message, ...state,
    }) };
  }
  const blocked = [];
  const block = (candidate, reason, word) => blocked.push({ entryId: candidate.entry.id, reason,
    ...(word ? { word } : {}) });
  let remaining = candidates.filter((candidate) => {
    if (!seen.has(candidate.entry.id)) return true;
    block(candidate, 'already_surfaced');
    return false;
  });
  if (inCooldown(message, lastAt, now)) {
    for (const candidate of remaining) block(candidate, 'cooldown');
    return { surfaced: [], blocked };
  }

  if (remaining.length > 1) {
    const counts = new Map();
    for (const { words } of remaining) {
      for (const word of words) counts.set(word, (counts.get(word) || 0) + 1);
    }
    remaining = remaining.filter((candidate) => {
      if ([...candidate.words].some((word) => counts.get(word) === 1)) return true;
      block(candidate, 'shared_word', candidate.hits[0].word);
      return false;
    });
  }

  const ranked = rankKeys(remaining, usage);
  const chosen = ranked.slice(0, 1);
  for (const candidate of ranked.slice(chosen.length)) block(candidate, 'per_turn_limit');
  return { surfaced: chosen.map(({ entry, hits }) => ({ entry, hits })), blocked };
}

// Pick the 869 strong-key order before filling the remaining rerank slots with vector hits.
function vectorCandidates(entries, candidates, usage, topIds) {
  const ranked = rankKeys(candidates, usage);
  const keyed = new Set(ranked.map(({ entry }) => entry.id));
  const eligible = new Map(entries.filter(entry => entry.status === 'current').map(entry => [entry.id, entry]));
  const chosen = ranked.slice(0, 40);
  const remaining = 40 - chosen.length;
  const vectors = topIds.filter(id => !keyed.has(id) && eligible.has(id)).slice(0, Math.min(remaining, 24));
  return { candidates: chosen.concat(vectors.map(id => ({ entry: eligible.get(id), hits: [] }))),
    blocked: ranked.slice(40).map(({ entry }) => ({ entryId: entry.id, reason: 'rerank_limit', score: null })) };
}

function selectVectorRecall({ candidates, blocked, message, seen, lastAt, now }) {
  const text = message.toLowerCase();
  const cooled = inCooldown(message, lastAt, now);
  const remaining = [];
  const denied = [...blocked];
  for (const { entry, hits, score: rawScore } of candidates) {
    const aliases = entry.aliases.filter(word => !isLongAlias(word) && text.includes(word.toLowerCase()));
    const score = rawScore + (aliases.length ? 0.15 : 0);
    const block = (reason, word) => denied.push({ entryId: entry.id, reason, score, ...(word ? { word } : {}) });
    const anti = !hits.length && !aliases.length && entry.antiTriggers.find(word => text.includes(word.toLowerCase()));
    if (seen.has(entry.id)) block('already_surfaced');
    else if (cooled) block('cooldown');
    else if (anti) block('anti_trigger', anti);
    else if (score < (hits.length ? 0.25 : 0.43)) block('below_threshold');
    else remaining.push({ entry, hits: [...hits, ...aliases.map(word => ({ kind: 'short_alias', word }))], score });
  }
  remaining.sort((a, b) => b.score - a.score);
  const surfaced = remaining.slice(0, 3);
  for (const { entry, score } of remaining.slice(surfaced.length)) denied.push({ entryId: entry.id, reason: 'per_turn_limit', score });
  return { surfaced, blocked: denied };
}

// 原话兜底跟 869 共用这一份冷却判断（同一份 30 分钟 / PAST_RE）；kit 一份文件只许一个导出，挂在导出的函数上。
selectRecall.inCooldown = inCooldown;

module.exports = selectRecall;
