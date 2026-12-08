const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const createProjectCandidates = require('../src/lib/project-candidates');
const claudeProjectDirectory = require('../kit/import/claudeProjectDirectory');
const { temporaryRoot } = require('./server-cli-fixture.cjs');
const { createRepo, writeCodex } = require('./project-discovery-helpers.cjs');

const uuid = index => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
function fixture(t) {
  const { root: temporary } = temporaryRoot(t);
  const root = fs.realpathSync(temporary);
  const claude = path.join(root, 'claude');
  const codex = path.join(root, 'codex');
  const options = {
    getWorkspaces: () => [], getAgents: () => [], projects: { attachedRepos: () => [] },
    homeDir: path.join(root, 'home'), env: { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex },
  };
  return { root, claude, codex, options };
}

function countReads() {
  const reads = { stat: [], readdir: [], open: [] };
  const originals = {};
  for (const method of Object.keys(reads)) {
    originals[method] = fs.promises[method];
    fs.promises[method] = (file, ...args) => {
      reads[method].push(String(file));
      return originals[method](file, ...args);
    };
  }
  return { reads, restore() { Object.assign(fs.promises, originals); } };
}

test('Claude discovery stats each project folder once with 10, 1000 or 5000 sessions and never lists inside', async t => {
  const h = fixture(t);
  const repos = Array.from({ length: 3 }, (_, index) => createRepo(path.join(h.root, `repo${index}`)));
  const folders = repos.map(repo => path.join(h.claude, 'projects', claudeProjectDirectory(repo)));
  folders.forEach(folder => fs.mkdirSync(folder, { recursive: true }));
  const totals = [];
  let previous = 0;
  for (const count of [10, 1000, 5000]) {
    for (const folder of folders) {
      for (let index = previous; index < count; index++) fs.writeFileSync(path.join(folder, `${uuid(index)}.jsonl`), 'private');
    }
    previous = count;
    const meter = countReads();
    try {
      await fs.promises.stat(path.join(folders[0], `${uuid(0)}.jsonl`));
      await fs.promises.readdir(folders[0]);
      assert.equal(meter.reads.stat.length, 1);
      assert.equal(meter.reads.readdir.length, 1);
      Object.values(meter.reads).forEach(values => { values.length = 0; });
      const result = await createProjectCandidates(h.options).discover('yes');
      assert.deepEqual(result.candidates.map(item => item.repo).sort(), repos.sort());
      assert.equal(meter.reads.stat.filter(file => folders.includes(file)).length, 3);
      assert.equal(meter.reads.stat.filter(file => folders.includes(path.dirname(file))).length, 0);
      assert.equal(meter.reads.readdir.filter(file => folders.includes(file)).length, 0);
      totals.push({ stat: meter.reads.stat.length, readdir: meter.reads.readdir.length });
    } finally { meter.restore(); }
  }
  assert.deepEqual(totals, [totals[0], totals[0], totals[0]]);
  t.diagnostic(`Claude 10/1000/5000 sessions per project: ${JSON.stringify(totals)}`);
});

test('a new session changes the directory mtime while appending an old session keeps the candidate at the directory mtime', async t => {
  const h = fixture(t);
  const repo = createRepo(path.join(h.root, 'repo'));
  const folder = path.join(h.claude, 'projects', claudeProjectDirectory(repo));
  fs.mkdirSync(folder, { recursive: true });
  const old = new Date('2026-01-01T00:00:00Z');
  fs.utimesSync(folder, old, old);
  const before = fs.statSync(folder).mtimeMs;
  const session = path.join(folder, `${uuid(1)}.jsonl`);
  fs.writeFileSync(session, 'first');
  assert.ok(fs.statSync(folder).mtimeMs > before, 'creating a session must update directory mtime on this filesystem');
  fs.utimesSync(folder, old, old);
  fs.appendFileSync(session, '\ncontinued');
  const result = await createProjectCandidates(h.options).discover('yes');
  assert.equal(fs.statSync(folder).mtimeMs, before);
  assert.ok(fs.statSync(session).mtimeMs > before);
  assert.equal(result.candidates[0].lastActiveAt, old.toISOString());
});

