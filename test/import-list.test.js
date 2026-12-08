const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const listClaudeCodeSessions = require('../kit/import/listClaudeCodeSessions');
const listCodexSessions = require('../kit/import/listCodexSessions');
const listCodexSessionFiles = require('../kit/import/listCodexSessionFiles');
const listPiSessions = require('../kit/import/listPiSessions');
const readCodexSessionCwd = require('../kit/import/readCodexSessionCwd');
const { packageDirectory } = require('../src/lib/PiPackage');

const PI_PACKAGE_DIRECTORY = packageDirectory(path.resolve(
  __dirname, '../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
));
const { SessionManager } = require(path.join(PI_PACKAGE_DIRECTORY, 'dist', 'index.js'));

const fixtures = path.join(__dirname, 'fixtures', 'import-cli');

function fixtureCopy(t, name) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `mousecrew-import-${name}-`));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.cpSync(path.join(fixtures, name), root, { recursive: true });
  return root;
}

function setMtime(file, seconds) {
  fs.utimesSync(file, new Date(seconds * 1000), new Date(seconds * 1000));
}

test('Claude Code sessions are filtered, sorted, and paged from bounded samples', (t) => {
  const root = fixtureCopy(t, 'claude');
  const newest = path.join(root, 'projects', 'project-one', 'session-new.jsonl');
  setMtime(newest, 400);
  setMtime(path.join(root, 'projects', 'project-two', 'session-metadata.jsonl'), 300);
  setMtime(path.join(root, 'projects', 'project-two', 'session-bad.jsonl'), 200);
  setMtime(path.join(root, 'projects', 'project-two', 'session-old.jsonl'), 100);

  const result = listClaudeCodeSessions([root], { limit: 1 });
  // Parseable metadata is not a conversation and does not create a false read warning.
  assert.equal(result.skippedFiles, 0);
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.items[0], {
    source: 'claude-code',
    sessionId: 'cc-new',
    cwd: '/fake/latest',
    title: 'Actual Claude request with a newline for',
    updatedAt: '2026-01-03T00:00:06.000Z',
    messageCount: null,
    sizeBytes: fs.statSync(newest).size,
    path: newest,
  });
  assert.deepEqual(result.nextCursor, { mtimeMs: fs.statSync(newest).mtimeMs, path: newest });

  const second = listClaudeCodeSessions([root], { cursor: result.nextCursor, limit: 10 });
  assert.deepEqual(second.items.map((item) => item.sessionId), ['cc-old']);
  assert.equal(second.skippedFiles, 1);
  assert.equal(second.nextCursor, null);
});

test('Codex sessions use canonical message rows and ignore generated opening context', (t) => {
  const root = fixtureCopy(t, 'codex');
  setMtime(path.join(root, 'sessions', '2026', '01', '03', 'rollout-new.jsonl'), 400);
  setMtime(path.join(root, 'sessions', '2026', '01', '01', 'rollout-metadata.jsonl'), 300);
  setMtime(path.join(root, 'sessions', '2026', '01', '01', 'rollout-bad.jsonl'), 200);
  setMtime(path.join(root, 'sessions', '2026', '01', '01', 'rollout-old.jsonl'), 100);
  const result = listCodexSessions(root, { limit: 1 });

  // Parseable metadata is not a conversation and does not create a false read warning.
  assert.equal(result.skippedFiles, 0);
  assert.equal(result.items.length, 1);
  assert.deepEqual(result.items[0], {
    source: 'codex',
    sessionId: 'codex-new',
    cwd: '/fake/codex-latest',
    title: 'Actual Codex request',
    updatedAt: '2026-01-03T00:00:07.000Z',
    messageCount: null,
    sizeBytes: fs.statSync(path.join(root, 'sessions', '2026', '01', '03', 'rollout-new.jsonl')).size,
    path: path.join(root, 'sessions', '2026', '01', '03', 'rollout-new.jsonl'),
  });

  const second = listCodexSessions(root, { cursor: result.nextCursor, limit: 10 });
  assert.deepEqual(second.items.map((item) => item.sessionId), ['codex-old']);
  assert.equal(second.skippedFiles, 1);
  assert.equal(second.nextCursor, null);
});

