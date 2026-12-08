'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const ConversationExport = require('../desktop/main/ConversationExport');

const INPUT = { kind: 'workspace', workspaceId: 'desk' };
const ENTRIES = [
  { messageId: 1, at: '2026-01-01T00:00:00.000Z', speaker: '她', windowId: 'one', source: 'App', content: '换行\n「文字」😀', localSessionId: 'session-one' },
  { messageId: 2, at: '2026-01-01T00:00:01.000Z', speaker: '测试鼠', windowId: 'one', source: '心跳', content: '回复', brain: 'claude', model: 'sample-model', localSessionId: 'session-one' },
];

function fixture(t, overrides = {}) {
  const { home: root } = temporaryRoot(t);
  const filePath = path.join(root, 'chosen.jsonl');
  const mainFrame = {}, contents = { mainFrame, isDestroyed: () => false };
  const window = { webContents: contents, isDestroyed: () => false };
  const event = { sender: contents, senderFrame: mainFrame };
  const calls = [], dialogs = [];
  let snapshot = { name: '工作/区:<>?*"|\\名字', entries: ENTRIES, nextCursor: null };
  const service = new ConversationExport({
    dialog: { showSaveDialog: async (...args) => { dialogs.push(args); return overrides.dialog ? overrides.dialog(...args) : { canceled: false, filePath }; } },
    connection: () => ({ baseUrl: 'http://127.0.0.1:12345', token: 'test-app-token' }),
    mainWindow: () => window,
    fetchImpl: async (...args) => {
      calls.push(args);
      if (overrides.fetchImpl) return overrides.fetchImpl(...args);
      return { ok: true, json: async () => snapshot };
    },
    ...(overrides.files ? { files: overrides.files } : {}),
  });
  return { root, filePath, window, event, service, calls, dialogs,
    snapshot(value) { snapshot = value; }, export: (input = INPUT) => service.export(event, input) };
}

test('system save dialog is the only destination authority; UTF-8 JSONL has no BOM and uses LF with a legal cross-platform name', async t => {
  const h = fixture(t);
  const result = await h.export();
  assert.deepEqual(result, { ok: true, count: 2 });
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0][0], 'http://127.0.0.1:12345/api/workspaces/desk/conversation-export?limit=200');
  assert.equal(h.calls[0][1].headers.Authorization, 'Bearer test-app-token');
  assert.equal(h.dialogs[0][0], h.window);
  const options = h.dialogs[0][1];
  assert.doesNotMatch(options.defaultPath, /[<>:"/\\|?*\x00-\x1f]/);
  assert.match(options.defaultPath, /\d{4}-\d{2}-\d{2}\.jsonl$/);
  assert.deepEqual(options.filters, [{ name: '原话 JSONL', extensions: ['jsonl'] }]);
  assert.ok(options.properties.includes('showOverwriteConfirmation'));
  const bytes = fs.readFileSync(h.filePath), text = bytes.toString('utf8');
  assert.notEqual(bytes[0], 0xef); assert.ok(text.endsWith('\n')); assert.equal(text.includes('\r'), false);
  assert.deepEqual(text.trimEnd().split('\n').map(line => JSON.parse(line)), ENTRIES);
  assert.deepEqual(fs.readdirSync(h.root), ['chosen.jsonl']);
  assert.doesNotMatch(JSON.stringify(result), /chosen|test-app-token|desktop-conversation-export-/);
});

test('default file name carries the local calendar day, not the UTC one', async t => {
  const zone = process.env.TZ;
  process.env.TZ = 'Asia/Shanghai';
  t.after(() => { if (zone === undefined) delete process.env.TZ; else process.env.TZ = zone; });
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-11-15T22:30:00Z') });
  const h = fixture(t);
  assert.deepEqual(await h.export(), { ok: true, count: 2 });
  assert.match(h.dialogs[0][1].defaultPath, /-2026-11-16\.jsonl$/);
});

