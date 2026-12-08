'use strict';

// Each ACP family's own way to copy a stored session under a new id: Kiro's JSON + JSONL pair,
// Antigravity's per-conversation sqlite. Shapes follow the families' real files (key, table and
// column names only); every refusal leaves the original bytes alone.

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const kiro = require('../src/lib/runners/acp-kiro-session-copy');
const antigravity = require('../src/lib/runners/acp-antigravity-session-copy');
const { temporaryRoot } = require('./server-cli-fixture.cjs');

const tempDir = t => temporaryRoot(t).home;
const hash = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const hashes = (dir, names) => Object.fromEntries(names.filter(name => fs.existsSync(path.join(dir, name)))
  .map(name => [name, hash(path.join(dir, name))]));

function kiroSession(root, id, { title = 'fixture', turns = '{"kind":"Prompt","content":"第一句"}\n' } = {}) {
  fs.mkdirSync(root, { recursive: true });
  const text = JSON.stringify({ session_id: id, cwd: '/work', created_at: '2026-12-04T00:00:00Z',
    updated_at: '2026-12-04T00:00:01Z', title, session_created_reason: 'new',
    session_state: { rts_model_state: { conversation_id: id, model_id: 'fixture', note: 'ünïcode — 原样' } } }, null, 2);
  fs.writeFileSync(path.join(root, `${id}.json`), text);
  fs.writeFileSync(path.join(root, `${id}.jsonl`), turns);
  return text;
}

test('Kiro copy: both ids become the copy id, everything else byte for byte, the original untouched', t => {
  const root = tempDir(t), id = crypto.randomUUID(), copy = crypto.randomUUID();
  const text = kiroSession(root, id);
  const before = hashes(root, [`${id}.json`, `${id}.jsonl`]);
  kiro.copySession(root, id, copy);
  const copied = fs.readFileSync(path.join(root, `${copy}.json`), 'utf8');
  assert.equal(copied, text.split(id).join(copy), 'only the two ids changed, nothing re-encoded');
  const parsed = JSON.parse(copied);
  assert.equal(parsed.session_id, copy);
  assert.equal(parsed.session_state.rts_model_state.conversation_id, copy);
  assert.equal(copied.includes(id), false);
  assert.deepEqual(fs.readFileSync(path.join(root, `${copy}.jsonl`)), fs.readFileSync(path.join(root, `${id}.jsonl`)));
  assert.deepEqual(hashes(root, [`${id}.json`, `${id}.jsonl`]), before);
});

for (const [name, make] of [
  ['the id in a third place', (root, id) => kiroSession(root, id, { title: `会话 ${id}` })],
  ['the id inside the turns', (root, id) => kiroSession(root, id, { turns: `{"session":"${id}"}\n` })],
  ['a model state naming another conversation', (root, id) => {
    kiroSession(root, id);
    const file = path.join(root, `${id}.json`);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.session_state.rts_model_state.conversation_id = crypto.randomUUID();
    saved.title = id;
    fs.writeFileSync(file, JSON.stringify(saved));
  }],
]) test(`Kiro copy refuses a layout it does not know: ${name}`, t => {
  const root = tempDir(t), id = crypto.randomUUID(), copy = crypto.randomUUID();
  make(root, id);
  const before = hashes(root, [`${id}.json`, `${id}.jsonl`]);
  assert.throws(() => kiro.copySession(root, id, copy));
  assert.equal(fs.existsSync(path.join(root, `${copy}.json`)), false, 'no copy that could be loaded');
  assert.deepEqual(hashes(root, [`${id}.json`, `${id}.jsonl`]), before);
});

test('Kiro copy never overwrites a file already under the copy id', t => {
  const root = tempDir(t), id = crypto.randomUUID(), copy = crypto.randomUUID();
  kiroSession(root, id);
  fs.writeFileSync(path.join(root, `${copy}.json`), 'SOMEONE ELSE');
  assert.throws(() => kiro.copySession(root, id, copy), /已经存在/);
  assert.equal(fs.readFileSync(path.join(root, `${copy}.json`), 'utf8'), 'SOMEONE ELSE');
});

test('Kiro removeCopy deletes the copy id files only, and a missing directory is nothing to do', t => {
  const root = tempDir(t), id = crypto.randomUUID(), copy = crypto.randomUUID();
  kiroSession(root, id);
  kiro.copySession(root, id, copy);
  fs.writeFileSync(path.join(root, `${copy}.lock`), '');
  kiro.removeCopy(root, copy);
  assert.deepEqual(fs.readdirSync(root).sort(), [`${id}.json`, `${id}.jsonl`].sort());
  assert.doesNotThrow(() => kiro.removeCopy(path.join(root, 'missing'), copy));
});