test('Claude Code keeps a bounded long row and sorts a missing final timestamp by mtime', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-list-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', 'project');
  fs.mkdirSync(project, { recursive: true });

  const longFile = path.join(project, 'long.jsonl');
  fs.writeFileSync(longFile, JSON.stringify({
    type: 'user', sessionId: 'cc-long', cwd: '/fake/long', timestamp: '2026-01-15T00:00:00Z',
    message: { role: 'user', content: `Long request ${'x'.repeat(280 * 1024)}` },
  }));
  assert.ok(fs.statSync(longFile).size > 256 * 1024);
  assert.ok(fs.statSync(longFile).size < 320 * 1024);

  const mtimeFile = path.join(project, 'mtime.jsonl');
  fs.writeFileSync(mtimeFile, [
    JSON.stringify({
      type: 'user', sessionId: 'cc-mtime', cwd: '/fake/mtime', timestamp: '2026-01-01T00:00:00Z',
      message: { role: 'user', content: 'mtime request' },
    }),
    JSON.stringify({ type: 'summary', sessionId: 'cc-mtime', cwd: '/fake/mtime' }),
  ].join('\n'));
  const mtime = new Date('2026-02-01T00:00:00Z');
  fs.utimesSync(mtimeFile, mtime, mtime);

  const result = listClaudeCodeSessions([root]);
  assert.equal(result.skippedFiles, 0);
  // Files sort by their own modification time, so the long file written just now comes first
  // even though its final row is older than the other file's content timestamp.
  assert.deepEqual(result.items.map((item) => item.sessionId), ['cc-long', 'cc-mtime']);
  assert.equal(result.items[1].updatedAt, '2026-02-01T00:00:00.000Z');
});

test('Claude Code uses mtime when a sampled tail has no complete record', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-tail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', 'project');
  fs.mkdirSync(project, { recursive: true });

  const file = path.join(project, 'large.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({
      type: 'user', sessionId: 'cc-large', cwd: '/fake/large', timestamp: '2026-01-01T00:00:00Z',
      message: { role: 'user', content: 'Earlier request' },
    }),
    JSON.stringify({
      type: 'user', sessionId: 'cc-large', cwd: '/fake/large', timestamp: '2026-01-20T00:00:00Z',
      message: { role: 'user', content: `Large final request ${'x'.repeat(400 * 1024)}` },
    }),
  ].join('\n'));
  assert.ok(fs.statSync(file).size > 320 * 1024);
  const mtime = new Date('2026-02-01T00:00:00Z');
  fs.utimesSync(file, mtime, mtime);

  const result = listClaudeCodeSessions([root]);
  assert.equal(result.items.length, 1);
  assert.equal(result.skippedFiles, 0);
  assert.equal(result.nextCursor, null);
  assert.equal(result.items[0].updatedAt, '2026-02-01T00:00:00.000Z');
});

test('Codex keeps a bounded long row and sorts a missing final timestamp by mtime', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-codex-list-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const day = path.join(root, 'sessions', '2026', '01', '01');
  fs.mkdirSync(day, { recursive: true });

  const longFile = path.join(day, 'rollout-long.jsonl');
  fs.writeFileSync(longFile, [
    JSON.stringify({
      timestamp: '2026-01-15T00:00:00Z', type: 'session_meta',
      payload: { id: 'codex-long', cwd: '/fake/long' },
    }),
    JSON.stringify({
      timestamp: '2026-01-15T00:00:01Z', type: 'response_item',
      payload: {
        type: 'message', role: 'user',
        content: [{ type: 'input_text', text: `Long request ${'x'.repeat(280 * 1024)}` }],
      },
    }),
  ].join('\n'));
  assert.ok(fs.statSync(longFile).size > 256 * 1024);
  assert.ok(fs.statSync(longFile).size < 320 * 1024);

  const mtimeFile = path.join(day, 'rollout-mtime.jsonl');
  fs.writeFileSync(mtimeFile, [
    JSON.stringify({
      timestamp: '2026-01-01T00:00:00Z', type: 'session_meta',
      payload: { id: 'codex-mtime', cwd: '/fake/mtime' },
    }),
    JSON.stringify({
      timestamp: '2026-01-01T00:00:01Z', type: 'response_item',
      payload: {
        type: 'message', role: 'user', content: [{ type: 'input_text', text: 'mtime request' }],
      },
    }),
    JSON.stringify({ type: 'event_msg', payload: {} }),
  ].join('\n'));
  const mtime = new Date('2026-02-01T00:00:00Z');
  fs.utimesSync(mtimeFile, mtime, mtime);

  const result = listCodexSessions(root);
  assert.equal(result.skippedFiles, 0);
  assert.deepEqual(result.items.map((item) => item.sessionId), ['codex-long', 'codex-mtime']);
  assert.equal(result.items[1].updatedAt, '2026-02-01T00:00:00.000Z');
});

