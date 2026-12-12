'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const HomeQueue = require('../src/lib/HomeQueue');
const perms = require('./permission-fixture');

function directory(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'home-queue-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function dm(overrides = {}) {
  return {
    id: 'pending-1', kind: 'dm', dmId: 'dm-1', sender: 'human', content: 'hello',
    windowId: 'side', target: 'mouse-a-s12345678', queuedAt: '2026-10-27T00:00:00.000Z',
    ...overrides,
  };
}

test('an upgrade-era pending file loads without rewrite and keeps its window address receipt', t => {
  const dir = directory(t);
  const file = path.join(dir, 'home-pending.json');
  const raw = JSON.stringify({ pending: [dm()], receipts: [] });
  fs.writeFileSync(file, raw);

  const queue = new HomeQueue(dir);
  assert.equal(fs.readFileSync(file, 'utf8'), raw);
  assert.equal(queue.pending('side')[0].target, 'mouse-a-s12345678');
  queue.started(['pending-1']);
  assert.deepEqual(queue.receipts(), [{
    target: 'mouse-a-s12345678', dmId: 'dm-1', status: 'delivered', acked: false,
  }]);
});

test('retarget changes only the window address while a new DM receipt keeps the server mouse target', t => {
  const queue = new HomeQueue(directory(t));
  queue.enqueue([dm({ receiptTarget: 'mouse-a' })]);
  assert.equal(queue.retarget('pending-1', 'recent-side', 'mouse-a-s87654321'), true);
  const pending = queue.pending('recent-side')[0];
  assert.equal(pending.target, 'mouse-a-s87654321');
  assert.equal(pending.receiptTarget, 'mouse-a');
  queue.started(['pending-1']);
  assert.deepEqual(queue.receipts(), [{
    target: 'mouse-a', dmId: 'dm-1', status: 'delivered', acked: false,
  }]);
});

test('follow moves the window rows still on its old address, and every receipt naming that address', t => {
  const queue = new HomeQueue(directory(t));
  queue.enqueue([
    dm({ id: 'own', windowId: 'main', target: 'mouse-a' }),
    dm({ id: 'own-receipt', dmId: 'dm-2', windowId: 'main', target: 'mouse-a', receiptTarget: 'mouse-home' }),
    { id: 'own-group', kind: 'group', content: 'g', windowId: 'main', target: 'mouse-a',
      queuedAt: '2026-10-27T00:00:00.000Z' },
    dm({ id: 'stale', dmId: 'dm-3', windowId: 'main', target: 'mouse-older' }),
    dm({ id: 'parked', dmId: 'dm-4', windowId: 'main', target: 'mouse-a', diverting: true }),
    dm({ id: 'other', dmId: 'dm-5', windowId: 'other', target: 'mouse-a' }),
    dm({ id: 'diverted', dmId: 'dm-6', windowId: 'side', target: 'mouse-a-s1', receiptTarget: 'mouse-a' }),
    dm({ id: 'sent', dmId: 'dm-7', windowId: 'main', target: 'mouse-a' }),
    dm({ id: 'sent-acked', dmId: 'dm-8', windowId: 'main', target: 'mouse-a' }),
    dm({ id: 'sent-elsewhere', dmId: 'dm-9', windowId: 'side', target: 'mouse-c' }),
  ]);
  queue.started(['sent', 'sent-acked', 'sent-elsewhere']);
  queue.acknowledged({ target: 'mouse-a', dmId: 'dm-8' });
  const before = Object.fromEntries(structuredClone(queue.state.pending).map(row => [row.id, row]));
  const receiptsBefore = structuredClone(queue.state.receipts);
  const untouched = fs.readFileSync(queue.file, 'utf8');
  queue.follow([{ windowId: 'main', from: 'mouse-nowhere', to: 'mouse-b' }]);
  queue.follow([]);
  assert.equal(fs.readFileSync(queue.file, 'utf8'), untouched, 'nothing to move writes nothing');

  queue.follow([{ windowId: 'main', from: 'mouse-a', to: 'mouse-b' }]);
  const saved = JSON.parse(fs.readFileSync(queue.file, 'utf8'));
  const onDisk = Object.fromEntries(saved.pending.map(row => [row.id, row]));
  assert.deepEqual(onDisk.own, { ...before.own, target: 'mouse-b' });
  assert.deepEqual(onDisk['own-receipt'], { ...before['own-receipt'], target: 'mouse-b' });
  assert.deepEqual(onDisk['own-group'], { ...before['own-group'], target: 'mouse-b' });
  assert.deepEqual([onDisk.stale, onDisk.parked, onDisk.other], [before.stale, before.parked, before.other]);
  assert.deepEqual(onDisk.diverted, { ...before.diverted, receiptTarget: 'mouse-b' });
  assert.deepEqual(saved.receipts, [
    { ...receiptsBefore[0], target: 'mouse-b' },
    { ...receiptsBefore[1], target: 'mouse-b' },
    receiptsBefore[2],
  ]);
  assert.deepEqual(receiptsBefore.map(row => [row.dmId, row.target, row.acked]),
    [['dm-7', 'mouse-a', false], ['dm-8', 'mouse-a', true], ['dm-9', 'mouse-c', false]]);
  queue.started(['own', 'own-receipt']);
  assert.deepEqual(queue.receipts().map(row => [row.dmId, row.target]),
    [['dm-7', 'mouse-b'], ['dm-9', 'mouse-c'], ['dm-1', 'mouse-b'], ['dm-2', 'mouse-home']]);
});