test('a completed temporary file replaces an existing file only after system confirmation', async t => {
  const h = fixture(t);
  fs.writeFileSync(h.filePath, 'original-bytes');
  const result = await h.export();
  assert.equal(result.ok, true);
  assert.equal(fs.readFileSync(h.filePath, 'utf8'), ENTRIES.map(e => JSON.stringify(e)).join('\n') + '\n');
  assert.deepEqual(fs.readdirSync(h.root), ['chosen.jsonl']);
});

test('cancel and declining replacement do not write anything or report an error', async t => {
  const h = fixture(t, { dialog: async () => ({ canceled: true }) });
  fs.writeFileSync(h.filePath, 'original-bytes');
  assert.deepEqual(await h.export(), { ok: true, canceled: true });
  assert.equal(fs.readFileSync(h.filePath, 'utf8'), 'original-bytes');
  assert.deepEqual(fs.readdirSync(h.root), ['chosen.jsonl']);
});

test('half-written failure leaves original bytes unchanged and removes the temporary file', async t => {
  const files = { ...fs.promises, async open(...args) {
    const file = await fs.promises.open(...args);
    return {
      async writeFile(text) { await file.writeFile(text.slice(0, 9), 'utf8'); throw Object.assign(Error('private disk detail'), { code: 'ENOSPC' }); },
      sync: () => file.sync(), close: () => file.close(),
    };
  } };
  const h = fixture(t, { files });
  const original = Buffer.from([0, 128, 255, 1, 13, 10]); fs.writeFileSync(h.filePath, original);
  const result = await h.export();
  assert.equal(result.ok, false); assert.equal(result.error.code, 'export_write_failed');
  assert.deepEqual(fs.readFileSync(h.filePath), original);
  assert.deepEqual(fs.readdirSync(h.root), ['chosen.jsonl']);
  assert.doesNotMatch(result.error.message, /private disk detail/);
});

for (const code of ['EACCES', 'EPERM', 'EBUSY', 'ENOSPC']) test(`failed replacement ${code} preserves original bytes without leftovers`, async t => {
  const h = fixture(t, { files: { ...fs.promises, async rename() { throw Object.assign(Error('private-path'), { code }); } } });
  fs.writeFileSync(h.filePath, 'original-bytes');
  const result = await h.export();
  assert.equal(result.error.code, 'export_write_failed');
  assert.equal(fs.readFileSync(h.filePath, 'utf8'), 'original-bytes');
  assert.deepEqual(fs.readdirSync(h.root), ['chosen.jsonl']);
});

test('native denied target-directory writes leave the original and directory unchanged', async t => {
  const h = fixture(t); fs.writeFileSync(h.filePath, 'original-denied-bytes');
  await require('./permission-fixture').restrictingAsync(h.root, 0o555, 0o700, async () => {
    const result = await h.export(); assert.equal(result.ok, false); assert.equal(result.error.code, 'export_write_failed');
    assert.equal(fs.readFileSync(h.filePath, 'utf8'), 'original-denied-bytes');
    assert.deepEqual(fs.readdirSync(h.root), ['chosen.jsonl']);
  });
});

test('empty scope does not open a save dialog or create an empty file', async t => {
  const h = fixture(t); h.snapshot({ name: 'empty', entries: [], nextCursor: null });
  const result = await h.export();
  assert.equal(h.dialogs.length, 0); assert.equal(result.ok, false); assert.equal(result.error.code, 'archive_empty');
  assert.deepEqual(fs.readdirSync(h.root), []);
});

for (const code of ['archive_not_ready', 'archive_empty', 'archive_unavailable', 'home_required', 'not_local', 'no_workspace', 'unknown_window', 'unknown_workspace']) test(`backend refusal ${code} does not open a save dialog or write a partial export`, async t => {
  const h = fixture(t, { fetchImpl: async () => ({ ok: false, json: async () => ({ code, error: '明确的失败原因' }) }) });
  const result = await h.export(); assert.equal(result.ok, false); assert.equal(result.error.code, code);
  assert.equal(result.error.message, '明确的失败原因'); assert.equal(h.dialogs.length, 0);
  assert.deepEqual(fs.readdirSync(h.root), []);
});

