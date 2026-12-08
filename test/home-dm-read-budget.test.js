'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { connected, seed } = require('./linked-history-fixture.cjs');
const { ready } = require('./message-search-fixture.cjs');
const budgetRig = require('./linked-history-budget.cjs');

const LIMIT = 20;
const HISTORY = '/api/agent/member-window/history?';

async function pages(h, expected, mode, rig, aroundPage, scale, position) {
  const center = Math.floor(expected.length / 2), ids = expected.map(row => row.id), records = [];
  let cursor = mode === 'after' ? aroundPage.newer : null;
  let boundary = mode === 'after' ? ids.indexOf(aroundPage.messages.at(-1).id) + 1 : ids.length;
  let first;
  for (let index = 0; index < 4; index++) {
    const query = mode === 'search' ? { q: 'needle', window: 'member-window' } : { limit: String(LIMIT) };
    if (mode === 'around' && index === 0) query.around = String(ids[center]);
    else if (cursor !== null) query[mode === 'after' ? 'after' : 'before'] = cursor;
    const measured = await rig.measure(h, () => h.peer.request('GET', (mode === 'search' ? '/api/messages/search?' : HISTORY) + new URLSearchParams(query)));
    const page = measured.result.body;
    assert.equal(measured.result.status, 200, JSON.stringify(page));
    const rows = mode === 'search' ? page.hits : page.messages;
    let wanted;
    if (mode === 'around' && index === 0) {
      wanted = ids.slice(center - LIMIT, center + LIMIT + 1);
      boundary = center - LIMIT;
    } else if (mode === 'after') {
      wanted = ids.slice(boundary, boundary + LIMIT);
      boundary += rows.length;
    } else {
      wanted = ids.slice(Math.max(0, boundary - LIMIT), boundary);
      boundary -= rows.length;
      if (mode === 'search') wanted.reverse();
    }
    assert.deepEqual(rows.map(row => row.id), wanted, `${mode} page ${index}`);
    assert.ok(measured.requests > 0, '真实向家读过');
    assert.ok(measured.rows > 0, '真实SQL行计数有正值');
    if (mode === 'search') assert.ok(measured.workerRows > 0, 'worker真实SQL取回行也计入');
    if (index === 0) first = page;
    cursor = mode === 'search' ? page.more ? page.hits.at(-1).cursor : null : page[mode === 'after' ? 'newer' : 'older'];
    assert.ok(cursor, '本次四页都在中段或最新端，后面仍有可见历史');
    const record = { scale, position, mode, page: index, requests: measured.requests,
      mainRows: measured.mainRows, workerRows: measured.workerRows, rows: measured.rows };
    records.push(record);
  }
  return { first, records };
}

async function layout(t, position, scale) {
  const rig = budgetRig(t);
  const h = await connected(t), count = scale / 2;
  await ready(h.peer.ctx); await ready(h.home.ctx);
  const millis = position === 'head' ? -500 : position === 'middle' ? count * 500 + 100 : count * 1000 + 500;
  const expected = seed(h, count, [millis]);
  assert.equal(expected.length, scale + 1);
  const positive = await rig.measure(h, async () => h.peer.ctx.store.db.prepare('SELECT id FROM messages WHERE channel = ?').all('dm-member-window'));
  assert.equal(positive.mainRows, count + 1, '整窗正对照能真量出全部本机行，不是只量回包');
  assert.equal(positive.workerRows, 0);
  const before = await pages(h, expected, 'before', rig, null, scale, position);
  const around = await pages(h, expected, 'around', rig, null, scale, position);
  const after = await pages(h, expected, 'after', rig, around.first, scale, position);
  const search = await pages(h, expected, 'search', rig, null, scale, position);
  const records = [...before.records, ...around.records, ...after.records, ...search.records];
  assert.equal(records.length, 16);
  for (const record of records) t.diagnostic('C002读量 ' + JSON.stringify(record));
  const plans = [...new Map(rig.plans().map(row => [row.sql, row])).values()];
  assert.ok(plans.some(row => /SELECT id, content, metadata, ts, role FROM messages/.test(row.sql)
    && row.plan.some(line => /SEARCH messages USING (?:COVERING )?INDEX idx_messages_channel/.test(line))));
  assert.ok(plans.some(row => /FROM message_search s/.test(row.sql) && row.plan.some(line => /SEARCH s USING (?:COVERING )?INDEX idx_message_search_channel/.test(line))));
  assert.ok(plans.some(row => row.plan.some(line => /message_search_fts VIRTUAL TABLE INDEX/.test(line))));
  for (const row of plans) t.diagnostic((row.sql === 'SELECT id FROM messages WHERE channel = ?' ? 'C002正对照计划 ' : 'C002实际生产计划 ') + JSON.stringify(row));
  return records;
}