test('follow takes one claim at once: a new address that was another window old address is not moved again', t => {
  const renames = [{ windowId: 'main', from: 'mouse-a', to: 'mouse-b' }, { windowId: 'side', from: 'mouse-b', to: 'mouse-c' }];
  const rows = [
    dm({ id: 'main-row', dmId: 'dm-1', windowId: 'main', target: 'mouse-a', receiptTarget: 'mouse-a' }),
    dm({ id: 'side-row', dmId: 'dm-2', windowId: 'side', target: 'mouse-b', receiptTarget: 'mouse-b' }),
    dm({ id: 'diverted', dmId: 'dm-3', windowId: 'side', target: 'mouse-b', receiptTarget: 'mouse-a' }),
    dm({ id: 'main-sent', dmId: 'dm-4', windowId: 'main', target: 'mouse-a' }),
    dm({ id: 'side-sent', dmId: 'dm-5', windowId: 'side', target: 'mouse-b' }),
  ];
  const results = [renames, renames.slice().reverse()].map(order => {
    const queue = new HomeQueue(directory(t));
    queue.enqueue(rows);
    queue.started(['main-sent', 'side-sent']);
    queue.follow(order);
    const saved = JSON.parse(fs.readFileSync(queue.file, 'utf8'));
    return {
      pending: saved.pending.map(row => [row.id, row.target, row.receiptTarget]),
      receipts: saved.receipts.map(row => [row.dmId, row.target]),
    };
  });
  assert.deepEqual(results[0], {
    pending: [['main-row', 'mouse-b', 'mouse-b'], ['side-row', 'mouse-c', 'mouse-c'], ['diverted', 'mouse-c', 'mouse-b']],
    receipts: [['dm-4', 'mouse-b'], ['dm-5', 'mouse-c']],
  });
  assert.deepEqual(results[1], results[0], 'the order the renames come in does not matter');
});

test('a delivery accepted after its address was renamed still counts toward handoff coverage', t => {
  const queue = new HomeQueue(directory(t));
  const scope = '1'.repeat(32);
  queue.enqueue([dm({ id: 'in-flight', windowId: 'main', target: 'mouse-a', receiptTarget: 'mouse-a',
    homeMessageId: 7, homeScope: scope })]);
  const batch = queue.pending('main');
  queue.started(['in-flight']);
  queue.follow([{ windowId: 'main', from: 'mouse-a', to: 'mouse-b' }]);
  queue.accepted(batch);
  assert.deepEqual(queue.coverage('main', 'mouse-b', scope), { sinceId: 7 });
  assert.deepEqual(queue.receipts(), [{ target: 'mouse-b', dmId: 'dm-1', status: 'delivered', acked: false }]);
});


// ── 坏掉的 home-pending.json：改名留档、照起、日志一行 ──────────────
function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function archivist() {
  const lines = [];
  return { lines, say: (level, text) => lines.push({ level, text }) };
}

function archivedNames(dir) {
  return fs.readdirSync(dir).filter((name) => name.startsWith('home-pending.json.unreadable-'));
}