test('network failure ends the operation and does not expose connection errors or tokens', async t => {
  let failed = true;
  const h = fixture(t, { fetchImpl: async () => {
    if (failed) throw Error('test-app-token /private/path');
    return { ok: true, json: async () => ({ name: 'ok', entries: ENTRIES, nextCursor: null }) };
  } });
  const result = await h.export(); assert.equal(result.error.code, 'archive_unavailable');
  assert.doesNotMatch(result.error.message, /test-app-token|private/); assert.equal(h.dialogs.length, 0);
  failed = false; assert.equal((await h.export()).ok, true);
});

test('one snapshot survives archive/session changes while the system dialog is open and duplicate export requests are blocked', async t => {
  let release, entered;
  const waiting = new Promise(resolve => { release = resolve; });
  const opened = new Promise(resolve => { entered = resolve; });
  const h = fixture(t, { dialog: async () => { entered(); await waiting; return { canceled: false, filePath: h.filePath }; } });
  const first = h.export({ kind: 'session', windowId: 'one', localSessionId: 'session-one' });
  await opened;
  assert.equal((await h.export()).error.code, 'export_busy');
  h.snapshot({ name: 'new session after archive', entries: [{ ...ENTRIES[0], localSessionId: 'session-two' }], nextCursor: null });
  release(); assert.deepEqual(await first, { ok: true, count: 2 });
  assert.equal(h.calls.length, 1);
  assert.match(h.calls[0][0], /\/agents\/one\/sessions\/session-one\/conversation-export\?limit=200$/);
  assert.deepEqual(fs.readFileSync(h.filePath, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)), ENTRIES);
});

test('IPC rejects foreign frames and renderer-provided paths before reading or showing any dialog', async t => {
  const h = fixture(t);
  for (const event of [{}, { sender: {} }, { sender: h.window.webContents, senderFrame: {} }]) {
    assert.equal((await h.service.export(event, INPUT)).error.code, 'forbidden');
  }
  assert.equal((await h.export({ ...INPUT, filePath: '/not-authorized' })).error.code, 'invalid_scope');
  assert.equal((await h.export({ kind: 'session', windowId: 'one' })).error.code, 'invalid_scope');
  assert.equal(h.calls.length, 0); assert.equal(h.dialogs.length, 0);
});

test('Windows native exclusive file lock prevents replacement without altering the original', { skip: process.platform !== 'win32' ? 'Windows-only FileShare.None check' : false }, async t => {
  const h = fixture(t); fs.writeFileSync(h.filePath, 'original-locked-bytes');
  const { spawn } = require('node:child_process');
  const script = `$f=[IO.File]::Open('${h.filePath.replaceAll("'", "''")}',[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None);try{[Console]::WriteLine('LOCKED');[Console]::Out.Flush();[Console]::ReadLine()|Out-Null}finally{$f.Dispose()}`;
  const child = spawn(path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe'), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', code => code === 0 ? resolve() : reject(Error(`lock holder exited ${code}`))); });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('native lock did not become ready')), 8000);
      child.stdout.once('data', bytes => { clearTimeout(timer); bytes.toString().includes('LOCKED') ? resolve() : reject(Error('unexpected lock output')); });
      child.once('error', error => { clearTimeout(timer); reject(error); });
      child.once('exit', () => { clearTimeout(timer); reject(Error('lock holder exited before readiness')); });
    });
    const result = await h.export(); assert.equal(result.ok, false); assert.equal(result.error.code, 'export_write_failed');
    assert.deepEqual(fs.readdirSync(h.root), ['chosen.jsonl']);
  } finally { child.stdin.end('\n'); await closed; }
  assert.equal(fs.readFileSync(h.filePath, 'utf8'), 'original-locked-bytes');
});

