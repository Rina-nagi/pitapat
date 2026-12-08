const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { KiroCreditLedger } = require('../src/lib/kiro-credit-ledger');
const assertPrivateFile = require('./assert-private-file');

function directory(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kiro-credits-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function runner(credits, turns) {
  let pending = { credits, turns };
  return { takeCredits() { const value = pending; pending = null; return value; } };
}

const at = (day, hour = 12) => new Date(2026, 10, day, hour, 0, 0).getTime();

test('a turn adds its credits and counts as one turn, and an empty take writes nothing', t => {
  const root = directory(t);
  let time = at(11);
  const ledger = new KiroCreditLedger(root, { now: () => time, logbook: { append() {} } });

  const first = ledger.take('main', runner(1.25, 1));
  assert.deepEqual(first, { day: '2026-11-11', agent: 'main', credits: 1.25, turns: 1 });
  time = at(11, 13);
  const second = ledger.take('main', runner(0.75, 1));
  assert.deepEqual(second, { day: '2026-11-11', agent: 'main', credits: 2, turns: 2 });

  assert.equal(ledger.take('main', { takeCredits: () => null }), null);
  assert.equal(ledger.take('main', {}), null, 'a runner without the method is left alone');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'kiro-credits.json'), 'utf8')).days, [
    { day: '2026-11-11', windows: { main: { credits: 2, turns: 2 } } },
  ]);
});

test('a turn that costs zero credits still counts, and windows are kept apart', t => {
  const root = directory(t);
  const ledger = new KiroCreditLedger(root, { now: () => at(11), logbook: { append() {} } });
  assert.deepEqual(ledger.take('main', runner(0, 1)), { day: '2026-11-11', agent: 'main', credits: 0, turns: 1 });
  ledger.take('side', runner(2, 1));
  const file = JSON.parse(fs.readFileSync(path.join(root, 'kiro-credits.json'), 'utf8'));
  assert.deepEqual(file.days[0].windows, { main: { credits: 0, turns: 1 }, side: { credits: 2, turns: 1 } });
});

test('a turn after midnight lands on the new local day', t => {
  const root = directory(t);
  let time = at(11, 23);
  const ledger = new KiroCreditLedger(root, { now: () => time, logbook: { append() {} } });
  ledger.take('main', runner(1, 1));
  time = at(12, 0);
  ledger.take('main', runner(2, 1));
  const file = JSON.parse(fs.readFileSync(path.join(root, 'kiro-credits.json'), 'utf8'));
  assert.deepEqual(file.days.map(row => [row.day, row.windows.main]), [
    ['2026-11-11', { credits: 1, turns: 1 }],
    ['2026-11-12', { credits: 2, turns: 1 }],
  ]);
});

test('a rebuilt ledger reads what the previous one wrote, and the file is private', t => {
  const root = directory(t);
  new KiroCreditLedger(root, { now: () => at(11), logbook: { append() {} } }).take('main', runner(1.5, 2));
  const rebuilt = new KiroCreditLedger(root, { now: () => at(11), logbook: { append() {} } });
  assert.deepEqual(rebuilt.take('main', runner(0.5, 1)), { day: '2026-11-11', agent: 'main', credits: 2, turns: 3 });
  assertPrivateFile(path.join(root, 'kiro-credits.json'), () =>
    assert.equal(fs.statSync(path.join(root, 'kiro-credits.json')).mode & 0o777, 0o600));
});

test('one unreadable row costs only that row, not the whole history', t => {
  const root = directory(t);
  const file = path.join(root, 'kiro-credits.json');
  fs.writeFileSync(file, JSON.stringify({ version: 1, days: [
    { day: '2026-11-09', windows: { main: { credits: 7, turns: 3 } } },
    { day: '2026-11-10', windows: { main: { credits: 'bad', turns: 1 } } },
    { day: '2026-11-11', windows: { main: { credits: 1, turns: 1 } } },
  ] }));
  const said = [];
  const ledger = new KiroCreditLedger(root, { now: () => at(11), logbook: { append: row => said.push(row) } });
  assert.deepEqual(ledger.take('main', runner(0.5, 1)), { day: '2026-11-11', agent: 'main', credits: 1.5, turns: 2 });
  const written = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(written.days.find(row => row.day === '2026-11-09').windows.main, { credits: 7, turns: 3 },
    'good history survives the next save');
  assert.equal(written.days.some(row => row.day === '2026-11-10'), false, 'only the bad row is gone');
  assert.equal(said.length, 1);
  assert.match(said[0].text, /unreadable/);
});

test('a broken file is reported once and overwritten, never thrown', t => {
  const root = directory(t);
  const said = [];
  fs.writeFileSync(path.join(root, 'kiro-credits.json'), 'not json');
  const ledger = new KiroCreditLedger(root, { now: () => at(11), logbook: { append: row => said.push(row) } });
  assert.equal(said.length, 1);
  assert.equal(said[0].level, 'warn');
  assert.deepEqual(ledger.take('main', runner(1, 1)), { day: '2026-11-11', agent: 'main', credits: 1, turns: 1 });
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, 'kiro-credits.json'), 'utf8')).days.length, 1);
});

test('days older than the retention window are dropped when the ledger is read back', t => {
  const root = directory(t);
  new KiroCreditLedger(root, { now: () => at(1), logbook: { append() {} } }).take('main', runner(1, 1));
  const laterTime = at(1) + 63 * 86_400_000;
  const later = new KiroCreditLedger(root, { now: () => laterTime, logbook: { append() {} } });
  assert.deepEqual(later.days, []);
  later.take('main', runner(1, 1));
  const written = fs.readFileSync(path.join(root, 'kiro-credits.json'), 'utf8');
  assert.equal(written.includes('2026-11-01'), false, 'the old day is gone from the next save');
});