const BROKEN_QUEUES = [
  ['unparsable JSON', '{', 'invalid-json', '数不出几条'],
  ['zero bytes', '', 'invalid-json', '数不出几条'],
  ['half a document', '{"pending":[', 'invalid-json', '数不出几条'],
  ['JSON null', 'null', 'wrong-shape', '数不出几条'],
  ['a JSON array', '[]', 'wrong-shape', '数不出几条'],
  ['a JSON number', '42', 'wrong-shape', '数不出几条'],
  ['a JSON string', '"home-pending.json"', 'wrong-shape', '数不出几条'],
  ['JSON true', 'true', 'wrong-shape', '数不出几条'],
  ['the right JSON, the wrong shape', JSON.stringify({
    pending: [dm(), dm({ id: 'pending-2' })], receipts: 'not-an-array',
  }), 'wrong-shape', '2 条'],
];

for (const [name, body, kind, count] of BROKEN_QUEUES) {
  test(`a queue file that cannot be read is archived and the queue starts empty: ${name}`, (t) => {
    const dir = directory(t);
    const file = path.join(dir, 'home-pending.json');
    fs.writeFileSync(file, body);
    const before = sha256(file);
    const { lines, say } = archivist();

    const queue = new HomeQueue(dir, { say });
    assert.deepEqual(queue.pending('side'), []);
    const archived = archivedNames(dir);
    assert.equal(archived.length, 1, 'exactly one archive was left behind');
    assert.equal(path.dirname(path.join(dir, archived[0])), dir, 'the archive stays in place');
    const kept = path.join(dir, archived[0]);
    assert.equal(sha256(kept), before, 'the archived bytes are the original bytes');
    assert.match(archived[0], /^home-pending\.json\.unreadable-\d+(-\d+)?$/, 'no colon, no path');
    assert.equal(lines.length, 1);
    assert.equal(lines[0].level, 'error');
    assert.match(lines[0].text, new RegExp(kind));
    assert.match(lines[0].text, new RegExp(` ${archived[0].replaceAll('.', '\\.')}`));
    assert.match(lines[0].text, new RegExp(count));
    assert.match(lines[0].text, /不会再自动投递/);

    queue.enqueue([dm({ id: 'after-archive' })]);
    const reread = new HomeQueue(dir);
    assert.deepEqual(reread.pending('side').map(item => item.id), ['after-archive'],
      'a new queue file can be written next to the archive');
  });
}

test('a queue file that is not a regular file is archived by name, not followed', (t) => {
  const dir = directory(t);
  const file = path.join(dir, 'home-pending.json');
  fs.mkdirSync(file);
  const { lines, say } = archivist();

  const queue = new HomeQueue(dir, { say });
  assert.deepEqual(queue.pending('side'), []);
  const archived = archivedNames(dir);
  assert.equal(archived.length, 1);
  assert.equal(fs.lstatSync(path.join(dir, archived[0])).isDirectory(), true, 'the name itself moved');
  assert.match(lines[0].text, /not-a-regular-file/);
  assert.match(lines[0].text, /数不出几条/);
  queue.enqueue([dm({ id: 'after-directory' })]);
  assert.deepEqual(new HomeQueue(dir).pending('side').map(item => item.id), ['after-directory']);
});

test('a queue file that moved on: a symlink is archived as the link, the target stays', (t) => {
  const dir = directory(t);
  const target = path.join(dir, 'elsewhere.json');
  fs.writeFileSync(target, JSON.stringify({ pending: [dm()], receipts: [] }));
  const file = path.join(dir, 'home-pending.json');
  fs.symlinkSync(target, file);

  const queue = new HomeQueue(dir);
  assert.deepEqual(queue.pending('side'), []);
  assert.equal(fs.existsSync(target), true, 'the link target was not touched');
  assert.equal(fs.readFileSync(target, 'utf8'), JSON.stringify({ pending: [dm()], receipts: [] }));
  assert.equal(fs.lstatSync(path.join(dir, archivedNames(dir)[0])).isSymbolicLink(), true);
});

