'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createHash } = require('node:crypto');
const HomeConnection = require('../src/lib/HomeConnection');
const { TOKEN, LOCAL, fixture, cli } = require('./home-recall-fixture.cjs');

test('home keeps both real HTTP DM writers in the database under a safe device partition', async t => {
  const h = await fixture(t), device = 'member/../:*?device%';
  const record = await h.issue();
  await h.register(record.key, device, 'remote-window', 'remote-mouse');
  const cfg = h.ctx.manager.get('remote-window');
  assert.equal((await h.request('POST', '/api/agent/remote-window/chat', { message: 'archive-human-proof' })).status, 200);
  assert.equal((await h.request('POST', '/api/dm/remote-window/post', { content: 'archive-mouse-proof' }, record.key)).status, 200);
  const file = h.ctx.conversationArchive.fileFor('remote-mouse', device);
  assert.equal(fs.existsSync(file), false, 'real HTTP DM rows must not create an archive file');
  const entries = h.ctx.conversationArchive.sourceFor(cfg);
  assert.deepEqual(entries.map(entry => entry.content), ['archive-human-proof', 'archive-mouse-proof']);
  assert.deepEqual(entries.map(entry => entry.speaker), ['她', cfg.displayName]);
  assert.deepEqual(entries.map(entry => entry.source), ['App', 'App']);
  assert.equal(file, path.join(h.dir, 'archive', 'bridged', createHash('sha256').update(device).digest('hex'), 'remote-mouse.jsonl'));
  assert.equal(fs.existsSync(path.join(h.dir, 'archive', 'remote-mouse.jsonl')), false);
  await h.register(record.key, device, 'remote-window', 'remote-mouse');
  assert.equal(h.ctx.manager.get('remote-window'), cfg, 'identical pushes must retain the registered window');
});


for (const identity of ['own', 'foreign', 'revoked', 'missing', 'local-process', 'server']) {
  test(`home recall real HTTP gate: ${identity}`, async t => {
    const h = await fixture(t, undefined, [LOCAL]), record = await h.issue();
    await h.register(record.key, 'owner-device', 'home-window', 'remote-mouse');
    assert.equal((await h.request('POST', '/api/agent/home-window/chat', { message: 'private-recall-sentinel' })).status, 200);
    let token = record.key;
    if (identity === 'foreign') {
      const foreign = await h.issue();
      await h.register(foreign.key, 'other-device', 'other-window', 'other-mouse');
      token = foreign.key;
    } else if (identity === 'revoked') {
      assert.equal((await h.request('DELETE', `/api/device-keys/${record.id}`)).status, 200);
    } else if (identity === 'missing') token = null;
    else if (identity === 'local-process') token = h.ctx.scopedTokens.create('local-window');
    else if (identity === 'server') token = TOKEN;
    const response = await h.request('GET', '/api/agent/home-window/recall?term=private-recall-sentinel', undefined, token);
    const expected = { own: 200, foreign: 403, revoked: 401, missing: 401, 'local-process': 403, server: 200 };
    assert.equal(response.status, expected[identity]);
    if (response.ok) {
      const { output } = await response.json();
      assert.match(output, /这一页 1 条命中/);
      assert.match(output, /private-recall-sentinel/);
      assert.match(output, /搜了家里这只鼠的原话/);
    }
    assert.equal(fs.readFileSync(path.join(h.dir, 'server-log.jsonl'), 'utf8').includes('private-recall-sentinel'), false);
  });
}

test('home recall distinguishes unknown, local, empty archives and malformed queries', async t => {
  const h = await fixture(t, undefined, [LOCAL]), record = await h.issue();
  await h.register(record.key, 'member', 'home-window', 'remote-mouse');
  assert.equal((await h.request('GET', '/api/agent/unknown/recall?term=word')).status, 404);
  assert.equal((await h.request('GET', '/api/agent/local-window/recall?term=word')).status, 409);
  const empty = await h.request('GET', '/api/agent/home-window/recall?term=word', undefined, record.key);
  assert.equal(empty.status, 200);
  assert.equal((await empty.json()).output, '这只鼠在家里的 archive 还是空的');
  for (const query of ['term=word&limit=5', 'term=word&mine=2', 'term=word&open=0', 'term=word&page=1', 'term=word&term=again', 'term=', 'term=word&open=1', 'term=word&message=0', 'term=word&message=1&before=x']) {
    assert.equal((await h.request('GET', `/api/agent/home-window/recall?${query}`, undefined, record.key)).status, 400);
  }
});