test('Codex uses mtime when a sampled tail has no complete record', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-codex-tail-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const day = path.join(root, 'sessions', '2026', '01', '01');
  fs.mkdirSync(day, { recursive: true });

  const file = path.join(day, 'rollout-large.jsonl');
  fs.writeFileSync(file, [
    JSON.stringify({
      timestamp: '2026-01-01T00:00:00Z', type: 'session_meta',
      payload: { id: 'codex-large', cwd: '/fake/large' },
    }),
    JSON.stringify({
      timestamp: '2026-01-01T00:00:01Z', type: 'response_item',
      payload: {
        type: 'message', role: 'user',
        content: [{ type: 'input_text', text: 'Earlier request' }],
      },
    }),
    JSON.stringify({
      timestamp: '2026-01-20T00:00:00Z', type: 'response_item',
      payload: {
        type: 'message', role: 'user',
        content: [{ type: 'input_text', text: `Large final request ${'x'.repeat(400 * 1024)}` }],
      },
    }),
  ].join('\n'));
  assert.ok(fs.statSync(file).size > 320 * 1024);
  const mtime = new Date('2026-02-01T00:00:00Z');
  fs.utimesSync(file, mtime, mtime);

  const result = listCodexSessions(root);
  assert.equal(result.items.length, 1);
  assert.equal(result.skippedFiles, 0);
  assert.equal(result.nextCursor, null);
  assert.equal(result.items[0].updatedAt, '2026-02-01T00:00:00.000Z');
});

test('Codex project discovery shares the session-file owner and reads only the metadata row', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-codex-project-source-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const day = path.join(root, 'sessions', '2026', '10', '23');
  fs.mkdirSync(day, { recursive: true });
  const first = path.join(day, 'rollout-a.jsonl');
  const second = path.join(day, 'rollout-b.jsonl');
  fs.writeFileSync(first, `${JSON.stringify({
    type: 'session_meta', payload: { cwd: '/work/one', timestamp: '2026-10-23T00:00:00Z', secret: 'ignored' },
  })}\nnot-json`);
  fs.writeFileSync(second, JSON.stringify({ type: 'event_msg', payload: { cwd: '/work/two' } }));

  assert.deepEqual(listCodexSessionFiles(root), [first, second]);
  assert.deepEqual(await readCodexSessionCwd(first), {
    cwd: '/work/one', timestamp: '2026-10-23T00:00:00Z',
  });
  assert.equal(await readCodexSessionCwd(second), null);
});

function claudeSession(file, sessionId, timestamp = '2026-01-01T00:00:00Z') {
  fs.writeFileSync(file, JSON.stringify({
    type: 'user', sessionId, cwd: `/fake/${sessionId}`, timestamp,
    message: { role: 'user', content: `request ${sessionId}` },
  }));
}

function countedOpens(t) {
  const opened = [];
  const original = fs.openSync;
  fs.openSync = (file, ...rest) => { opened.push(file); return original.call(fs, file, ...rest); };
  t.after(() => { fs.openSync = original; });
  return opened;
}

