'use strict';

const { createHash } = require('node:crypto');
const entryFieldError = require('../../kit/core/memory/entryFieldError');
const bonusFields = require('../../kit/core/memory/bonusFields');
const { LIMIT, positive } = require('../../kit/core/memory/MemoryMoveTransfer');

const FIELDS = ['id', 'content', 'title', 'focus', 'happenedAt', 'type', 'quote', 'quoteChecked',
  'source', 'status', 'reviewReason', 'topics', 'valence', 'arousal', 'tension', 'confidence',
  'links', 'triggers', 'aliases', 'antiTriggers', 'createdAt', 'updatedAt'];
const digest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);

function canonical(entry) {
  return Object.fromEntries(FIELDS.map(key => [key, entry[key]]));
}

function fingerprint(entry) {
  return createHash('sha256').update(JSON.stringify(canonical(entry))).digest('hex');
}

function validEntry(entry) {
  if (!entry || Array.isArray(entry) || Object.keys(entry).length !== FIELDS.length
      || Object.keys(entry).some(key => !FIELDS.includes(key)) || !positive(entry.id)
      || entryFieldError(entry) || bonusFields(entry).error || !Array.isArray(entry.links)
      || !Array.isArray(entry.topics) || typeof entry.quoteChecked !== 'boolean'
      || !['hand', 'import'].includes(entry.source) || !['current', 'review'].includes(entry.status)
      || !(entry.reviewReason === null || typeof entry.reviewReason === 'string')
      || ![entry.createdAt, entry.updatedAt].every(value => typeof value === 'string' && Number.isFinite(Date.parse(value)))) return false;
  return ['triggers', 'aliases', 'antiTriggers'].every(key => Array.isArray(entry[key]) && entry[key].length <= 20
    && entry[key].every(word => typeof word === 'string' && word.length > 0)
    && new Set(entry[key]).size === entry[key].length);
}

function validBody(body) {
  return ['receive', 'resolve'].includes(body.phase) && digest(body.batch)
    && Array.isArray(body.items) && body.items.length <= LIMIT && body.items.every(validEntry)
    && new Set(body.items.map(item => item.id)).size === body.items.length;
}

module.exports = { digest, fingerprint, validBody };