test('revoking a device then registering the same mouse elsewhere preserves and isolates the old archive', async t => {
  const h = await fixture(t), old = await h.issue();
  await h.register(old.key, 'old-device', 'old-window', 'migrated-mouse');
  assert.equal((await h.request('POST', '/api/agent/old-window/chat', { message: 'old-device-only-sentinel' })).status, 200);
  const oldCfg = h.ctx.manager.get('old-window');
  const oldFile = h.ctx.conversationArchive.fileFor('migrated-mouse', 'old-device');
  const before = h.ctx.conversationArchive.sourceFor(oldCfg);
  assert.equal((await h.request('DELETE', `/api/device-keys/${old.id}`)).status, 200);
  const next = await h.issue();
  await h.register(next.key, 'new-device', 'new-window', 'migrated-mouse');
  assert.equal((await h.request('POST', '/api/agent/new-window/chat', { message: 'new-device-only-sentinel' })).status, 200);
  const response = await h.request('GET', '/api/agent/new-window/recall?term=old-device-only-sentinel', undefined, next.key);
  assert.equal(response.status, 200);
  assert.match((await response.json()).output, /没有命中/);
  assert.deepEqual(h.ctx.conversationArchive.sourceFor(oldCfg), before);
  assert.equal(fs.existsSync(oldFile), false);
  assert.notEqual(h.ctx.conversationArchive.fileFor('migrated-mouse', 'new-device'), oldFile);
  assert.equal((await h.request('GET', '/api/agent/old-window/recall?term=old-device-only-sentinel', undefined, next.key)).status, 403);
});