test('the archive name never overwrites an earlier archive', (t) => {
  const dir = directory(t);
  const file = path.join(dir, 'home-pending.json');
  fs.writeFileSync(file, '{');
  const fixed = 1700000000000;
  const realNow = Date.now;
  Date.now = () => fixed;
  try {
    fs.writeFileSync(`${file}.unreadable-${fixed}`, 'older archive');
    new HomeQueue(dir);
  } finally {
    Date.now = realNow;
  }
  assert.equal(fs.readFileSync(`${file}.unreadable-${fixed}`, 'utf8'), 'older archive',
    'the earlier archive is untouched');
  assert.equal(fs.existsSync(`${file}.unreadable-${fixed}-1`), true, 'the new one took another name');
});

test('an archive name already held by a dangling symlink is not renamed over', (t) => {
  const dir = directory(t);
  const file = path.join(dir, 'home-pending.json');
  fs.writeFileSync(file, '{');
  const fixed = 1700000000000;
  const realNow = Date.now;
  Date.now = () => fixed;
  const dangling = `${file}.unreadable-${fixed}`;
  fs.symlinkSync(path.join(dir, 'gone.json'), dangling);
  try {
    new HomeQueue(dir);
  } finally {
    Date.now = realNow;
  }
  assert.equal(fs.lstatSync(dangling).isSymbolicLink(), true,
    'the link keeps the name even though its target is gone');
  assert.equal(fs.existsSync(`${dangling}-1`), true, 'the archive took another name');
  assert.equal(fs.readFileSync(`${dangling}-1`, 'utf8'), '{', 'the queue bytes went to the new name');
});

test('a directory that cannot be listed is a failure to move, never a free name', (t) => {
  const dir = directory(t);
  const file = path.join(dir, 'home-pending.json');
  fs.writeFileSync(file, '{');
  const fixed = 1700000000000;
  const realNow = Date.now;
  Date.now = () => fixed;
  const older = `${file}.unreadable-${fixed}`;
  fs.writeFileSync(older, 'older archive');
  const queueSha = sha256(file);
  let caught;
  perms.restrict(dir, 0o300);
  try {
    new HomeQueue(dir);
  } catch (error) {
    caught = error;
  } finally {
    perms.allow(dir, 0o700);
    Date.now = realNow;
  }
  // Windows 的 ACL 一起管：目录不给读，连已知文件名都读不到，走的是「读不了
  // ⇒ 起不来」那支（C-008）；POSIX 上读得到、只是列不出目录，走列目录那支。
  // 两支都是拒起、两份文件都不动。
  const refusal = process.platform === 'win32'
    ? /^home_queue_unreadable (EACCES|EPERM)$/
    : /^home_queue_unreadable archive-failed (EACCES|EPERM)$/;
  assert.match(caught?.message || '', refusal,
    'the archive name could not be judged, so it refuses to start');
  assert.doesNotMatch(caught?.message || '', /[\\/]/, '这句话里不带路径');
  assert.equal(fs.readFileSync(older, 'utf8'), 'older archive', 'the older archive keeps its bytes');
  assert.equal(sha256(file), queueSha, 'the queue file did not move either');
});

test('a broken queue in the real bridge path says one line in the logbook, never the messages', (t) => {
  const dir = directory(t);
  const tokenFile = path.join(dir, 'home-token');
  fs.writeFileSync(tokenFile, 'fixture-token');
  const original = 'fixture-original-content-不可写进日志';
  fs.writeFileSync(path.join(dir, 'home-pending.json'), JSON.stringify({
    pending: [dm({ content: original })], receipts: 'not-an-array',
  }));
  const { LogBook } = require('../src/lib/logbook');
  const logbook = new LogBook(dir, { mirror: false });
  const HomeBridge = require('../src/lib/HomeBridge');
  const bridge = new HomeBridge({
    config: { kind: 'relay', tokenFile, group: null },
    manager: { list: () => [], get: () => null },
    directory: dir,
    logbook,
  });
  bridge.destroy();
  logbook.close();

  const lines = fs.readFileSync(path.join(dir, 'server-log.jsonl'), 'utf8').trim().split('\n')
    .map(line => JSON.parse(line));
  const said = lines.filter(line => line.level === 'error' && /home-pending\.json\.unreadable-/.test(line.text));
  assert.equal(said.length, 1);
  assert.match(said[0].text, /wrong-shape/);
  assert.match(said[0].text, /1 条待递/);
  assert.equal(lines.some(line => line.text.includes(original)), false,
    'the queued messages themselves never reach the log');
  assert.equal(archivedNames(dir).length, 1);
});

