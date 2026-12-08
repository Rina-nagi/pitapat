'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { pair } = require('./home-memory-fixture.cjs');
const { LIST, SWITCHES, LOCAL, library, operations, seedLocal, localReadGuard } = require('./home-memory-library-fixture.cjs');

for (const mode of ['404', '503', 'shape']) {
  test(`家${mode}：整页各操作明确报错，绝不读写本机旧库，断家仍能改成员开关`, async t => {
    const { home, peer, scope } = await pair(t);
    const before = seedLocal(peer);
    const [row] = library(home).write(scope, [{ content: '家里的待审条目。' }], { source: 'import' });
    assert.equal(row.inserted, true);
    assert.equal((await peer.request('GET', LIST)).body.entries.length, 1);
    const noLocalReads = localReadGuard(t, peer);
    if (mode === 'stopped') await home.stop();
    else home.intercept = (req, res) => {
      if (!/\/memory\//.test(req.url)) return false;
      res.writeHead(mode === 'shape' ? 200 : Number(mode), { 'Content-Type': 'application/json' });
      res.end(mode === 'shape' ? '{}' : '{"error":"fixture_rejected"}');
      return true;
    };
    const rejected = mode === '403' || mode === '404';
    for (const request of operations(row.id)) {
      const got = await peer.request(...request);
      assert.equal(got.status, rejected ? 403 : 503, request.join(' '));
      assert.equal(got.body.code, rejected ? 'home_rejected' : 'home_unreachable');
      assert.match(got.body.error, rejected ? /家里的记忆库拒绝了这次请求/ : /家里的记忆库这次没连上/);
    }
    assert.equal((await peer.request('PUT', SWITCHES, { library: false })).status, 200);
    assert.equal((await peer.request('GET', SWITCHES)).body.library, false);
    assert.equal(JSON.parse(fs.readFileSync(peer.agentsFile, 'utf8')).workspaces.find(workspace => workspace.id === 'seat').memory.library, false);
    noLocalReads();
    assert.deepEqual(library(peer).list(LOCAL), before);
  });
}

