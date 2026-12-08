'use strict';

const assert = require('node:assert/strict');

async function exportAll(call, route, limit = 200) {
  const entries = [], cursors = new Set();
  let cursor = null, name;
  do {
    const query = new URLSearchParams({ limit: String(limit) });
    if (cursor !== null) query.set('cursor', cursor);
    const reply = await call('GET', `${route}?${query}`);
    if (reply.status !== 200) return reply;
    name ??= reply.body.name;
    entries.push(...reply.body.entries);
    cursor = reply.body.nextCursor;
    assert.ok(cursor === null || (typeof cursor === 'string' && !cursors.has(cursor)), 'pages must advance');
    cursors.add(cursor);
  } while (cursor !== null);
  return { status: 200, body: { name, entries } };
}

module.exports = exportAll;