test('Kiro writeTarget names a create only, resolved from the work directory', () => {
  const cfg = { workDir: path.resolve('/work') };
  assert.equal(kiro.writeTarget({ toolCall: { rawInput: { command: 'create', path: 'a/b.md', content: 'x' } } }, cfg),
    path.resolve('/work/a/b.md'));
  assert.equal(kiro.writeTarget({ toolCall: { rawInput: { command: 'create', path: '/abs/h.md' } } }, cfg),
    path.resolve('/abs/h.md'));
  assert.equal(kiro.writeTarget({ toolCall: { rawInput: { command: 'str_replace', path: '/abs/h.md' } } }, cfg), null);
  assert.equal(kiro.writeTarget({ toolCall: { rawInput: { command: 'create', path: 7 } } }, cfg), null);
  assert.equal(kiro.writeTarget({ toolCall: { rawInput: { command: 'create', path: '/abs/h.md' } },
    _meta: { mcpToolIdentity: { serverName: 'mousecrew_memory', toolName: 'memory_add' } } }, cfg), null);
});

test('Kiro read-only permission uses the raw read operations or the matching native tool update, never an MCP identity or command', () => {
  const read = require('./fixtures/acp-prewrite-read-requests.json').kiro;
  assert.equal(kiro.readOnlyTool(read), 'read');
  for (const name of ['read', 'glob', 'grep']) {
    assert.equal(kiro.readOnlyTool({ toolCall: { rawInput: {} } }, name), name);
    assert.equal(kiro.readOnlyTool({ toolCall: { rawInput: { command: 'create' } } }, name), null);
    assert.equal(kiro.readOnlyTool({ ...read, _meta: { mcpToolIdentity: { serverName: 'x' } } }, name), null);
  }
  assert.equal(kiro.readOnlyTool({ toolCall: { title: 'read', rawInput: {} } }), null);
  assert.equal(kiro.readOnlyTool({ toolCall: { rawInput: { operations: [] } } }), null);
  assert.equal(kiro.readOnlyTool({ toolCall: { rawInput: { operations: [{ mode: 'create', path: 'x' }] } } }), null);
  assert.equal(antigravity.readOnlyTool({ toolCall: require('./fixtures/acp-prewrite-read-requests.json').antigravity }), 'read_file');
  assert.equal(antigravity.readOnlyTool({ toolCall: { name: 'write_file' } }), null);
  assert.equal(antigravity.readOnlyTool({ toolCall: { name: 'mcp_mousecrew_memory_read_file' } }), null);
});

test('the data root follows the window environment layers the ACP process is spawned with', () => {
  const homeKey = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  const workDir = path.resolve('/work');
  const cfg = (windowEnv, acpEnv) => ({ workDir, env: windowEnv, acp: { provider: 'kiro', env: acpEnv } });
  assert.equal(kiro.dataRoot(cfg({ [homeKey]: '/window-home' }, { [homeKey]: '/acp-home' })),
    path.join(path.resolve('/acp-home'), '.kiro', 'sessions', 'cli'));
  assert.equal(kiro.dataRoot(cfg({ [homeKey]: '/window-home' }, {})),
    path.join(path.resolve('/window-home'), '.kiro', 'sessions', 'cli'));
  assert.equal(antigravity.dataRoot(cfg({}, { [homeKey]: 'relative-home' })),
    path.join(workDir, 'relative-home', '.gemini', 'antigravity-cli'));
});

const framed = (id, tail = '') => Buffer.concat([Buffer.from([0x0a, Buffer.byteLength(id)]), Buffer.from(id), Buffer.from(tail)]);