test('Codex discovery reads only 500 first lines from the newest days out of 2000 rollouts over 40 days', async t => {
  const h = fixture(t);
  const repo = createRepo(path.join(h.root, 'repo'));
  const days = [];
  for (let day = 0; day < 40; day++) {
    const date = new Date(Date.UTC(2026, 10, 20 - day));
    days.push(path.join(h.codex, 'sessions', ...date.toISOString().slice(0, 10).split('-')));
    for (let session = 0; session < 50; session++) {
      writeCodex(h.codex, { cwd: repo, timestamp: new Date(+date + session * 1000).toISOString() }, date);
    }
  }
  const today = days[0];
  fs.writeFileSync(path.join(today, 'notes.jsonl'), 'not a rollout');
  fs.mkdirSync(path.join(today, 'rollout-directory.jsonl'));
  const meter = countReads();
  let result;
  try { result = await createProjectCandidates(h.options).discover('yes'); }
  finally { meter.restore(); }
  assert.deepEqual(result.candidates.map(item => item.repo), [repo]);
  assert.deepEqual(result.skipped, []);
  assert.equal(meter.reads.stat.filter(file => path.basename(file).startsWith('rollout-')).length, 0);
  assert.equal(meter.reads.open.length, 500);
  assert.deepEqual(meter.reads.readdir.filter(file => days.includes(file)), days.slice(0, 10));
  assert.ok(meter.reads.open.every(file => days.slice(0, 10).includes(path.dirname(file))));
  t.diagnostic(`Codex rollout stat=0, first-line open=${meter.reads.open.length}, day readdir=10/40`);
});

test('unreadable Codex days are counted and skipped while a deadline still reports timeout', async t => {
  const h = fixture(t);
  const repo = createRepo(path.join(h.root, 'repo'));
  const good = writeCodex(h.codex, { cwd: repo, timestamp: '2026-01-01T00:00:00Z' }, new Date('2026-01-01'));
  const badDays = ['02', '03'].map(day => path.join(h.codex, 'sessions', '2026', '01', day));
  badDays.forEach(day => fs.mkdirSync(day));
  const readdir = fs.promises.readdir;
  let timed = false;
  fs.promises.readdir = (directory, ...args) => {
    const index = badDays.indexOf(String(directory));
    if (index >= 0) return Promise.reject(Object.assign(new Error('source read failed'),
      { code: timed ? 'source_timeout' : index === 0 ? 'EACCES' : 'EIO' }));
    return readdir(directory, ...args);
  };
  try {
    const result = await createProjectCandidates(h.options).discover('yes');
    assert.deepEqual(result.candidates.map(item => item.repo), [repo]);
    assert.deepEqual(result.skipped, [{ source: 'codex', reason: 'unreadable', count: 1 },
      { source: 'codex', reason: 'denied', count: 1 }]);
    timed = true;
    const timeout = await createProjectCandidates(h.options).discover('yes');
    assert.deepEqual(timeout.skipped, [{ source: 'codex', reason: 'timeout', count: 1 }]);
    assert.equal(fs.existsSync(good), true);
  } finally { fs.promises.readdir = readdir; }
});

test('the oldest of 600 Codex sessions stays out even when its mtime is newest', async t => {
  const h = fixture(t);
  const oldRepo = createRepo(path.join(h.root, 'old'));
  const recentRepo = createRepo(path.join(h.root, 'recent'));
  for (let index = 0; index < 600; index++) {
    const date = new Date(Date.UTC(2026, 0, 1, 0, 0, index));
    writeCodex(h.codex, { cwd: index === 0 ? oldRepo : recentRepo, timestamp: date.toISOString() }, index === 0 ? new Date('2026-12-01') : date);
  }
  const result = await createProjectCandidates(h.options).discover('yes');
  assert.deepEqual(result.candidates.map(item => item.repo), [recentRepo]);
});

test('candidate responses keep the newest 100 repositories in the existing order', async t => {
  const h = fixture(t);
  const repos = Array.from({ length: 120 }, (_, index) => {
    const repo = path.join(h.root, `repo${index}`);
    fs.mkdirSync(repo);
    const date = new Date(Date.UTC(2026, 0, 1, 0, 0, index));
    fs.utimesSync(repo, date, date);
    return repo;
  });
  const result = await createProjectCandidates({ ...h.options,
    getWorkspaces: () => repos.map(workDir => ({ workDir })), resolveRepo: async directory => directory,
  }).discover('unasked');
  assert.deepEqual(result.candidates.map(item => item.repo), repos.slice(20).reverse());
});
