'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { pair } = require('./home-memory-fixture.cjs');
const { PREFIX, ASK, library, rounds, chat } = require('./home-memory-recall-fixture.cjs');

for (const status of [403, 503]) test(`家召回回${status}：本轮照起、不带块、不退到成员旧条目`, async t => {
  const { home, peer, scope } = await pair(t);
  const [local] = library(peer).write({ partition: '', workspaceId: 'seat' }, [{
    title: '本机风铃', content: '这是成员本机鲸鱼风铃旧事，不能作为家的召回。', triggers: ['鲸鱼风铃'],
  }], { source: 'import' });
  assert.ok(local.inserted);
  home.intercept = (req, res) => {
    if (!req.url.endsWith('/memory/recall')) return false;
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'fixture_failure' }));
    return true;
  };
  const prompt = await chat(home, peer, ASK);
  assert.ok(!prompt.includes(PREFIX));
  assert.doesNotMatch(prompt, /成员本机鲸鱼风铃旧事/);
  assert.equal(rounds(home, scope).length, 0);
  assert.equal(library(peer).list({ partition: '', workspaceId: 'seat' }).length, 1);
  const code = status === 403 ? 'home_rejected' : 'home_unreachable';
  assert.ok(peer.ctx.logbook.query({ limit: 50 }).entries.some(row => row.text.includes(code)));
});
