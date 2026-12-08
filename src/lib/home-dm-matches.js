'use strict';

const MessagePairIndex = require('./MessagePairIndex');

const MATCH_LIMIT = 200;
const FIELDS = Object.freeze({ dmId: 'user', replyPairId: 'assistant' });

function decodePairKey(key) {
  if (typeof key !== 'string') return null;
  const separator = key.indexOf(':');
  const field = key.slice(0, separator);
  const value = key.slice(separator + 1);
  if (separator < 0 || !Object.hasOwn(FIELDS, field) || !value) return null;
  return { field, value, role: FIELDS[field] };
}

function pairKey(row) {
  const field = Object.keys(FIELDS).find(key => FIELDS[key] === row.role);
  if (!field) return null;
  let metadata;
  try { metadata = JSON.parse(row.metadata); } catch { return null; }
  const value = metadata?.[field];
  return typeof value === 'string' && value ? `${field}:${value}` : null;
}

function validPairKeys(keys) {
  return Array.isArray(keys) && keys.length <= MATCH_LIMIT && keys.every(key => decodePairKey(key));
}

function pairAt(query) {
  if (Object.keys(query).some(key => key !== 'at')) return undefined;
  if (query.at === undefined) return null;
  return typeof query.at === 'string' && /^(0|[1-9]\d*)$/.test(query.at)
    && Number.isSafeInteger(Number(query.at)) ? Number(query.at) : undefined;
}

function createPairIndex(db) {
  return new MessagePairIndex(db, FIELDS);
}

function createHomeDmMatches({ db, mayRead }) {
  const pairs = createPairIndex(db);
  return (req, res) => {
    if (!mayRead(req)) return res.status(403).json({ error: 'forbidden' });
    const at = pairAt(req.query);
    if (at === undefined || !validPairKeys(req.body)) {
      return res.status(400).json({ error: 'invalid_pairs' });
    }
    try {
      res.set(MessagePairIndex.HEADER, String(pairs.watermark()));
      return res.json(pairs.matches(`dm-${req.params.id}`, req.body, at));
    } catch {
      return res.status(500).json({ error: 'local_history_unavailable' });
    }
  };
}

module.exports = { createHomeDmMatches, pairKey, decodePairKey, validPairKeys, pairAt, createPairIndex, MATCH_LIMIT };