test('a thousand entries use five bounded writes before sync close and rename', async t => {
  const entries = Array.from({ length: 1000 }, (_, i) => ({ ...ENTRIES[i % 2], messageId: i + 1 }));
  const operations = [], chunks = [], readAfterWrite = [];
  let requests = 0;
  const h = fixture(t, { fetchImpl: async raw => {
    const url = new URL(raw), index = requests++;
    assert.equal(url.searchParams.get('limit'), '200');
    assert.equal(url.searchParams.get('cursor'), index ? `page-${index}` : null);
    readAfterWrite.push(chunks.length === index);
    return { ok: true, json: async () => ({ name: 'first', entries: entries.slice(index * 200, (index + 1) * 200),
      nextCursor: index < 4 ? `page-${index + 1}` : null }) };
  }, files: { ...fs.promises, async open(filePath, flags, mode) {
    assert.equal(path.dirname(filePath), h.root); assert.match(path.basename(filePath), /^\.mousecrew-export-.+\.tmp$/);
    assert.equal(flags, 'wx'); assert.equal(mode, 0o600);
    const file = await fs.promises.open(filePath, flags, mode);
    return { async writeFile(text, encoding) { chunks.push(text); operations.push('write'); await file.writeFile(text, encoding); },
      async sync() { operations.push('sync'); await file.sync(); }, async close() { operations.push('close'); await file.close(); } };
  }, async rename(...args) { operations.push('rename'); assert.equal(requests, 5); await fs.promises.rename(...args); } } });
  const result = await h.export();
  assert.deepEqual(fs.readFileSync(h.filePath, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)), entries);
  assert.deepEqual(result, { ok: true, count: 1000 });
  assert.equal(readAfterWrite.every(Boolean), true, 'previous page is written before another is read');
  assert.equal(requests, 5); assert.equal(chunks.length, 5);
  for (let i = 0; i < chunks.length; i++) assert.equal(chunks[i], entries.slice(i * 200, (i + 1) * 200).map(JSON.stringify).join('\n') + '\n');
  assert.deepEqual(operations, ['write', 'write', 'write', 'write', 'write', 'sync', 'close', 'rename']);
});

for (const empty of [true, false]) test(`leading empty pages ${empty ? 'exhaust without a dialog' : 'keep the first name and write the found page once'}`, async t => {
  let requests = 0;
  const h = fixture(t, { fetchImpl: async () => {
    const index = requests++;
    assert.equal(h.dialogs.length, 0);
    return { ok: true, json: async () => ({ name: index ? 'later' : 'first',
      entries: !empty && index === 2 ? ENTRIES : [], nextCursor: index < 2 ? `page-${index + 1}` : null }) };
  } });
  const result = await h.export();
  assert.equal(requests, 3);
  if (empty) {
    assert.equal(result.error.code, 'archive_empty'); assert.equal(h.dialogs.length, 0); assert.deepEqual(fs.readdirSync(h.root), []);
  } else {
    assert.deepEqual(result, { ok: true, count: 2 }); assert.equal(h.dialogs.length, 1);
    assert.match(h.dialogs[0][1].defaultPath, /^first-/);
    assert.deepEqual(fs.readFileSync(h.filePath, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line)), ENTRIES);
  }
});