test('a broken queue that cannot be moved keeps refusing to start and touches nothing', (t) => {
  const dir = directory(t);
  const file = path.join(dir, 'home-pending.json');
  fs.writeFileSync(file, '{"pending":[');
  const before = sha256(file);
  const { lines, say } = archivist();
  perms.restrict(dir, 0o555);
  try {
    assert.throws(() => new HomeQueue(dir, { say }), (error) => {
      assert.match(error.message, /^home_queue_unreadable archive-failed (EACCES|EPERM)$/);
      return true;
    });
  } finally {
    perms.allow(dir, 0o700);
  }
  assert.equal(sha256(file), before, 'the original file is byte for byte the same');
  assert.deepEqual(archivedNames(dir), [], 'no archive was left half-made');
  assert.deepEqual(lines, [], 'nothing claims the queue was archived');
  assert.equal(fs.readdirSync(dir).join(','), 'home-pending.json');
});

test('an unreadable queue file refuses to start with the system error code only', (t) => {
  const dir = directory(t);
  const file = path.join(dir, 'home-pending.json');
  fs.writeFileSync(file, JSON.stringify({ pending: [], receipts: [] }));
  perms.restrict(file, 0o000);
  try {
    assert.throws(() => new HomeQueue(dir), (error) => {
      assert.match(error.message, /^home_queue_unreadable (EACCES|EPERM)$/);
      assert.equal(error.message.includes(dir), false, 'no data directory path');
      assert.equal(error.message.includes(dir.replaceAll('/', '\\')), false, 'no Windows separator either');
      return true;
    });
  } finally {
    perms.allow(file, 0o600);
  }
  assert.deepEqual(archivedNames(dir), [], 'a readable-looking file is not renamed');
});

test('handoff coverage comes only from accepted receipts, survives ack and restart, and does not reuse another home scope', t => {
  const dir = directory(t), scope = '1'.repeat(32);
  const queue = new HomeQueue(dir);
  const batch = [dm({ homeMessageId: 10, homeScope: scope })];
  queue.enqueue(batch);
  assert.deepEqual(queue.coverage('side', 'mouse-a-s12345678', scope), { sinceId: 0 });
  queue.started(['pending-1']);
  assert.deepEqual(queue.coverage('side', 'mouse-a-s12345678', scope), { sinceId: 0 });
  queue.accepted(batch);
  assert.deepEqual(queue.coverage('side', 'mouse-a-s12345678', scope), { sinceId: 10 });
  const receipt = queue.receipts()[0];
  assert.deepEqual(receipt, { target: 'mouse-a-s12345678', dmId: 'dm-1', status: 'delivered', acked: false });
  queue.acknowledged(receipt);
  const reopened = new HomeQueue(dir);
  assert.deepEqual(reopened.coverage('side', 'mouse-a-s12345678', scope), { sinceId: 10 });
  assert.deepEqual(reopened.coverage('another-main', 'another-target', scope), { sinceId: 0 });
  assert.deepEqual(reopened.coverage('side', 'mouse-a-s12345678', '2'.repeat(32)), { sinceId: 0 });
  reopened.enqueue([dm({ id: 'later-queued', dmId: 'dm-2', homeMessageId: 20, homeScope: scope })]);
  assert.deepEqual(reopened.coverage('side', 'mouse-a-s12345678', scope), { sinceId: 10 });
  reopened.started(['later-queued']);
  assert.deepEqual(reopened.coverage('side', 'mouse-a-s12345678', scope), { sinceId: 10 });
});

test('accepted receipts from a home without row ids freeze their original UUID and target rather than a later queued message', t => {
  const queue = new HomeQueue(directory(t));
  queue.enqueue([dm()]);
  queue.started(['pending-1']);
  queue.acknowledged(queue.receipts()[0]);
  assert.deepEqual(queue.coverage('side', 'mouse-a-s12345678', '1'.repeat(32)), { sinceId: 0 });
  queue.accepted([dm()]);
  queue.enqueue([dm({ id: 'later-pending', dmId: 'dm-later', homeMessageId: 100, homeScope: '1'.repeat(32) })]);
  assert.deepEqual(queue.coverage('side', 'mouse-a-s12345678', '1'.repeat(32)),
    { sinceId: 0, homeDmId: 'dm-1', windowId: 'mouse-a-s12345678' });
});
