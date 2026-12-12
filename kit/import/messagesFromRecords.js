const contentText = require('./contentText');
const isObject = require('./isObject');
const joinTurns = require('./joinTurns');

const ROLES = new Map([
  ...['user', 'human'].map((name) => [name, 'user']),
  ...['assistant', 'ai', 'model', 'bot'].map((name) => [name, 'assistant']),
  ...['system', 'developer', 'tool', 'function'].map((name) => [name, null]),
]);

function recordTime(record, fallback) {
  const value = record.timestamp ?? record.created_at;
  if (typeof value !== 'string' && typeof value !== 'number') return fallback;
  const date = new Date(typeof value === 'number' && value < 1e11 ? value * 1000 : value);
  return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
}

module.exports = function messagesFromRecords(records, fallbackTimestamp) {
  const turns = [];
  for (const record of records) {
    if (!isObject(record) || typeof record.role !== 'string') return null;
    const name = record.role.trim().toLowerCase();
    if (!ROLES.has(name)) return null;
    const role = ROLES.get(name);
    if (!role) continue;
    const text = contentText(record.content ?? record.text ?? record.parts);
    turns.push({ role, text, timestamp: recordTime(record, fallbackTimestamp) });
  }
  const messages = joinTurns(turns);
  const roles = new Set(messages.map((message) => message.role));
  return roles.has('user') && roles.has('assistant') ? messages : null;
};