function antigravityConversation(root, id, { keepOpen = false, ftsWithId = false } = {}) {
  const file = path.join(root, 'conversations', `${id}.db`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;
    CREATE TABLE trajectory_metadata_blob (id TEXT PRIMARY KEY, data BLOB);
    CREATE TABLE executor_metadata (id INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE battle_mode_infos (id INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT, trajectory_type INTEGER, source INTEGER);
    CREATE TABLE parent_references (id INTEGER PRIMARY KEY, data BLOB);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, metadata BLOB, step_payload BLOB);
    CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB, size INTEGER);`);
  db.prepare('INSERT INTO trajectory_metadata_blob VALUES (?, ?)').run(crypto.randomUUID(), framed(id));
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?, 1, 1)').run(crypto.randomUUID(), id);
  db.prepare('INSERT INTO steps (metadata, step_payload) VALUES (?, ?)').run(framed(id), framed(id, 'STEP-ONE'));
  db.prepare('INSERT INTO gen_metadata (data, size) VALUES (?, 3)').run(framed(id));
  if (ftsWithId) {
    db.exec('CREATE VIRTUAL TABLE notes USING fts5(body)');
    db.prepare('INSERT INTO notes VALUES (?)').run(`note for ${id}`);
  }
  if (keepOpen) {
    db.prepare('INSERT INTO steps (metadata, step_payload) VALUES (?, ?)').run(framed(id), framed(id, 'ONLY-IN-WAL'));
    return { file, db };
  }
  db.close();
  return { file, db: null };
}
const conversationFiles = (root, id) => [`${id}.db`, `${id}.db-wal`];
// Reading a cleanly closed WAL database read-only leaves an empty -wal and a -shm beside it, as any
// SQLite reader does; the files that hold the conversation keep every byte.
function assertOriginalUntouched(directory, id, before) {
  const after = hashes(directory, conversationFiles(directory, id));
  for (const [name, digest] of Object.entries(before)) assert.equal(after[name], digest, name);
  const wal = path.join(directory, `${id}.db-wal`);
  if (!before[`${id}.db-wal`] && fs.existsSync(wal)) assert.equal(fs.statSync(wal).size, 0, 'at most an empty -wal');
}

function readCopy(root, copy) {
  const db = new DatabaseSync(path.join(root, 'conversations', `${copy}.db`), { readOnly: true });
  try {
    return {
      journal: db.prepare('PRAGMA journal_mode').get().journal_mode,
      cascade: db.prepare('SELECT cascade_id, typeof(cascade_id) AS type FROM trajectory_meta').all()
        .map(row => ({ ...row })),
      steps: db.prepare('SELECT metadata, step_payload, typeof(step_payload) AS type FROM steps ORDER BY idx').all()
        .map(row => ({ metadata: Buffer.from(row.metadata), payload: Buffer.from(row.step_payload), type: row.type })),
      gen: Buffer.from(db.prepare('SELECT data FROM gen_metadata').get().data),
      blob: Buffer.from(db.prepare('SELECT data FROM trajectory_metadata_blob').get().data),
    };
  } finally { db.close(); }
}

test('Antigravity copy: every id is swapped at the same length, types kept, wal kept, the original untouched', t => {
  const root = tempDir(t), id = crypto.randomUUID(), copy = crypto.randomUUID();
  antigravityConversation(root, id);
  const directory = path.join(root, 'conversations');
  const before = hashes(directory, conversationFiles(root, id));
  antigravity.copySession(root, id, copy);
  const read = readCopy(root, copy);
  assert.equal(read.journal, 'wal');
  assert.deepEqual(read.cascade, [{ cascade_id: copy, type: 'text' }]);
  assert.deepEqual(read.steps[0].metadata, framed(copy), 'the protobuf length prefix still frames the id');
  assert.deepEqual(read.steps[0].payload, framed(copy, 'STEP-ONE'));
  assert.equal(read.steps[0].type, 'blob');
  assert.deepEqual(read.gen, framed(copy));
  assert.deepEqual(read.blob, framed(copy));
  assertOriginalUntouched(directory, id, before);
});

test('Antigravity copy reads what the running CLI still holds in the -wal, and leaves its files alone', t => {
  const root = tempDir(t), id = crypto.randomUUID(), copy = crypto.randomUUID();
  const { db } = antigravityConversation(root, id, { keepOpen: true });
  t.after(() => db.close());
  const directory = path.join(root, 'conversations');
  assert.ok(fs.statSync(path.join(directory, `${id}.db-wal`)).size > 0, 'the newest step is only in the -wal');
  const before = hashes(directory, conversationFiles(root, id));
  antigravity.copySession(root, id, copy);
  assert.deepEqual(readCopy(root, copy).steps.map(step => step.payload), [framed(copy, 'STEP-ONE'), framed(copy, 'ONLY-IN-WAL')]);
  assertOriginalUntouched(directory, id, before);
});

test('Antigravity copy refuses an id it cannot swap cleanly: in a virtual table, or of another length', t => {
  const root = tempDir(t), id = crypto.randomUUID(), copy = crypto.randomUUID();
  antigravityConversation(root, id, { ftsWithId: true });
  const directory = path.join(root, 'conversations');
  const before = hashes(directory, conversationFiles(root, id));
  assert.throws(() => antigravity.copySession(root, id, copy), /还有旧会话编号/);
  assert.throws(() => antigravity.copySession(root, id, `${copy}-x`), /长度不同/);
  assertOriginalUntouched(directory, id, before);
  antigravity.removeCopy(root, copy);
  assert.equal(fs.existsSync(path.join(directory, `${copy}.db`)), false, 'the refused copy is removable');
});

test('Antigravity removeCopy deletes copy entries in every first-level folder and its index rows, nothing else', t => {
  const root = tempDir(t), id = crypto.randomUUID(), copy = crypto.randomUUID();
  antigravityConversation(root, id);
  antigravity.copySession(root, id, copy);
  for (const owner of [id, copy]) {
    fs.mkdirSync(path.join(root, 'brain', owner), { recursive: true });
    fs.writeFileSync(path.join(root, 'brain', owner, 'task.md'), owner);
    fs.mkdirSync(path.join(root, 'annotations'), { recursive: true });
    fs.writeFileSync(path.join(root, 'annotations', `${owner}.pbtxt`), owner);
    fs.mkdirSync(path.join(root, 'implicit'), { recursive: true });
    fs.writeFileSync(path.join(root, 'implicit', `${owner}.bin`), owner);
  }
  fs.writeFileSync(path.join(root, 'conversations', `${copy}.db-wal`), '');
  fs.writeFileSync(path.join(root, 'settings.json'), '{}');
  const index = new DatabaseSync(path.join(root, 'conversation_summaries.db'));
  index.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, summary TEXT);
    CREATE TABLE conversation_parents (conversation_id TEXT, parent_id TEXT);
    CREATE TABLE other_rows (id TEXT);
    CREATE VIRTUAL TABLE conversations_fts USING fts5(conversation_id UNINDEXED, summary);`);
  for (const owner of [id, copy]) {
    index.prepare('INSERT INTO conversation_summaries VALUES (?, ?)').run(owner, 's');
    index.prepare('INSERT INTO conversation_parents VALUES (?, NULL)').run(owner);
    index.prepare('INSERT INTO conversations_fts VALUES (?, ?)').run(owner, 'summary text');
    index.prepare('INSERT INTO other_rows VALUES (?)').run(owner);
  }
  t.after(() => index.close());
  antigravity.removeCopy(root, copy);
  const left = folder => fs.readdirSync(path.join(root, folder)).sort();
  assert.deepEqual(left('conversations').filter(name => name.startsWith(copy)), []);
  assert.ok(left('conversations').includes(`${id}.db`));
  assert.deepEqual(left('brain'), [id]);
  assert.deepEqual(left('annotations'), [`${id}.pbtxt`]);
  assert.deepEqual(left('implicit'), [`${id}.bin`]);
  assert.ok(fs.existsSync(path.join(root, 'settings.json')));
  const owners = table => index.prepare(`SELECT ${table === 'other_rows' ? 'id' : 'conversation_id'} AS owner FROM ${table}`)
    .all().map(row => row.owner).sort();
  for (const table of ['conversation_summaries', 'conversation_parents', 'conversations_fts']) {
    assert.deepEqual(owners(table), [id], table);
  }
  assert.deepEqual(owners('other_rows'), [copy, id].sort(), 'tables without conversation_id are not touched');
  assert.equal(index.prepare("SELECT count(*) AS n FROM conversations_fts WHERE conversations_fts MATCH 'summary'").get().n, 1,
    'the full-text index still answers for the original only');
  assert.doesNotThrow(() => antigravity.removeCopy(path.join(root, 'missing'), copy));
});

test('Antigravity writeTarget reads the raw write_file path, however long the content ahead of it', () => {
  const cfg = { workDir: path.resolve('/work') };
  const long = 'x'.repeat(5000);
  assert.equal(antigravity.writeTarget({ toolCall: { name: 'write_file', rawInput: { Content: long, Path: '/abs/h.md' } } }, cfg),
    path.resolve('/abs/h.md'));
  assert.equal(antigravity.writeTarget({ toolCall: { name: 'write_file', rawInput: { Content: 'x', Path: 'rel/h.md' } } }, cfg),
    path.resolve('/work/rel/h.md'));
  assert.equal(antigravity.writeTarget({ toolCall: { name: 'run_command', rawInput: { Path: '/abs/h.md' } } }, cfg), null);
  assert.equal(antigravity.writeTarget({ toolCall: { name: 'write_file', rawInput: { Content: 'x' } } }, cfg), null);
});
