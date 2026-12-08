'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setImmediate: afterWrite } = require('node:timers/promises');
const { open } = require('../src/db');
const MemoryLibrary = require('../src/lib/memory-library');
const archiveLocality = require('../src/lib/archive-locality');
const { replaceWithHeader } = require('../src/lib/handoff-file');
const finishHandoffEntries = require('../src/lib/handoff-memory-entries');

const scope = { workspaceId: 'desk', partition: '' };
const quote = '黄铜罗盘和纸灯笼都放回了柜子。';
const first = { title: '罗盘归位', content: '我们出发前找回了黄铜罗盘。她把它放回柜子的第二格。',
  quote, triggers: ['黄铜罗盘', '木柜罗盘'], aliases: ['指北仪器', '归位罗盘'] };
const second = { title: '纸灯收好', content: '她把折好的纸灯笼用布袋包住。灯笼以后可以拿去湖边。',
  quote, triggers: ['纸灯笼', '湖边提灯'], aliases: ['折纸夜灯', '袋装灯笼'] };
const json = value => `\x60\x60\x60json\n${JSON.stringify(value)}\n\x60\x60\x60`;

function fixture(t, { homeKind = null, siblings = [], compactKind, memory, archiveRows } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'handoff-memory-'));
  const store = open(path.join(dir, 'fixture.sqlite'));
  t.after(() => { store.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const logs = [];
  const config = { id: 'main', workspace: 'desk', transport: 'local', ...(compactKind ? { compactKind } : {}),
    ...(memory ? { memory } : {}),
    ...(homeKind ? {
    homeIdentity: { id: 'fixture', aliases: [] },
  } : {}) };
  const rows = archiveRows || [{ speaker: '她', content: quote }];
  const library = new MemoryLibrary({ store, archive: {
    exportFor(query) { assert.deepEqual(query, { workspace: 'desk' }); return rows; },
  } });
  const manager = { list: () => [config, ...siblings], _say: (_level, text) => logs.push(text),
    deps: { archiveLocality, homeKind, getMemory: () => library, getHomeBridge: () => null } };
  const file = path.join(dir, 'entries.md');
  function start(body, { header = true, switched = true, none = false } = {}) {
    if (none) { finishHandoffEntries(manager, config, fs, null, switched); return; }
    fs.writeFileSync(file, body);
    if (header) replaceWithHeader(fs, file, body, { sessionNumber: 1, startedAt: Date.now(), endedAt: Date.now(), recordPath: 'fixture.jsonl' });
    finishHandoffEntries(manager, config, fs, file, switched);
  }
  function codes() { return logs.map(line => line.split(' code=')[1]); }
  return { dir, manager, library, file, logs, start, codes, rows: () => library.list(scope), archiveRows: rows };
}

test('successful deferred write accepts two entries through the real hand gate', async t => {
  const h = fixture(t);
  h.start(json([first, second]));
  assert.deepEqual(h.rows(), [], 'the switch caller returns without waiting for the library');
  await afterWrite();
  assert.deepEqual(h.rows().map(row => [row.title, row.source, row.status, row.quoteChecked]).sort(),
    [[first.title, 'hand', 'current', true], [second.title, 'hand', 'current', true]].sort());
  assert.deepEqual(h.codes(), []);
  h.start(json([first, second]));
  await afterWrite();
  assert.equal(h.rows().length, 2, 'identical entries are skipped');
  assert.deepEqual(h.codes(), []);
  assert.ok(fs.existsSync(h.file), 'a successfully consumed file is kept');
});

for (const [label, body, code, header] of [
  ['empty array', json([]), null, true],
  ['not an array', json({ entries: [first] }), 'invalid_entries', true],
  ['invalid first JSON block (even if a valid one follows)', `\x60\x60\x60json\n[oops\n\x60\x60\x60\n${json([first])}`, 'invalid_entries', true],
  ['more than five entries', json(Array(6).fill(first)), 'too_many_entries', true],
  ['unrecognized handoff header', json([first]), 'invalid_header', false],
]) {
  test(`${label}: do not write the file's entries`, async t => {
    const h = fixture(t);
    const write = t.mock.method(h.library, 'write', () => assert.fail('invalid file must not reach write'));
    h.start(body, { header });
    await afterWrite();
    assert.equal(write.mock.callCount(), 0);
    assert.deepEqual(h.rows(), []);
    assert.deepEqual(h.codes(), code ? [code] : []);
    assert.ok(fs.existsSync(h.file));
  });
}

test('missing quote, unverifiable quote, and valid quote are handled independently without logging content', async t => {
  const h = fixture(t);
  const invalidQuote = '这句绝没有在原话库出现';
  const privateBody = '条目内容不能进入日志，哪怕它没被采用。';
  const privateTrigger = '错误夹具关键词';
  h.start(json([{ ...first, quote: undefined, content: privateBody, triggers: [privateTrigger] },
    { ...first, quote: invalidQuote }, second]));
  await afterWrite();
  assert.deepEqual(h.rows().map(row => row.title), [second.title]);
  assert.deepEqual(h.codes(), ['quote_required 第1条', 'quote_not_found 第2条']);
  const logged = h.logs.join('\n');
  for (const privateText of [invalidQuote, privateBody, privateTrigger, first.content, quote]) assert.equal(logged.includes(privateText), false);
});

test('library rejected rows are dropped without changing the one already kept', async t => {
  const h = fixture(t);
  h.start(json([first]));
  await afterWrite();
  h.start(json([
    { ...first, content: first.content.replace('第二格', '第三格') },
    { ...second, triggers: [], aliases: [] },
    { ...second, aliases: Array.from({ length: 21 }, (_, i) => `唯一别名${i}`) },
  ]));
  await afterWrite();
  assert.deepEqual(h.rows().map(row => row.title), [first.title]);
  assert.deepEqual(h.codes(), ['similar 第1条', 'not_callable 第2条', 'too_many_keys 第3条']);
});

for (const [code, options] of [['home_unreachable', { homeKind: 'mousecrew' }],
  ['not_local', { siblings: [{ id: 'remote', workspace: 'desk', transport: 'remote' }] }]]) {
  test(`nonlocal memory (${code}) never reaches the local memory write`, async t => {
    const h = fixture(t, options);
    const write = t.mock.method(h.library, 'write', () => assert.fail('forbidden workspace was written'));
    h.start(json([first]));
    await afterWrite();
    assert.equal(write.mock.callCount(), 0);
    assert.deepEqual(h.codes(), [code]);
    assert.ok(fs.existsSync(h.file));
  });
}

for (const code of ['archive_not_ready', 'archive_unavailable', 'word_list_unavailable', 'fixture-private-code']) {
  test(`write failure (${code}) leaves the window success alone and logs only the controlled code`, async t => {
    const h = fixture(t);
    const writer = t.mock.method(h.library, 'write', () => { throw Object.assign(new Error(first.content), { code }); });
    h.start(json([first]));
    assert.equal(writer.mock.callCount(), 0);
    await afterWrite();
    assert.equal(writer.mock.callCount(), 1);
    assert.deepEqual(h.rows(), []);
    assert.deepEqual(h.codes(), [code.startsWith('fixture-') ? 'write_failed' : code]);
    assert.equal(h.logs.join('\n').includes(first.content), false);
  });
}

// —— 换窗时全库重扫触发词（④b）——

function rescanFixture(t, { homeKind = null, siblings = [], compactKind } = {}) {
  const h = fixture(t, { homeKind, siblings, compactKind });
  h.scanned = [];
  h.library.rescanTriggers = (got) => { h.scanned.push(got); return []; };
  return h;
}

test('换窗时重扫一遍：判本机过了，写完条目以后按本工作区扫一次', async (t) => {
  const h = rescanFixture(t);
  h.start(json([first]));
  await afterWrite();
  assert.equal(h.rows().length, 1);
  assert.deepEqual(h.scanned, [scope]);
});

test('条目文件解析不了 / 白卷 / write 抛错：重扫照跑', async (t) => {
  for (const [label, body, mock] of [
    ['解析不了', `\x60\x60\x60json\n[oops\n\x60\x60\x60`, null],
    ['白卷', json([]), null],
    ['write 抛错', json([first]), 'throw'],
  ]) {
    const h = rescanFixture(t);
    if (mock === 'throw') t.mock.method(h.library, 'write', () => { throw Object.assign(new Error('x'), { code: 'archive_not_ready' }); });
    h.start(body);
    await afterWrite();
    assert.deepEqual(h.scanned, [scope], label);
  }
});

test('住家或判本机没过：都不扫本机', async (t) => {
  for (const [code, options] of [['home_unreachable', { homeKind: 'mousecrew' }],
    ['not_local', { siblings: [{ id: 'remote', workspace: 'desk', transport: 'remote' }] }]]) {
    const h = rescanFixture(t, options);
    h.start(json([first]));
    await afterWrite();
    assert.deepEqual(h.codes(), [code], code);
    assert.deepEqual(h.scanned, [], code);
  }
});

test('重扫抛错：换窗和条目写入照样成、记一行 warn code=rescan_failed', async (t) => {
  const h = rescanFixture(t);
  h.library.rescanTriggers = () => { throw Object.assign(new Error('x'), { code: 'archive_unavailable' }); };
  h.start(json([first]));
  await afterWrite();
  assert.equal(h.rows().length, 1, '条目照写');
  assert.deepEqual(h.codes(), ['rescan_failed']);
});

test('每条被降的条目记一行 info，日志里没有触发词和正文', async (t) => {
  const h = rescanFixture(t);
  h.library.rescanTriggers = () => [{ entryId: 7, demoted: 2 }, { entryId: 9, demoted: 1 }];
  h.start(json([first]));
  await afterWrite();
  const lines = h.logs.filter((line) => line.includes('entry='));
  assert.deepEqual(lines, ['触发词降成别名：entry=7 demoted=2', '触发词降成别名：entry=9 demoted=1']);
  const text = h.logs.join('\n');
  assert.equal(text.includes(first.triggers[0]), false, '日志里没有触发词');
  assert.equal(text.includes(first.content), false, '日志里没有正文');
});

// —— C-001 ①：没有条目文件也扫（陪伴、工作+陪伴），工作模式 / 认不出模式不扫 ——

test('陪伴窗口换窗成功、条目文件没生成：不写条目，照样判本机、扫一次', async (t) => {
  const h = rescanFixture(t, { compactKind: 'companion' });
  const write = t.mock.method(h.library, 'write', () => assert.fail('没有条目文件不该调 write'));
  h.start('', { none: true });
  await afterWrite();
  assert.equal(write.mock.callCount(), 0);
  assert.deepEqual(h.scanned, [scope]);
  assert.deepEqual(h.codes(), []);
});

test('工作+陪伴窗口同样照扫', async (t) => {
  const h = rescanFixture(t, { compactKind: 'work-companion' });
  h.start('', { none: true });
  await afterWrite();
  assert.deepEqual(h.scanned, [scope]);
});

test('工作模式窗口没有条目那一份：不扫', async (t) => {
  const h = rescanFixture(t, { compactKind: 'work' });
  h.start('', { none: true });
  await afterWrite();
  assert.deepEqual(h.scanned, []);
});

test('认不出模式：不扫、不抛', async (t) => {
  const h = rescanFixture(t, { compactKind: 'nonsense' });
  h.start('', { none: true });
  await afterWrite();
  assert.deepEqual(h.scanned, []);
  assert.deepEqual(h.codes(), []);
});

test('换窗没成功、条目文件也没有：不扫、不抛', async (t) => {
  const h = rescanFixture(t, { compactKind: 'companion' });
  h.start('', { none: true, switched: false });
  await afterWrite();
  assert.deepEqual(h.scanned, []);
  assert.deepEqual(h.codes(), []);
});

test('换窗条目带加成字段照收；连线目标不在本工作区的只丢那条，日志说哪一条没连上', async t => {
  const h = fixture(t);
  h.start(json([first]));
  await afterWrite();
  const [kept] = h.rows();
  h.start(json([{ ...second, topics: [' 灯笼 '], valence: 0.6, arousal: 0.2, tension: 0.1, confidence: 0.9,
    links: [{ to: kept.id, label: ' 柜子 ', why: '同一格' }, { to: 9999, why: '不在了' }] }]));
  await afterWrite();
  const entry = h.rows().find(row => row.title === second.title);
  assert.deepEqual(entry.topics, ['灯笼']);
  assert.deepEqual(entry.links, [{ to: kept.id, label: '柜子', why: '同一格' }]);
  assert.equal(entry.valence, 0.6);
  assert.equal(entry.confidence, 0.9);
  assert.deepEqual(h.logs.filter(line => line.includes('没连上')),
    [`换窗记忆条目的连线没连上 entry=#${entry.id} to=#9999`]);
});

test('换窗条目加成字段不合规：整条拒、码 invalid_bonus 带第几条，别的条目照写', async t => {
  const h = fixture(t);
  h.start(json([first, { ...second, links: [{ to: 1, why: ' ' }] }]));
  await afterWrite();
  assert.deepEqual(h.rows().map(row => row.title), [first.title]);
  assert.deepEqual(h.codes(), ['invalid_bonus 第2条']);
});

// 关着记忆库的时候，预写时开关开着的也不入库、触发词也不重扫。
test('记忆库关着：写好的那一份也不入库、不重扫触发词', async t => {
  const h = fixture(t, { compactKind: 'companion', memory: { library: false, recall: true } });
  let wrote = 0;
  let scanned = 0;
  h.manager.deps.getMemory = () => ({
    write() { wrote += 1; return []; },
    rescanTriggers() { scanned += 1; return []; },
  });
  h.start(json([first]));
  await afterWrite();
  assert.equal(wrote, 0);
  assert.equal(scanned, 0);
  assert.deepEqual(h.rows(), []);
});

test('记忆库开着：同一份照旧入库、照旧重扫', async t => {
  const h = fixture(t, { compactKind: 'companion' });
  h.start(json([first]));
  await afterWrite();
  assert.deepEqual(h.rows().map(row => row.title), [first.title]);
});

// —— 库关着换窗，库里既有的条目一条不动 ——
// 用的是「这批原话足够把它降下来」的触发词；对照组证明它真会被降。

const demotable = {
  title: '琥珀提灯', content: '她把琥珀提灯挂在船头，夜里一路亮着，回到码头才取下来。',
  quote, triggers: ['琥珀提灯', '湖边提灯'],
};

function demotingChat() {
  return Array.from({ length: 3100 }, (_, index) => ({ speaker: '她',
    content: index < 40 ? `第${index}次提到琥珀提灯` : `那天说的第${index}句闲话` }));
}

function seedDemotable(t, options) {
  const h = fixture(t, options);
  h.library.write(scope, [demotable], { source: 'hand' });
  h.archiveRows.push(...demotingChat());
  return h;
}

const keysOf = rows => rows.map(({ id, content, triggers, aliases, antiTriggers }) =>
  ({ id, content, triggers, aliases, antiTriggers }));

test('对照组：这批原话真会把既有条目那个触发词降成别名', async t => {
  const h = seedDemotable(t, {});
  const [seeded] = h.rows();
  assert.deepEqual([[...seeded.triggers].sort(), seeded.aliases],
    [['湖边提灯', '琥珀提灯'].sort(), []]);
  assert.deepEqual(h.library.rescanTriggers(scope), [{ entryId: seeded.id, demoted: 1 }]);
  const [after] = h.rows();
  assert.deepEqual([after.triggers, after.aliases], [['湖边提灯'], ['琥珀提灯']]);
});

for (const [compactKind, label, withEntriesFile] of [
  ['companion', '纯陪伴', true], ['work-companion', '工作+陪伴', false],
]) {
  test(`记忆库关着：${label}换窗后既有条目的条数、正文、钥匙都没动，触发词没被降`, async t => {
    const h = seedDemotable(t, { compactKind, memory: { library: false, recall: true } });
    const rescan = t.mock.method(h.library, 'rescanTriggers');
    const before = keysOf(h.rows());
    assert.equal(before.length, 1);
    assert.deepEqual([...before[0].triggers].sort(), ['湖边提灯', '琥珀提灯'].sort());
    h.start(withEntriesFile
      ? json([{ title: '船头的灯', content: '她把琥珀提灯留在了船上。', quote, triggers: ['船头提灯'] }])
      : '', { none: !withEntriesFile });
    await afterWrite();
    assert.equal(rescan.mock.callCount(), 0, '库关着不重扫');
    assert.deepEqual(keysOf(h.rows()), before);
    assert.deepEqual(h.logs, []);
  });
}