test('paging 1000 session files opens only the files this page returns', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-pages-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', 'paging');
  fs.mkdirSync(project, { recursive: true });
  for (let index = 0; index < 1000; index += 1) {
    const file = path.join(project, `session-${String(index).padStart(4, '0')}.jsonl`);
    claudeSession(file, `cc-${index}`);
    setMtime(file, 1000 + index);
  }
  const opened = countedOpens(t);

  const seen = [];
  let cursor = null, requests = 0, nextCursor = null;
  do {
    opened.length = 0;
    const page = listClaudeCodeSessions([root], { cursor, limit: 10 });
    requests += 1;
    assert.ok(opened.length <= 10, `request ${requests} opened ${opened.length} files`);
    assert.equal(opened.length, page.items.length);
    for (const file of opened) assert.equal(path.dirname(file), project);
    assert.equal(page.skippedFiles, 0);
    seen.push(...page.items.map(item => item.sessionId));
    nextCursor = page.nextCursor;
    cursor = page.nextCursor;
  } while (nextCursor !== null);

  assert.equal(requests, 100);
  assert.equal(seen.length, 1000);
  assert.equal(new Set(seen).size, 1000);
  assert.deepEqual(seen.slice(0, 2), ['cc-999', 'cc-998']);
  assert.equal(seen.at(-1), 'cc-0');
});

test('one page stops after opening 200 files even when none of them is a conversation', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-cap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', 'paging');
  fs.mkdirSync(project, { recursive: true });
  for (let index = 0; index < 300; index += 1) {
    const file = path.join(project, `summary-${String(index).padStart(4, '0')}.jsonl`);
    fs.writeFileSync(file, JSON.stringify({ type: 'summary', sessionId: `cc-${index}` }));
    setMtime(file, 1000 + index);
  }
  const opened = countedOpens(t);

  const first = listClaudeCodeSessions([root], { limit: 10 });
  assert.deepEqual(first.items, []);
  assert.equal(first.skippedFiles, 0);
  assert.equal(opened.length, 200);
  assert.ok(first.nextCursor);

  opened.length = 0;
  const second = listClaudeCodeSessions([root], { cursor: first.nextCursor, limit: 10 });
  assert.deepEqual(second.items, []);
  assert.equal(opened.length, 100);
  assert.equal(second.nextCursor, null);
});

test('a malformed cursor throws instead of starting over', () => {
  const root = path.join(fixtures, 'empty');
  for (const cursor of [{}, { mtimeMs: 1 }, { path: '/a' }, { mtimeMs: '1', path: '/a' }, { mtimeMs: 1, path: '' }, [1, '/a']]) {
    assert.throws(() => listClaudeCodeSessions([root], { cursor }), (error) => error.code === 'invalid_cursor');
    assert.throws(() => listCodexSessions(root, { cursor }), (error) => error.code === 'invalid_cursor');
  }
  assert.throws(() => listClaudeCodeSessions([root], { limit: 0 }), TypeError);
});

test('files written at the same moment page by path without repeating or skipping', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-tie-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'projects', 'tie');
  fs.mkdirSync(project, { recursive: true });
  for (const name of ['bbb', 'aaa', 'ccc']) {
    const file = path.join(project, `${name}.jsonl`);
    claudeSession(file, name);
    setMtime(file, 500);
  }
  const seen = [];
  let cursor = null;
  do {
    const page = listClaudeCodeSessions([root], { cursor, limit: 2 });
    seen.push(...page.items.map(item => item.sessionId));
    cursor = page.nextCursor;
  } while (cursor !== null);
  assert.deepEqual(seen, ['aaa', 'bbb', 'ccc']);
});

test('missing session directories produce an empty page', () => {
  const root = path.join(fixtures, 'empty');
  assert.deepEqual(listClaudeCodeSessions([root]), { items: [], skippedFiles: 0, nextCursor: null });
  assert.deepEqual(listCodexSessions(root), { items: [], skippedFiles: 0, nextCursor: null });
});