const thousand = new Map();
for (const [position, where] of [['head', '头'], ['middle', '中'], ['tail', '尾']]) {
  test(`C002正常写入排布：本机独有在${where}，1千档四种读口四页`, async t => {
    thousand.set(position, await layout(t, position, 1000));
  });
  test(`C002正常写入排布：本机独有在${where}，1万档四种读口四页，读量不随历史增长`, async t => {
    if (!thousand.has(position)) await t.test('1千档对照', async child => { thousand.set(position, await layout(child, position, 1000)); });
    const small = thousand.get(position);
    assert.ok(small, '同位置1千档对照没跑完，比不了');
    const large = await layout(t, position, 10000);
    for (let index = 0; index < small.length; index++) {
      const label = `${position} ${large[index].mode} page ${large[index].page}`;
      assert.ok(large[index].requests <= small[index].requests + 1, `C002 1万档问家超预算 ${label}: ${large[index].requests} > ${small[index].requests}+1`);
      assert.ok(large[index].rows <= small[index].rows + LIMIT, `C002 1万档查行超预算 ${label}: ${large[index].rows} > ${small[index].rows}+${LIMIT}`);
    }
  });
}

const globalSamples = new Map();

async function globalDeliveryPages(t, rig, scale) {
  const { drain, search } = require('./home-delivered-fixture.cjs');
  const h = await connected(t, { group: true, beforeBridge: old => seed(old, scale, [], { homeQuestions: false }) });
  await ready(h.peer.ctx); await ready(h.home.ctx);
  const expected = seed(h, 0, Array.from({ length: 85 }, (_, index) => -(index + 1) * 1000))
    .filter(row => !row.home).reverse().map(row => row.id);
  const positive = await rig.measure(h, () => h.peer.ctx.store.db.prepare('SELECT id FROM messages WHERE channel = ?').all('dm-member-window'));
  assert.equal(positive.mainRows, scale + 85, '全窗读正对照能读出所有副本，不是只数回包');
  const remotePositive = await rig.measure(h, () => search(h, 'needle', { window: 'member-window' }));
  assert.ok(remotePositive.requests > 0, '同一计数器确实能响家请求');
  await drain(h);
  const records = [];
  let before;
  for (let page = 0; page < 4; page++) {
    const measured = await rig.measure(h, () => search(h, 'needle', before ? { before } : {}));
    assert.deepEqual(measured.result.hits.map(hit => hit.id), expected.slice(page * LIMIT, (page + 1) * LIMIT));
    assert.equal(measured.requests, 0, '补完的行不再逐批问家');
    assert.ok(measured.workerRows > LIMIT, '计到了生产worker真实查行，不只20条回包');
    assert.ok(measured.result.more);
    before = measured.result.hits.at(-1).cursor;
    const record = { scale, page, requests: measured.requests, mainRows: measured.mainRows,
      workerRows: measured.workerRows, rows: measured.rows };
    records.push(record); t.diagnostic('全局读量 ' + JSON.stringify(record));
  }
  const plans = rig.plans().filter(row => row.sql.includes('home_delivered_pairs') && row.sql.includes('ORDER BY s.ts'));
  assert.ok(plans.length, '计划来自测过的同一条生产候选SQL');
  for (const row of plans) {
    assert.ok(row.plan.some(line => /SEARCH d USING (?:COVERING )?INDEX sqlite_autoindex_home_delivered_pairs/.test(line)));
    assert.ok(row.plan.some(line => /SEARCH r USING (?:COVERING )?INDEX sqlite_autoindex_home_delivered_rows/.test(line)));
    assert.equal(row.plan.some(line => /SCAN [dr](?: |$)/.test(line)), false, '送达记录表不整表扫');
    t.diagnostic('全局实际生产计划 ' + JSON.stringify({ owner: row.owner, sql: row.sql, plan: row.plan }));
  }
  return records;
}

for (const scale of [1000, 10000]) test(`全局搜送达补记后：${scale}档首页加三页，生产SQL在LIMIT前按索引排副本，读量只跟页大小有关`, async t => {
  const rig = budgetRig(t);
  const small = scale === 10000 ? globalSamples.get(1000) || await globalDeliveryPages(t, rig, 1000) : null;
  const records = await globalDeliveryPages(t, rig, scale);
  if (small) for (let page = 0; page < 4; page++) {
    assert.ok(records[page].rows <= small[page].rows + LIMIT);
    assert.equal(records[page].requests, small[page].requests);
  }
  globalSamples.set(scale, records);
});
