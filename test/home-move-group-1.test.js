'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const DmAttachments = require('../src/lib/dm-attachments');
const { family, project, order, thread, group, groups, board, post } = require('./home-move-fixture.cjs');

const history = h => h.ctx.hub.historyPage(200).messages;

test('群聊按原时间插回历史、附件同字节、去重、不推送、搜索跟随，会议不动', async t => {
  const h = await family(t), p = project(h.peer), q = project(h.home);
  order(h.peer, 'ORD-001', p); order(h.home, 'ORD-001', q);
  thread(h.peer, '陪伴', p); thread(h.home, '陪伴', q);
  const existing = group(h.home, 'B 原来一句', '2026-01-02T00:00:00.000Z');
  const files = new DmAttachments(h.peer.root, 'group');
  const bytes = Buffer.alloc(700 * 1024, 73);
  const saved = files.save([{ name: '中文 附件.bin', type: 'application/octet-stream', data: bytes.toString('base64') }]);
  const absent = { ...saved.records[0], path: path.join(path.dirname(saved.records[0].path), '早已不在.bin') };
  group(h.peer, '旧家较早 @搬家鼠 接 ORD-001', '2026-01-01T00:00:00.000Z',
    { sender: '陪伴', displayName: '陪伴', mentions: [{ order_id: 'ORD-001' }, { id: 'ORD-001', mouseTarget: false }], order_id: 'ORD-001', attachments: saved.records });
  group(h.peer, '旧家较晚', '2026-01-03 00:00:00', { attachments: [absent] });
  const meeting = Number(h.peer.ctx.store.msg.insert.run('meeting-stays', 'user', '不搬的会议', '2026-01-01T00:00:00.000Z', '{}').lastInsertRowid);
  const frames = [];
  h.home.ctx.hub.addClient({ write: line => frames.push(line) });
  let interrupted = true;
  const send = h.move.request;
  h.move.request = async (id, method, route, body) => {
    if (route === '/api/home-move/group/commit' && interrupted) { interrupted = false; throw new Error('commit disconnected'); }
    return send(id, method, route, body);
  };
  await assert.rejects(groups(h).run(), /disconnected/);
  await t.test('往上翻在原来的时间点，正文身份时间原样，B 原句不变', () => {
    const messages = history(h.home);
    assert.deepEqual(messages.map(row => row.content), ['旧家较早 @搬家鼠 接 ORD-001', 'B 原来一句', '旧家较晚']);
    assert.equal(messages[1].id, existing);
    const old = messages[0], metadata = JSON.parse(old.metadata);
    assert.equal(metadata.sender, '陪伴'); assert.equal(metadata.displayName, '陪伴');
    assert.equal(old.ts, '2026-01-01T00:00:00.000Z', '往上翻在原来的时间点');
    assert.equal(messages[2].ts, '2026-01-03T00:00:00.000Z', 'SQLite 的空格时间按 UTC 归一，不随本机时区漂移');
    assert.equal(h.home.ctx.hub.historyPage(1, messages[1].before).messages[0].id, old.id);
  });
  await t.test('群聊先到、看板后到，一次换好 metadata 和正文的新号', async () => {
    await board(h).run();
    const old = history(h.home)[0], metadata = JSON.parse(old.metadata);
    assert.equal(metadata.order_id, 'ORD-002');
    assert.deepEqual(metadata.mentions, [{ order_id: 'ORD-002' }, { id: 'ORD-001', mouseTarget: false }]);
    assert.equal(metadata.sender, '陪伴'); assert.equal(metadata.displayName, '陪伴', '显示名恰好等于撞名线，也保持当时的身份');
    assert.match(old.content, /接 ORD-002/);
  });
  await t.test('分段文件经 B 附件目录保存，原缺文件仍打不开', async () => {
    const messages = history(h.home), arrived = JSON.parse(messages[0].metadata).attachments[0];
    const managed = new DmAttachments(h.home.root, 'group');
    assert.ok(managed.resolve(arrived.path));
    assert.deepEqual(fs.readFileSync(arrived.path), bytes);
    assert.equal(arrived.name, saved.records[0].name);
    assert.equal(managed.resolve(JSON.parse(messages[2].metadata).attachments[0].path), null);
    const response = await fetch(h.home.baseUrl + '/api/group/attachment?' + new URLSearchParams({ path: arrived.path }),
      { headers: { Authorization: `Bearer ${h.home.token}` } });
    assert.equal(response.status, 200); assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes);
  });
  await t.test('重送只一份，搬完 A 历史和搜索不再有，会议仍在', async () => {
    await groups(h).run();
    assert.equal(history(h.home).length, 3, '送两遍 B 里只一份');
    assert.equal(history(h.peer).length, 0);
    assert.equal(h.peer.ctx.store.db.prepare('SELECT * FROM messages WHERE id = ?').get(meeting).content, '不搬的会议');
    assert.equal(h.peer.ctx.store.db.prepare('SELECT COUNT(*) n FROM group_moved_messages').get().n, 2);
    const bSearch = await h.home.request('GET', '/api/messages/search?q=' + encodeURIComponent('旧家较早'));
    assert.equal(bSearch.status, 200, JSON.stringify(bSearch.body));
    const aSearch = await h.peer.request('GET', '/api/messages/search?q=' + encodeURIComponent('旧家较早'));
    assert.equal(aSearch.status, 200, JSON.stringify(aSearch.body));
    assert.ok(JSON.stringify(bSearch.body).includes('旧家较早'));
    assert.ok(!JSON.stringify(aSearch.body).includes('旧家较早'));
  });
  await t.test('搬入不实时推送、不再次归档，空群不再发 B 请求', async () => {
    assert.deepEqual(frames, [], '搬入一条都不推');
    const archive = path.join(h.home.root, 'archive.jsonl');
    assert.ok(!fs.existsSync(archive) || !fs.readFileSync(archive, 'utf8').includes('旧家较早'));
    const start = h.calls.length;
    await groups(h).run();
    assert.ok(h.calls.slice(start).every(call => call[0] === 'local'));
  });
});