test('a Codex title comes from her words even when generated openings share the message', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-codex-title-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const day = path.join(root, 'sessions', '2026', '01', '04');
  fs.mkdirSync(day, { recursive: true });
  const row = (payload) => JSON.stringify({ timestamp: '2026-01-04T00:00:00.000Z', type: 'response_item', payload });
  const meta = JSON.stringify({
    timestamp: '2026-01-04T00:00:00.000Z', type: 'session_meta', payload: { id: 'codex-plugins', cwd: '/fake/plugins' },
  });
  const plugins = row({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<recommended_plugins>plugins</recommended_plugins>' }] });
  const mixed = row({
    type: 'message',
    role: 'user',
    content: [
      { type: 'input_text', text: '<environment_context>generated</environment_context>' },
      { type: 'input_text', text: 'Her real plugins request' },
    ],
  });
  fs.writeFileSync(path.join(day, 'rollout-plugins.jsonl'), `${[meta, plugins, mixed].join('\n')}\n`);

  const result = listCodexSessions(root);
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].title, 'Her real plugins request');
});

test('Claude Code lists every home it is given and each real directory once', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-claude-homes-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = path.join(root, 'home-one');
  const second = path.join(root, 'home-two');
  for (const [home, sessionId] of [[first, 'cc-one'], [second, 'cc-two']]) {
    const project = path.join(home, 'projects', 'project');
    fs.mkdirSync(project, { recursive: true });
    claudeSession(path.join(project, 'session.jsonl'), sessionId);
  }
  const link = path.join(root, 'home-one-link');
  fs.symlinkSync(first, link);

  const result = listClaudeCodeSessions([first, link, second], { limit: 10 });
  assert.deepEqual(result.items.map((item) => item.sessionId).sort(), ['cc-one', 'cc-two']);
  assert.equal(result.items.length, 2);
  assert.deepEqual(result.nextCursor, null);
});

function piSession(file, { id, cwd, texts, name = null }) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const session = SessionManager.create(cwd, path.dirname(file), { id });
  texts.forEach((text, index) => {
    session.appendMessage({
      role: index % 2 === 0 ? 'user' : 'assistant',
      content: [{ type: 'text', text }],
    });
  });
  if (name !== null) session.appendSessionInfo(name);
  fs.renameSync(session.sessionFile, file);
}

function windowsPiSession(file, { id, cwd, texts }) {
  const scratch = path.join(path.dirname(file), `${id}.scratch.jsonl`);
  piSession(scratch, { id, cwd: '/fake/terminal', texts });
  const rows = fs.readFileSync(scratch, 'utf8').trimEnd().split('\n').map((line) => JSON.parse(line));
  fs.rmSync(scratch);
  rows[0].cwd = cwd;
  fs.writeFileSync(file, `${rows.map((row) => JSON.stringify(row)).join('\r\n')}\r\n`);
}