for (const mode of ['throw', 'cancel', 'no-path']) test(`save dialog ${mode} ends without reading a continuation or creating a file`, async t => {
  const h = fixture(t, { dialog: async () => {
    if (mode === 'throw') throw Error('private');
    return mode === 'cancel' ? { canceled: true } : { canceled: false };
  } });
  h.snapshot({ name: 'first', entries: ENTRIES, nextCursor: 'second' });
  fs.writeFileSync(h.filePath, 'original');
  const result = await h.export();
  if (mode === 'throw') assert.equal(result.error.code, 'save_dialog_failed');
  else assert.deepEqual(result, { ok: true, canceled: true });
  assert.equal(h.calls.length, 1); assert.equal(fs.readFileSync(h.filePath, 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(h.root), ['chosen.jsonl']);
});

const BAD_READS = {
  network: () => { throw Error('private-token /private/path'); },
  notJSON: () => ({ ok: true, json: async () => { throw SyntaxError('private JSON'); } }),
  noEntries: () => ({ ok: true, json: async () => ({ name: 'bad', nextCursor: null }) }),
  badCursor: () => ({ ok: true, json: async () => ({ name: 'bad', entries: ENTRIES, nextCursor: 2 }) }),
  missingCursor: () => ({ ok: true, json: async () => ({ name: 'bad', entries: ENTRIES }) }),
};
for (const [kind, fail] of Object.entries(BAD_READS)) for (const phase of ['before', 'after'])
  test(`${kind} read failure ${phase} dialog stays archive_unavailable and preserves the target`, async t => {
    let requests = 0;
    const h = fixture(t, { fetchImpl: async () => {
      if (phase === 'before' || ++requests === 3) return fail();
      return { ok: true, json: async () => ({ name: 'first', entries: ENTRIES, nextCursor: `page-${requests}` }) };
    } });
    fs.writeFileSync(h.filePath, 'original');
    const result = await h.export();
    assert.equal(result.error.code, 'archive_unavailable');
    assert.equal(result.error.message, '原话库没能读到，请检查连接后再试。');
    assert.equal(h.dialogs.length, phase === 'before' ? 0 : 1);
    assert.equal(fs.readFileSync(h.filePath, 'utf8'), 'original', 'third page read failure preserves original bytes');
    assert.deepEqual(fs.readdirSync(h.root), ['chosen.jsonl'], 'read failure leaves only original file');
    assert.equal(h.calls.length, phase === 'before' ? 1 : 3);
  });

for (const code of ['unknown_window', 'archive_not_ready', 'invalid_cursor'])
  test(`continuation backend refusal ${code} passes through after removing its own partial file`, async t => {
    let reads = 0;
    const h = fixture(t, { fetchImpl: async () => ++reads < 3
      ? { ok: true, json: async () => ({ name: 'first', entries: ENTRIES, nextCursor: `page-${reads}` }) }
      : { ok: false, json: async () => ({ code, error: '明确的后页失败' }) } });
    fs.writeFileSync(h.filePath, 'original');
    const result = await h.export();
    assert.deepEqual(result, { ok: false, error: { code, message: '明确的后页失败' } });
    assert.equal(fs.readFileSync(h.filePath, 'utf8'), 'original'); assert.deepEqual(fs.readdirSync(h.root), ['chosen.jsonl']);
  });

for (const cleanupDenied of [false, true]) test(`continuation refusal survives a close failure with ${cleanupDenied ? 'failed' : 'successful'} temporary cleanup`, async t => {
  let reads = 0, closes = 0, renames = 0, temporary;
  const h = fixture(t, { fetchImpl: async () => ++reads === 1
    ? { ok: true, json: async () => ({ name: 'first', entries: ENTRIES, nextCursor: 'second' }) }
    : { ok: false, json: async () => ({ code: 'archive_not_ready', error: '库未切好' }) },
  files: { ...fs.promises, async open(...args) {
    temporary = args[0];
    const file = await fs.promises.open(...args);
    return { writeFile: (...values) => file.writeFile(...values), sync: () => file.sync(),
      async close() { await file.close(); closes++; throw Error('private close error'); } };
  }, async rename(...args) { renames++; await fs.promises.rename(...args); },
  async unlink(filePath) {
    if (cleanupDenied) throw Object.assign(Error('private cleanup error'), { code: 'EACCES' });
    await fs.promises.unlink(filePath);
  } } });
  const original = Buffer.from([0, 128, 255, 1, 13, 10]); fs.writeFileSync(h.filePath, original);
  const result = await h.export();
  if (cleanupDenied) assert.equal(result.error.code, 'export_cleanup_failed');
  else assert.deepEqual(result, { ok: false, error: { code: 'archive_not_ready', message: '库未切好' } });
  assert.deepEqual(fs.readFileSync(h.filePath), original);
  assert.equal(reads, 2); assert.equal(closes, 1); assert.equal(renames, 0);
  assert.deepEqual(fs.readdirSync(h.root).sort(), cleanupDenied ? [path.basename(temporary), 'chosen.jsonl'].sort() : ['chosen.jsonl']);
});

for (const phase of ['before', 'after']) test(`repeated cursor ${phase} dialog fails by code rather than by timeout`, async t => {
  let reads = 0;
  const h = fixture(t, { fetchImpl: async () => {
    reads++;
    return { ok: true, json: async () => ({ name: 'first', entries: phase === 'before' ? [] : ENTRIES,
      nextCursor: reads <= 3 ? 'repeated' : null }) };
  } });
  fs.writeFileSync(h.filePath, 'original');
  const result = await h.export();
  assert.equal(result.error?.code, 'archive_unavailable');
  assert.equal(reads, 2); assert.equal(h.dialogs.length, phase === 'before' ? 0 : 1);
  assert.equal(fs.readFileSync(h.filePath, 'utf8'), 'original'); assert.deepEqual(fs.readdirSync(h.root), ['chosen.jsonl']);
});

for (const phase of ['read', 'write']) test(`failed ${phase} cleanup is explicit and does not touch a stale temporary file`, async t => {
  let reads = 0, temporary;
  const h = fixture(t, { fetchImpl: async () => {
    if (++reads === 2) throw Error('offline');
    return { ok: true, json: async () => ({ name: 'first', entries: ENTRIES, nextCursor: 'second' }) };
  }, files: { ...fs.promises, async open(...args) {
    temporary = args[0];
    const file = await fs.promises.open(...args);
    return { async writeFile(text) { await file.writeFile(text); if (phase === 'write') throw Error('full'); },
      sync: () => file.sync(), close: () => file.close() };
  }, async unlink() { throw Object.assign(Error('denied'), { code: 'EACCES' }); } } });
  fs.writeFileSync(h.filePath, 'original');
  const stale = '.mousecrew-export-stale.tmp'; fs.writeFileSync(path.join(h.root, stale), 'unowned');
  assert.equal((await h.export()).error.code, 'export_cleanup_failed');
  assert.equal(fs.readFileSync(h.filePath, 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(h.root, stale), 'utf8'), 'unowned');
  assert.equal(fs.existsSync(temporary), true);
});

for (const operation of ['sync', 'close']) test(`${operation} failure cannot replace the target`, async t => {
  const h = fixture(t, { files: { ...fs.promises, async open(...args) {
    const file = await fs.promises.open(...args);
    return { writeFile: (...values) => file.writeFile(...values),
      async sync() { if (operation === 'sync') throw Error('disk failed'); await file.sync(); },
      async close() { await file.close(); if (operation === 'close') throw Error('close failed'); } };
  } } });
  fs.writeFileSync(h.filePath, 'original');
  assert.equal((await h.export()).error.code, 'export_write_failed');
  assert.equal(fs.readFileSync(h.filePath, 'utf8'), 'original'); assert.deepEqual(fs.readdirSync(h.root), ['chosen.jsonl']);
});

test('export remains busy through asynchronous read and write and releases on success', async t => {
  let releaseRead, releaseWrite, readEntered, writeEntered;
  const reading = new Promise(resolve => { readEntered = resolve; });
  const writing = new Promise(resolve => { writeEntered = resolve; });
  const readGate = new Promise(resolve => { releaseRead = resolve; });
  const writeGate = new Promise(resolve => { releaseWrite = resolve; });
  const h = fixture(t, { fetchImpl: async () => {
    readEntered(); await readGate;
    return { ok: true, json: async () => ({ name: 'first', entries: ENTRIES, nextCursor: null }) };
  }, files: { ...fs.promises, async open(...args) {
    const file = await fs.promises.open(...args);
    return { async writeFile(...values) { writeEntered(); await writeGate; await file.writeFile(...values); },
      sync: () => file.sync(), close: () => file.close() };
  } } });
  t.after(() => { releaseRead(); releaseWrite(); });
  const first = h.export(); await reading;
  assert.equal((await h.export({ kind: 'session', windowId: 'one', localSessionId: 's' })).error.code, 'export_busy');
  releaseRead(); await writing;
  assert.equal((await h.export()).error.code, 'export_busy');
  releaseWrite(); assert.deepEqual(await first, { ok: true, count: 2 });
  assert.deepEqual(await h.export(), { ok: true, count: 2 });
});

test('a failed export stays busy until its asynchronous cleanup ends', async t => {
  let release, entered, reads = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const cleaning = new Promise(resolve => { entered = resolve; });
  const h = fixture(t, { fetchImpl: async () => {
    if (++reads === 2) throw Error('offline');
    return { ok: true, json: async () => ({ name: 'first', entries: ENTRIES, nextCursor: reads === 1 ? 'second' : null }) };
  }, files: { ...fs.promises, async unlink(filePath) { entered(); await gate; await fs.promises.unlink(filePath); } } });
  t.after(() => release());
  const first = h.export(); await cleaning;
  assert.equal((await h.export()).error.code, 'export_busy');
  release(); assert.equal((await first).error.code, 'archive_unavailable');
  assert.deepEqual(await h.export(), { ok: true, count: 2 });
});

test('process death leaves the selected file intact and the next export never sweeps the orphan', async t => {
  const h = fixture(t); fs.writeFileSync(h.filePath, 'original');
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, [path.join(__dirname, 'fixtures/conversation-export-interrupt.cjs'), h.filePath],
    { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  let output = ''; child.stderr.on('data', bytes => { output += bytes; });
  const exited = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve); });
  t.after(async () => { if (child.exitCode === null && child.signalCode === null) child.kill(); await exited; });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(Error(`export did not reach the second page: ${output}`)), 10000);
    child.once('message', message => { clearTimeout(timer); assert.equal(message, 'writing'); resolve(); });
    child.once('exit', () => { clearTimeout(timer); reject(Error(`export exited early: ${output}`)); });
    child.once('error', error => { clearTimeout(timer); reject(error); });
  });
  child.kill(); await exited;
  assert.equal(fs.readFileSync(h.filePath, 'utf8'), 'original');
  const orphans = fs.readdirSync(h.root).filter(name => name.endsWith('.tmp'));
  assert.equal(orphans.length, 1);
  const bytes = fs.readFileSync(path.join(h.root, orphans[0]));
  assert.deepEqual(await h.export(), { ok: true, count: 2 });
  assert.deepEqual(fs.readFileSync(path.join(h.root, orphans[0])), bytes);
});

test('real preload forwards a plain result object rather than relying on Error.code crossing contextBridge', async t => {
  const h = fixture(t, { fetchImpl: async () => ({ ok: false, json: async () => ({ code: 'archive_not_ready', error: '库未切好' }) }) });
  let exposed;
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../desktop/preload/index.js'), 'utf8'), {
    process: { argv: [] }, require: name => {
      assert.equal(name, 'electron');
      return { contextBridge: { exposeInMainWorld(_name, value) { exposed = value; } },
        ipcRenderer: { invoke(channel, input) { assert.equal(channel, 'conversation:export'); return h.export(input); } } };
    },
  });
  const result = await exposed.exportConversation(INPUT);
  assert.deepEqual(result, { ok: false, error: { code: 'archive_not_ready', message: '库未切好' } });
  assert.equal(h.dialogs.length, 0);
});