async function memberFixture(t) {
  const home = await fixture(t), record = await home.issue();
  const entries = ['home-main', 'home-side'].map(id => ({ id, mouse: 'remote-mouse', name: `${id}鼠`, kind: 'main' }));
  const pushed = await home.request('POST', '/api/group/roster', { device: 'member', entries }, record.key);
  assert.deepEqual((await pushed.json()).accepted, ['home-main', 'home-side']);
  const tokenFile = path.join(home.dir, 'member-key.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token: record.key }), { mode: 0o600 });
  const member = await fixture(t, { kind: 'mousecrew', privateUrl: home.base, publicUrl: home.base, tokenFile }, [
    { ...LOCAL, id: 'member-window', homeIdentity: { id: 'home-main', name: '家里主窗', aliases: [] } },
  ]);
  assert.equal(member.ctx.manager.get('member-window').homeIdentity?.id, 'home-main');
  const token = member.ctx.scopedTokens.create('member-window');
  return { home, member, token, tokenFile };
}

test('member process recall forwards through the real home bridge and translates mine to the home address', async t => {
  const { home, member, token } = await memberFixture(t);
  assert.equal((await home.request('POST', '/api/agent/home-main/chat', { message: `shared-word main ${'长'.repeat(9000)}` })).status, 200);
  assert.equal((await home.request('POST', '/api/agent/home-side/chat', { message: 'shared-word side' })).status, 200);
  const route = '/api/windows/self/recall?term=shared-word';
  let response = await member.request('GET', route, undefined, token);
  assert.equal(response.status, 200);
  assert.match((await response.json()).output, /这一页 2 条命中/);
  response = await member.request('GET', `${route}&mine=1`, undefined, token);
  assert.equal(response.status, 200);
  const mine = (await response.json()).output;
  assert.match(mine, /这一页 1 条命中/);
  assert.match(mine, /shared-word main/);
  assert.doesNotMatch(mine, /shared-word side/);
  assert.match(mine, /mousecrew-recall --mine --open/);
  const id = mine.match(/^\[(\d+)\]/m)[1];
  response = await member.request('GET', `${route}&mine=1&message=${id}&page=1`, undefined, token);
  assert.equal(response.status, 200);
  const opened = (await response.json()).output;
  assert.match(opened, new RegExp(`第 ${id} 条 · 家里这只鼠的原话`));
  assert.match(opened, new RegExp(`mousecrew-recall --mine --open ${id} --page`));
  assert.ok(Array.from(opened).length <= 5999);
  for (const h of [home, member]) assert.equal(fs.readFileSync(path.join(h.dir, 'server-log.jsonl'), 'utf8').includes('shared-word'), false);
});

for (const identity of ['delegated', 'server', 'phone']) {
  test(`member recall refuses ${identity} identity at its real HTTP entry`, async t => {
    const { member, token: processToken } = await memberFixture(t);
    let token;
    if (identity === 'delegated') token = member.ctx.scopedTokens.delegate(processToken);
    else if (identity === 'server') token = TOKEN;
    else {
      const code = await (await member.request('POST', '/api/phone/codes')).json();
      token = (await (await member.request('POST', '/api/phone/pair', { code: code.code }, null)).json()).token;
    }
    assert.equal((await member.request('GET', '/api/windows/self/recall?term=word', undefined, token)).status, 403);
  });
}

test('member rejects extra parameters locally and the native allowlist never sends them home', async t => {
  const { home, member, token, tokenFile } = await memberFixture(t);
  let calls = 0;
  home.server.on('request', req => { if (req.url.includes('/recall')) calls += 1; });
  assert.equal((await member.request('GET', '/api/windows/self/recall?term=word&limit=2', undefined, token)).status, 400);
  const connection = new HomeConnection({ tokenFile, kind: 'mousecrew' });
  await assert.rejects(connection.get(home.base, '/api/agent/home-main/recall?term=word&limit=2', new AbortController().signal), { code: 'unsupported_endpoint' });
  const external = new HomeConnection({ tokenFile, kind: 'external' });
  await assert.rejects(external.get(home.base, '/api/agent/home-main/recall?term=word', new AbortController().signal), { code: 'unsupported_endpoint' });
  assert.equal(calls, 0);
});

for (const status of [400, 401, 403, 404, 409]) {
  test(`member and real CLI preserve the home's HTTP ${status} refusal without local fallback`, async t => {
    let calls = 0;
    const home = http.createServer((req, res) => { calls += 1; res.writeHead(status, { 'Content-Type': 'application/json' }); res.end('{"error":"refused"}'); });
    await new Promise(resolve => home.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => home.close(resolve)));
    const h = await fixture(t, { kind: 'mousecrew', privateUrl: `http://127.0.0.1:${home.address().port}`, tokenFile: path.join(os.tmpdir(), `recall-key-${status}.json`) }, [
      { ...LOCAL, homeIdentity: { id: 'home-window', name: '家里窗', aliases: [] } },
    ]);
    const tokenFile = h.ctx.homeBridge.config.tokenFile;
    fs.writeFileSync(tokenFile, JSON.stringify({ token: 'fake-home-key' }), { mode: 0o600 });
    t.after(() => fs.rmSync(tokenFile, { force: true }));
    assert.equal(h.ctx.manager.get('local-window').homeIdentity?.id, 'home-window');
    const token = h.ctx.scopedTokens.create('local-window');
    assert.equal((await h.request('GET', '/api/windows/self/recall?term=word', undefined, token)).status, status);
    assert.equal(calls, 1, 'the refusal must actually come from home');
    const local = path.join(h.dir, 'local.jsonl');
    fs.writeFileSync(local, JSON.stringify({ at: '2026-01-01', speaker: '她', windowId: 'local-window', content: 'word LOCAL-REFUSAL-CANARY' }) + '\n');
    const env = { ...process.env, MOUSECREW_URL: h.base, MOUSECREW_TOKEN: token, MOUSECREW_RECALL_HOME: '1',
      MOUSECREW_RECALL_ARCHIVE: local, MOUSECREW_RECALL_WINDOW: 'local-window' };
    const readable = await cli(['word', local], env);
    assert.equal(readable.status, 0, readable.stderr);
    assert.match(readable.stdout, /LOCAL-REFUSAL-CANARY/);
    for (const args of [['word'], ['--mine', 'word'], ['--open', '1', 'word']]) {
      const rejected = await cli(args, env);
      assert.equal(rejected.status, 2, rejected.stderr);
      assert.match(rejected.stderr, new RegExp(`HTTP ${status}`));
      assert.equal(rejected.stdout, '');
      assert.doesNotMatch(rejected.stderr, /LOCAL-REFUSAL-CANARY/);
      assert.equal(rejected.stderr.includes(token), false);
    }
    assert.equal(calls, 4);
  });
}