test('pi sessions come from app windows and terminal pi, each directory once, named or titled', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-list-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const appSessions = path.join(root, 'work', '.mousecrew', 'sessions');
  const appOpen = path.join(appSessions, 'window-open');
  const appClosed = path.join(appSessions, 'window-closed');
  const terminalRoot = path.join(root, 'pi-agent', 'sessions');
  const terminal = path.join(terminalRoot, '--Users-fake-work--');
  for (const directory of [appOpen, appClosed, terminal]) fs.mkdirSync(directory, { recursive: true });

  const named = path.join(appOpen, '2026-01-01_aaa.jsonl');
  piSession(named, { id: 'pi-open', cwd: '/fake/open', texts: ['HER-FIRST-WORD', 'ANSWER-ONE'], name: 'Named by her' });
  const closed = path.join(appClosed, '2026-01-01_bbb.jsonl');
  piSession(closed, { id: 'pi-closed', cwd: '/fake/closed', texts: [`  HER   CLOSED ${'x'.repeat(60)}`] });
  const direct = path.join(terminal, '2026-01-01_ccc.jsonl');
  windowsPiSession(direct, { id: 'pi-terminal', cwd: 'C:\\fake\\terminal', texts: ['HER-TERMINAL'] });
  const noMessages = path.join(appOpen, '2026-01-01_ddd.jsonl');
  fs.writeFileSync(noMessages, JSON.stringify({ type: 'session', version: 3, id: 'pi-empty', cwd: '/fake/empty' }));
  fs.writeFileSync(path.join(appOpen, 'notes.txt'), 'not a session');

  setMtime(named, 400);
  setMtime(closed, 300);
  setMtime(direct, 200);
  setMtime(noMessages, 500);

  const link = path.join(root, 'sessions-link');
  fs.symlinkSync(appSessions, link);
  const result = listPiSessions([appSessions, link, terminalRoot], { limit: 10 });

  assert.equal(result.skippedFiles, 0);
  assert.deepEqual(result.items.map((item) => item.path), [named, closed, direct]);
  assert.deepEqual(result.items.map((item) => item.sessionId), ['pi-open', 'pi-closed', 'pi-terminal']);
  assert.equal(result.items[0].title, 'Named by her');
  assert.equal(Array.from(result.items[1].title).length, 40);
  assert.ok(result.items[1].title.startsWith('HER CLOSED'));
  assert.equal(result.items[2].title, 'HER-TERMINAL');
  assert.equal(result.items[2].cwd, 'C:\\fake\\terminal');
  assert.equal(result.items[0].source, 'pi');
  assert.equal(result.items[0].messageCount, null);
  assert.equal(result.items[0].sizeBytes, fs.statSync(named).size);
  const namedRows = fs.readFileSync(named, 'utf8').trimEnd().split('\n');
  assert.equal(result.items[0].updatedAt, JSON.parse(namedRows[namedRows.length - 1]).timestamp);
  assert.deepEqual(result.nextCursor, null);

  const firstPage = listPiSessions([appSessions], { limit: 1 });
  assert.deepEqual(firstPage.items.map((item) => item.sessionId), ['pi-open']);
  assert.deepEqual(listPiSessions([appSessions], { cursor: firstPage.nextCursor, limit: 10 }).items
    .map((item) => item.sessionId), ['pi-closed']);
  assert.deepEqual(listPiSessions([path.join(root, 'missing')]), { items: [], skippedFiles: 0, nextCursor: null });
  assert.throws(() => listPiSessions('not-a-list'), TypeError);
  assert.throws(() => listPiSessions(['']), TypeError);
});

test('a pi session renamed after it grew past the sampled head and tail still lists the latest name', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-pi-rename-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, 'work', '.mousecrew', 'sessions', 'window-open');
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, '2026-01-01_renamed.jsonl');
  const session = SessionManager.create('/fake/renamed', directory, { id: 'pi-renamed' });
  const filler = '长'.repeat(2000);
  session.appendMessage({ role: 'user', content: [{ type: 'text', text: 'HER-FIRST-WORD' }] });
  for (let index = 0; index < 60; index += 1) {
    session.appendMessage({ role: index % 2 === 0 ? 'assistant' : 'user', content: [{ type: 'text', text: `${filler}-${index}` }] });
  }
  session.appendSessionInfo('改名以后的名字');
  for (let index = 0; index < 40; index += 1) {
    session.appendMessage({ role: index % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text: `${filler}-late-${index}` }] });
  }
  fs.renameSync(session.sessionFile, file);

  const bytes = fs.readFileSync(file);
  const renamedAt = bytes.indexOf(Buffer.from('"session_info"'));
  assert.ok(renamedAt > 256 * 1024, `改名那行要落在头 256K 之后，实际在 ${renamedAt}`);
  assert.ok(bytes.length - renamedAt > 64 * 1024, `改名那行要落在尾 64K 之前，离尾 ${bytes.length - renamedAt}`);
  const native = SessionManager.open(file, directory);
  assert.equal(native.getSessionName(), '改名以后的名字');

  const [item] = listPiSessions([path.join(root, 'work', '.mousecrew', 'sessions')], { limit: 10 }).items;
  assert.equal(item.sessionId, 'pi-renamed');
  assert.equal(item.title, '改名以后的名字');

  native.appendSessionInfo('');
  const [cleared] = listPiSessions([path.join(root, 'work', '.mousecrew', 'sessions')], { limit: 10 }).items;
  assert.equal(SessionManager.open(file, directory).getSessionName(), undefined);
  assert.equal(cleared.title, 'HER-FIRST-WORD');
});