test('附件读不了延期这一条、下一趟继续；新群消息并行仍照常推送', async t => {
  const h = await family(t);
  const saved = new DmAttachments(h.peer.root, 'group').save([{ name: '延后.txt', type: 'text/plain', data: Buffer.from('字节').toString('base64') }]);
  group(h.peer, '带延后附件', '2026-01-01T00:00:00.000Z', { attachments: saved.records });
  group(h.peer, '另一条可以先到', '2026-01-02T00:00:00.000Z');
  const original = fs.readFileSync;
  let denied = true;
  t.mock.method(fs, 'readFileSync', function(file, ...args) {
    if (denied && file === saved.records[0].path) throw Object.assign(new Error('busy'), { code: 'EACCES' });
    return original.call(this, file, ...args);
  });
  const frames = [];
  h.home.ctx.hub.addClient({ write: line => frames.push(JSON.parse(line.slice(6))) });
  const send = h.move.request;
  let said = false;
  h.move.request = async (id, method, route, body) => {
    if (route === '/api/home-move/group/import' && !said) {
      said = true;
      const response = await h.home.request('POST', '/api/group/chat', { message: '搬到一半新说的', sender: 'human' });
      assert.equal(response.status, 200);
    }
    return send(id, method, route, body);
  };
  await assert.rejects(groups(h).run(), { code: 'EACCES' });
  assert.equal(history(h.peer).length, 2);
  assert.equal(history(h.home).filter(row => row.content === '另一条可以先到').length, 1);
  assert.deepEqual(frames.filter(frame => frame.type === 'message').map(frame => frame.content), ['搬到一半新说的']);
  denied = false;
  await groups(h).run();
  assert.equal(history(h.peer).length, 0);
  assert.equal(history(h.home).length, 3);
  assert.equal(history(h.home)[0].content, '带延后附件');
});