{
  test('real home database read failure reaches the member and CLI as unreadable', async t => {
    const { home, member, token } = await memberFixture(t);
    assert.equal((await home.request('POST', '/api/agent/home-main/chat', { message: 'archive-failure-word' })).status, 200);
    home.ctx.store.db.exec('DROP TABLE conversation_message_origins');
    const fromHome = await home.request('GET', '/api/agent/home-main/recall?term=archive-failure-word');
    assert.equal(fromHome.status, 500);
    assert.equal((await fromHome.json()).error, 'archive_unavailable');
    const fromMember = await member.request('GET', '/api/windows/self/recall?term=archive-failure-word', undefined, token);
    assert.equal(fromMember.status, 500);
    assert.equal((await fromMember.json()).error, 'archive_unavailable');
    const local = path.join(member.dir, 'local.jsonl');
    fs.writeFileSync(local, JSON.stringify({ at: '2026-01-01', speaker: '她', windowId: 'member-window', content: 'archive-failure-word LOCAL-UNREADABLE-CANARY' }) + '\n');
    const env = { ...process.env, MOUSECREW_URL: member.base, MOUSECREW_TOKEN: token, MOUSECREW_RECALL_HOME: '1',
      MOUSECREW_RECALL_ARCHIVE: local, MOUSECREW_RECALL_WINDOW: 'member-window' };
    const readable = await cli(['archive-failure-word', local], env);
    assert.equal(readable.status, 0, readable.stderr);
    assert.match(readable.stdout, /LOCAL-UNREADABLE-CANARY/);
    const failed = await cli(['archive-failure-word'], env);
    assert.equal(failed.status, 2, failed.stderr);
    assert.match(failed.stderr, /家里这只鼠的原话读不了/);
    assert.doesNotMatch(failed.stderr, /连不上|LOCAL-UNREADABLE-CANARY/);
    assert.equal(failed.stdout, '');
    const localFailure = await cli(['archive-failure-word'], { ...env, MOUSECREW_RECALL_HOME: '' });
    assert.equal(localFailure.status, 2, localFailure.stderr);
    assert.equal(localFailure.stdout, '');
    assert.doesNotMatch(localFailure.stderr, /还是空的/);
  });
}

test('real CLI uses the member and home HTTP stack, preserves local record/path recall and never falls back on disconnect', async t => {
  const { home, member, token } = await memberFixture(t);
  assert.equal((await home.request('POST', '/api/agent/home-main/chat', { message: 'home-call-word 家里的原话' })).status, 200);
  const local = path.join(member.dir, 'local.jsonl');
  fs.writeFileSync(local, JSON.stringify({ at: '2026-01-01', speaker: '她', windowId: 'member-window', content: 'home-call-word LOCAL-FALLBACK-CANARY' }) + '\n');
  const records = path.join(member.dir, 'records');
  fs.mkdirSync(records);
  fs.writeFileSync(path.join(records, 'session.jsonl'), 'record-only-proof\n');
  const explicit = path.join(member.dir, 'explicit.txt');
  fs.writeFileSync(explicit, 'path-only-proof\n');
  const env = { ...process.env, MOUSECREW_URL: member.base, MOUSECREW_TOKEN: token, MOUSECREW_RECALL_HOME: '1',
    MOUSECREW_RECALL_ARCHIVE: local, MOUSECREW_RECALL_WINDOW: 'member-window', MOUSECREW_RECALL_RECORDS: JSON.stringify([{ directory: records }]) };
  const listed = await cli(['home-call-word'], env);
  const id = listed.stdout.match(/^\[(\d+)\]/m)?.[1];
  assert.ok(id, listed.stdout + listed.stderr);
  for (const args of [['home-call-word'], ['--mine', 'home-call-word'], ['--open', id, 'home-call-word']]) {
    const result = await cli(args, env);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /家里/);
    assert.match(result.stdout, /home-call-word/);
    assert.doesNotMatch(result.stdout, /LOCAL-FALLBACK-CANARY/);
  }
  assert.match((await cli(['--record', 'record-only-proof'], env)).stdout, /record-only-proof/);
  assert.match((await cli(['path-only-proof', explicit], env)).stdout, /path-only-proof/);
  await new Promise(resolve => { home.server.closeAllConnections(); home.server.close(resolve); });
  const failed = await cli(['home-call-word'], env);
  assert.equal(failed.status, 2);
  assert.match(failed.stderr, /家连不上/);
  assert.equal(failed.stdout, '');
  assert.doesNotMatch(failed.stderr, /LOCAL-FALLBACK-CANARY/);
  assert.equal(failed.stderr.includes(token), false);
  assert.match((await cli(['--record', 'record-only-proof'], env)).stdout, /record-only-proof/);
  const noHome = await cli(['home-call-word'], { ...env, MOUSECREW_RECALL_HOME: '' });
  assert.equal(noHome.status, 2, noHome.stderr);
  assert.equal(noHome.stdout, '');
  assert.doesNotMatch(noHome.stderr, /LOCAL-FALLBACK-CANARY/);
  for (const name of ['MOUSECREW_URL', 'MOUSECREW_TOKEN']) {
    const missing = { ...env };
    delete missing[name];
    const result = await cli(['home-call-word'], missing);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /拿不到本机后台/);
    assert.equal(result.stdout, '');
  }
});

test('real CLI refuses an unreachable member backend without local fallback', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recall-unreachable-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const server = http.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  await new Promise(resolve => server.close(resolve));
  const local = path.join(dir, 'local.jsonl');
  fs.writeFileSync(local, JSON.stringify({ at: '2026-01-01', speaker: '她', windowId: 'local-window', content: 'word LOCAL-UNREACHABLE-CANARY' }) + '\n');
  const env = { ...process.env, MOUSECREW_URL: base, MOUSECREW_TOKEN: 'fake-process-token', MOUSECREW_RECALL_HOME: '1',
    MOUSECREW_RECALL_ARCHIVE: local, MOUSECREW_RECALL_WINDOW: 'local-window' };
  const readable = await cli(['word', local], env);
  assert.equal(readable.status, 0, readable.stderr);
  assert.match(readable.stdout, /LOCAL-UNREACHABLE-CANARY/);
  const failed = await cli(['word'], env);
  assert.equal(failed.status, 2, failed.stderr);
  assert.match(failed.stderr, /本机后台.*连不上/);
  assert.equal(failed.stdout, '');
  assert.doesNotMatch(failed.stderr, /LOCAL-UNREACHABLE-CANARY/);
  assert.equal(failed.stderr.includes(env.MOUSECREW_TOKEN), false);
});

for (const kind of [undefined, 'external', 'mousecrew']) {
  test(`member recall with no home-addressed DM road uses the local database: ${kind}`, async t => {
    const h = await fixture(t, kind === undefined ? undefined : { kind, tokenFile: path.join(os.tmpdir(), 'unused-recall-key') }, [LOCAL]);
    const token = h.ctx.scopedTokens.create('local-window');
    const response = await h.request('GET', '/api/windows/self/recall?term=word', undefined, token);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).output, '这个工作区的 archive 还是空的');
  });
}


test('a real DM write and its workspace ownership roll back together on an ownership write failure', async t => {
  const h = await fixture(t, undefined, [LOCAL]);
  h.ctx.store.db.exec(`CREATE TRIGGER reject_conversation_origin BEFORE INSERT ON conversation_message_origins
    BEGIN SELECT RAISE(ABORT, 'fixture_origin_rejected'); END`);
  const response = await h.request('POST', '/api/dm/local-window/post', { content: 'ATOMIC-ORIGIN-CANARY' });
  assert.equal(response.status, 500);
  assert.equal(h.ctx.store.db.prepare("SELECT COUNT(*) n FROM messages WHERE channel = 'dm-local-window'").get().n, 0);
  assert.equal(h.ctx.store.db.prepare('SELECT COUNT(*) n FROM conversation_message_origins').get().n, 0);
  assert.equal(fs.existsSync(path.join(h.dir, 'archive')), false);
  assert.doesNotMatch(JSON.stringify(await response.json()), /ATOMIC-ORIGIN-CANARY/);
});

test('the injected checker is asked about the token and phone files', {
  skip: process.platform !== 'win32' && 'the fake checker is only injected on win32',
}, async t => {
  const { home, member } = await memberFixture(t);
  const reads = (h, target) => h.privateFiles.calls.filter(call => call.operation === 'read'
    && call.paths.includes(path.resolve(target))).length;
  assert.ok(reads(home, path.join(home.dir, 'auth.json')) >= 1, 'the home gate asked about its token file');
  const code = await (await member.request('POST', '/api/phone/codes')).json();
  await member.request('POST', '/api/phone/pair', { code: code.code }, null);
  assert.ok(reads(member, path.join(member.dir, 'auth.json')) >= 1, 'the member gate asked about its token file');
  assert.ok(reads(member, path.join(member.dir, 'phones.json')) >= 1, 'the member phone file was checked after it was written');
});
