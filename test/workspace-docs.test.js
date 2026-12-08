'use strict';

require('./clean-caller-env');
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { createWorkspacesRouter } = require('../src/routes/workspaces');
const { createWorkspaceBrain } = require('../src/lib/workspace-brain');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const { createApiV1 } = require('../src/lib/api-v1');
const { APP_DOCS, DOC_FILES, DOC_LIMIT, HISTORY_DIRECTORY, MAIN_AGENT_SWITCH } = require('../src/lib/workspace-docs');
const { useMainAgent } = require('../src/lib/runners/main-agent-workspace');
const { buildAcpSystemPrompt, buildClaudeSystemPrompt, buildPiSystemPrompt } = require('../src/lib/runners/system-prompt');
const { capabilitiesFor, runnerNames } = require('../src/lib/runner-capabilities');
const { assertOnPosix } = require('./posix-only');

const SERVER_TOKEN = 'workspace-docs-server';
const PHONE_TOKEN = 'workspace-docs-phone';

function makeRosterStore(workspaces) {
  return {
    roster: [], workspaces,
    commitRoster(_roster, next) { workspaces.splice(0, workspaces.length, ...next); },
  };
}

async function rig(t, { onRequest, manager } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-docs-'));
  const workDir = path.join(root, 'workspace');
  fs.mkdirSync(workDir);
  const workspaces = [{ id: 'ws', displayName: 'Workspace', workDir }];
  const rosterStore = makeRosterStore(workspaces);
  const scopedTokens = new ScopedTokenRegistry();
  const phoneKeys = {
    authenticate(token) { return token === PHONE_TOKEN ? { id: 'phone', name: 'Phone' } : null; },
    trackConnection() {},
  };
  const gate = createRequireToken({ loadToken: () => SERVER_TOKEN, scopedTokens, phoneKeys });
  const app = express();
  if (onRequest) app.use(onRequest);
  app.use(createApiV1());
  app.use(express.json({ limit: '2mb' }));
  app.use((req, res, next) => { if (gate(req, res, 'workspace docs')) next(); });
  app.use(createWorkspacesRouter({
    manager: manager || {
      list: () => [], prepareRemove: () => ({ ok: true, saved: true }), runtime: () => ({ stop() {} }), remove: () => true,
    },
    rosterStore,
    validateConfig: () => ({ errors: [] }),
    config: { dbPath: path.join(root, 'data', 'test.db') },
    sideQueue: { workspaceBusy: () => false },
    mainAgent: { read: () => ({ workspace: 'other' }) },
    lifetick: { cancel() {} },
    workspaceBrain: createWorkspaceBrain({ rosterStore, validateConfig: () => null,
      login: { piWindowStartup: () => null, acpWindowStartup: () => null } }),
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;

  t.after(async () => {
    if (server.closeAllConnections) server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    for (const directory of [workDir, path.join(workDir, '.mousecrew'), path.join(workDir, HISTORY_DIRECTORY)]) {
      try { fs.chmodSync(directory, 0o700); } catch { /* absent */ }
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function call(method, route, body, token = SERVER_TOKEN) {
    const headers = {};
    if (token !== null) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(base + route, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    let responseBody = null;
    if (text) {
      try { responseBody = JSON.parse(text); } catch { responseBody = text; }
    }
    return { status: response.status, body: responseBody };
  }

  return { root, workDir, workspaces, rosterStore, scopedTokens, base, call };
}

function doc(root, key) {
  return path.join(root, DOC_FILES[key]);
}

function historyFiles(root) {
  const directory = path.join(root, HISTORY_DIRECTORY);
  return fs.existsSync(directory) ? fs.readdirSync(directory).sort() : [];
}

function backupPattern(file) {
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `^mousecrew-doc--${escaped}--\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}\\.\\d{3}Z--`
      + '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.bak$',
  );
}

function assertOpaque(value, root) {
  assert.equal(JSON.stringify(value).includes(root), false);
}

test('status, full reads, App base reads, missing clears, and unknown workspaces use the HTTP contract', async t => {
  const r = await rig(t);
  fs.writeFileSync(doc(r.workDir, 'system'), 'persona');
  fs.writeFileSync(doc(r.workDir, 'user'), '');
  fs.writeFileSync(doc(r.workDir, 'base'), 'custom base');
  fs.writeFileSync(doc(r.workDir, 'claude'), '@AGENTS.md\n');
  fs.writeFileSync(doc(r.workDir, 'agents'), 'work manual');

  const status = await r.call('GET', '/api/workspaces/ws/docs');
  assert.equal(status.status, 200);
  assert.deepEqual(status.body.docs.system, {
    key: 'system', file: 'SYSTEM.md', state: 'ready', exists: true, empty: false,
    bytes: 7, symlink: false, regular: true, readable: true, tooLarge: false,
  });
  assert.equal(status.body.docs.user.state, 'empty');
  assert.equal(status.body.docs.claude.pointer, true);
  assert.equal(status.body.baseSource, 'workspace');
  assertOpaque(status.body, r.root);

  assert.deepEqual(await r.call('GET', '/api/workspaces/ws/docs/user'), {
    status: 200, body: {
      key: 'user', file: 'USER.md', source: 'workspace', content: '', bytes: 0,
    },
  });
  const full = await r.call('GET', '/api/workspaces/ws/docs/system');
  assert.deepEqual(full, { status: 200, body: {
    key: 'system', file: 'SYSTEM.md', source: 'workspace', content: 'persona', bytes: 7,
  } });
  const appBase = await r.call('GET', '/api/workspaces/ws/docs/base?source=app');
  assert.equal(appBase.status, 200);
  assert.equal(appBase.body.content, fs.readFileSync(APP_DOCS.base, 'utf8'));
  assert.equal(appBase.body.source, 'app');
  assertOpaque(appBase.body, r.root);

  fs.rmSync(doc(r.workDir, 'user'));
  assert.deepEqual(await r.call('DELETE', '/api/workspaces/ws/docs/user'), {
    status: 200, body: { key: 'user', file: 'USER.md', deleted: false, backedUp: null },
  });
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs/user')).body.code, 'doc_missing');
  assert.equal((await r.call('GET', '/api/workspaces/missing/docs')).status, 404);
  assert.equal((await r.call('GET', '/api/workspaces/missing/docs/system')).status, 404);
  assert.equal((await r.call('PUT', '/api/workspaces/missing/docs/system', { content: 'x' })).status, 404);
  assert.equal((await r.call('DELETE', '/api/workspaces/missing/docs/system')).status, 404);
});

test('a workspace uses Claude when its default brain is Claude', async t => {
  const r = await rig(t);
  r.workspaces[0].brain = { runner: 'claude', provider: 'claude', model: 'opus' };
  r.rosterStore.roster.push({ id: 'p', workspace: 'ws', runner: 'pi' });
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs')).body.usesClaude, true);
});

test('one collected Claude side window is enough: it comes back with the same brain', async t => {
  const r = await rig(t);
  r.workspaces[0].brain = { runner: 'pi', provider: 'kimi', model: 'k2' };
  r.rosterStore.roster.push(
    { id: 'main', workspace: 'ws', runner: 'pi' },
    { id: 'side', workspace: 'ws', side: { collected: true } },
  );
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs')).body.usesClaude, true);
});

test('pi, ACP, remote and unknown-runner windows with a non-Claude default brain do not use Claude', async t => {
  const r = await rig(t);
  r.workspaces[0].brain = { runner: 'pi', provider: 'kimi', model: 'k2' };
  r.workspaces.push({ id: 'other', displayName: 'Other', workDir: r.workDir });
  r.rosterStore.roster.push(
    { id: 'main', workspace: 'ws', runner: 'pi' },
    { id: 'kiro', workspace: 'ws', runner: 'acp', acp: { provider: 'kiro' }, side: { collected: true } },
    { id: 'elsewhere', workspace: 'other' },
    { id: 'remote', workspace: 'ws', transport: 'terminal' },
    { id: 'unknown', workspace: 'ws', runner: 'not-a-runner' },
  );
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs')).body.usesClaude, false);
});

test('a default brain the opening path would ignore counts as unset: docs still read, only windows decide', async t => {
  const r = await rig(t);
  for (const brain of [null, {}, { runner: 'claude' }]) {
    r.workspaces[0].brain = brain;
    r.rosterStore.roster.splice(0, Infinity, { id: 'main', workspace: 'ws', runner: 'pi' });
    let read = await r.call('GET', '/api/workspaces/ws/docs');
    assert.equal(read.status, 200); assert.equal(read.body.docs.system.state, 'missing'); assert.equal(read.body.usesClaude, false);
    r.rosterStore.roster.push({ id: 'side', workspace: 'ws', runner: 'claude' });
    read = await r.call('GET', '/api/workspaces/ws/docs');
    assert.equal(read.status, 200); assert.equal(read.body.usesClaude, true);
  }
});

test('claudeDocs is true exactly for the runners whose assembled prompt carries the App third segment', async t => {
  const r = await rig(t);
  const cfg = {
    workDir: r.workDir, workspaceDir: r.workDir, claudeHome: path.join(r.root, 'claude-home'), systemPromptFile: null,
    compactKind: 'work', workspace: 'ws',
  };
  const read = file => fs.readFileSync(file, 'utf8');
  const assembled = {
    claude: id => read(buildClaudeSystemPrompt({ ...cfg, id }).file),
    pi: id => { const built = buildPiSystemPrompt({ ...cfg, id }); return [built.file, ...built.append].map(read).join('\n'); },
    acp: id => buildAcpSystemPrompt({ ...cfg, id }),
    exec: () => '',
  };
  assert.deepEqual(Object.keys(assembled).sort(), runnerNames().sort());
  const appBase = read(APP_DOCS.base);
  for (const [runner, build] of Object.entries(assembled)) {
    assert.equal(build(`pin-${runner}`).includes(appBase), capabilitiesFor(runner).claudeDocs, runner);
  }
});

test('every shipped App document is in the fingerprint table, and a saved copy reads as the App one', async t => {
  const table = require('../kit/seat/factory-fingerprints.json');
  for (const [key, file] of Object.entries(APP_DOCS)) {
    const fingerprint = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    assert.ok(table[key]?.includes(fingerprint),
      `${path.basename(file)} 改过了：把新指纹加进 kit/seat/factory-fingerprints.json 的 ${key}，旧的别删`);
  }
  const r = await rig(t);
  const source = async key => (await r.call('GET', '/api/workspaces/ws/docs')).body[`${key}Source`];
  for (const [key, file] of Object.entries(APP_DOCS)) {
    const factory = fs.readFileSync(file);
    fs.writeFileSync(doc(r.workDir, key), factory);
    assert.equal(await source(key), 'app', `${key}：存的是出厂原文`);
    fs.writeFileSync(doc(r.workDir, key), Buffer.concat([factory, Buffer.from(' ')]));
    assert.equal(await source(key), 'workspace', `${key}：差一个字就是自己的`);
  }
});

test('the main-agent prompt reads its App copy and its switch defaults on, saves, reads back, and rejects other bodies', async t => {
  const r = await rig(t);
  const status = async () => (await r.call('GET', '/api/workspaces/ws/docs')).body;
  const before = await status();
  assert.equal(before.mainAgentSource, 'app');
  assert.equal(before.mainAgentInclude, true);
  assert.deepEqual(before.mainAgent, { workspace: 'other', name: 'other' });
  const app = await r.call('GET', '/api/workspaces/ws/docs/mainAgent?source=app');
  assert.equal(app.body.content, fs.readFileSync(APP_DOCS.mainAgent, 'utf8'));

  assert.deepEqual(await r.call('PUT', '/api/workspaces/ws/docs/mainAgentInclude', { include: false }),
    { status: 200, body: { include: false } });
  assert.equal((await status()).mainAgentInclude, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(r.workDir, MAIN_AGENT_SWITCH), 'utf8')), { include: false });
  for (const body of [{ include: 'no' }, { include: true, extra: 1 }, [true], {}]) {
    assert.equal((await r.call('PUT', '/api/workspaces/ws/docs/mainAgentInclude', body)).status, 400, JSON.stringify(body));
  }
  assert.equal((await status()).mainAgentInclude, false);

  assert.equal((await r.call('PUT', '/api/workspaces/ws/docs/mainAgent', { content: 'own main agent' })).status, 200);
  assert.equal((await status()).mainAgentSource, 'workspace');
  fs.writeFileSync(path.join(r.workDir, MAIN_AGENT_SWITCH), 'not json');
  const broken = await r.call('GET', '/api/workspaces/ws/docs');
  assert.equal(broken.status, 200);
  assert.equal(broken.body.mainAgentInclude, null);
});

test('writes create and atomically replace files, preserve replacement mode, and retain the latest twenty backups', async t => {
  const r = await rig(t);
  const target = doc(r.workDir, 'system');
  const control = path.join(r.workDir, 'control.txt');
  fs.writeFileSync(control, 'control');
  // Windows 上没有 POSIX 权限位，原子替换后的文件照目录继承权限，这几句只在 POSIX 上断。

  const created = await r.call('PUT', '/api/workspaces/ws/docs/system', { content: 'v0' });
  assert.equal(created.status, 200);
  assert.equal(created.body.created, true);
  assert.equal(created.body.backedUp, null);
  assertOnPosix(() => assert.equal(fs.statSync(target).mode & 0o777, fs.statSync(control).mode & 0o777));
  assertOnPosix(() => fs.chmodSync(target, 0o640));

  for (let index = 1; index <= 22; index += 1) {
    const result = await r.call('PUT', '/api/workspaces/ws/docs/system', { content: `v${index}` });
    assert.equal(result.status, 200);
    assert.equal(result.body.created, false);
    assert.match(result.body.backedUp, /^mousecrew-doc--SYSTEM\.md--.+\.bak$/);
  }
  assert.equal(fs.readFileSync(target, 'utf8'), 'v22');
  assertOnPosix(() => assert.equal(fs.statSync(target).mode & 0o777, 0o640));
  const backups = historyFiles(r.workDir);
  assert.equal(backups.length, 20);
  assert.equal(new Set(backups).size, 20);
  const contents = backups.map(name => fs.readFileSync(path.join(r.workDir, HISTORY_DIRECTORY, name), 'utf8'));
  for (let index = 2; index <= 21; index += 1) assert.ok(contents.includes(`v${index}`), `keeps v${index}`);
  assert.ok(backups.every(name => name.includes('SYSTEM.md')));
});

test('backup pruning ignores user files outside the complete App backup shape', async t => {
  const r = await rig(t);
  const target = doc(r.workDir, 'system');
  const directory = path.join(r.workDir, HISTORY_DIRECTORY);
  fs.writeFileSync(target, 'current');
  fs.mkdirSync(directory, { recursive: true });

  const malformed = path.join(directory, 'mousecrew-doc--SYSTEM.md--notes.bak');
  fs.writeFileSync(malformed, 'user notes');
  fs.utimesSync(malformed, new Date(0), new Date(0));
  const malformedMtime = fs.statSync(malformed).mtimeMs;
  for (let index = 0; index < 21; index += 1) {
    const stamp = new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString().replaceAll(':', '-');
    const name = `mousecrew-doc--SYSTEM.md--${stamp}--${crypto.randomUUID()}.bak`;
    fs.writeFileSync(path.join(directory, name), `backup-${index}`);
  }

  assert.equal((await r.call('PUT', '/api/workspaces/ws/docs/system', { content: 'next' })).status, 200);
  assert.equal(fs.readFileSync(malformed, 'utf8'), 'user notes');
  assert.equal(fs.statSync(malformed).mtimeMs, malformedMtime);
  const files = historyFiles(r.workDir);
  assert.equal(files.filter(name => backupPattern(DOC_FILES.system).test(name)).length, 20);
  assert.equal(files.length, 21);
});

test('empty files replace and clear without backups while non-empty clear backs up first', async t => {
  const r = await rig(t);
  fs.writeFileSync(doc(r.workDir, 'user'), '');
  assert.equal((await r.call('PUT', '/api/workspaces/ws/docs/user', { content: 'now full' })).body.backedUp, null);
  assert.deepEqual(historyFiles(r.workDir), []);
  const cleared = await r.call('DELETE', '/api/workspaces/ws/docs/user');
  assert.equal(cleared.status, 200);
  assert.equal(cleared.body.deleted, true);
  assert.match(cleared.body.backedUp, /USER\.md/);
  assert.equal(fs.existsSync(doc(r.workDir, 'user')), false);

  fs.writeFileSync(doc(r.workDir, 'base'), '');
  const emptyClear = await r.call('DELETE', '/api/workspaces/ws/docs/base');
  assert.deepEqual(emptyClear.body, { key: 'base', file: 'BASE-PROMPT.md', deleted: true, backedUp: null });
});

test('symlinks are readable but never writable or clearable, including dangling links', async t => {
  const r = await rig(t);
  const target = path.join(r.root, 'outside.md');
  fs.writeFileSync(target, 'outside');
  const link = doc(r.workDir, 'system');
  fs.symlinkSync(target, link);
  const beforeTarget = fs.statSync(target).mtimeMs;
  const beforeLink = fs.lstatSync(link).mtimeMs;

  const status = await r.call('GET', '/api/workspaces/ws/docs');
  assert.equal(status.body.docs.system.symlink, true);
  assert.equal(status.body.docs.system.state, 'ready');
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs/system')).body.content, 'outside');
  for (const [method, body] of [['PUT', { content: 'changed' }], ['DELETE', undefined]]) {
    const result = await r.call(method, '/api/workspaces/ws/docs/system', body);
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'doc_symlink');
  }
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(target, 'utf8'), 'outside');
  assert.equal(fs.statSync(target).mtimeMs, beforeTarget);
  assert.equal(fs.lstatSync(link).mtimeMs, beforeLink);

  fs.rmSync(link);
  fs.symlinkSync('missing.md', link);
  const broken = await r.call('GET', '/api/workspaces/ws/docs');
  assert.equal(broken.body.docs.system.symlink, true);
  assert.equal(broken.body.docs.system.state, 'unreadable');
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs/system')).body.code, 'doc_unreadable');
  assert.equal((await r.call('PUT', '/api/workspaces/ws/docs/system', { content: 'x' })).body.code, 'doc_symlink');
  assert.equal((await r.call('DELETE', '/api/workspaces/ws/docs/system')).body.code, 'doc_symlink');
});

test('directories, unreadable files, and files removed before open fail without paths or partial content', { skip: process.platform === 'win32' ? 'chmod 000 is a POSIX fixture' : false }, async t => {
  const r = await rig(t);
  const target = doc(r.workDir, 'system');
  fs.mkdirSync(target);
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs')).body.docs.system.state, 'not_file');
  for (const action of [
    () => r.call('GET', '/api/workspaces/ws/docs/system'),
    () => r.call('PUT', '/api/workspaces/ws/docs/system', { content: 'x' }),
    () => r.call('DELETE', '/api/workspaces/ws/docs/system'),
  ]) assert.equal((await action()).body.code, 'doc_not_file');

  fs.rmSync(target, { recursive: true });
  fs.writeFileSync(target, 'private');
  fs.chmodSync(target, 0o000);
  const unreadableStatus = await r.call('GET', '/api/workspaces/ws/docs');
  assert.equal(unreadableStatus.body.docs.system.state, 'unreadable');
  for (const action of [
    () => r.call('GET', '/api/workspaces/ws/docs/system'),
    () => r.call('PUT', '/api/workspaces/ws/docs/system', { content: 'x' }),
    () => r.call('DELETE', '/api/workspaces/ws/docs/system'),
  ]) {
    const result = await action();
    assert.equal(result.body.code, 'doc_unreadable');
    assertOpaque(result.body, r.root);
  }
  fs.chmodSync(target, 0o600);
  assert.equal(fs.readFileSync(target, 'utf8'), 'private');

  const originalRead = fs.readFileSync;
  let removed = false;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    if (!removed && file === target) {
      removed = true;
      fs.unlinkSync(target);
    }
    return originalRead(file, ...args);
  });
  const raced = await r.call('GET', '/api/workspaces/ws/docs/system');
  assert.equal(raced.body.code, 'doc_unreadable');
  assertOpaque(raced.body, r.root);
  t.mock.restoreAll();
});

test('oversize reads refuse whole content while small replacement and clear still work', async t => {
  const r = await rig(t);
  const target = doc(r.workDir, 'base');
  fs.writeFileSync(target, Buffer.alloc(DOC_LIMIT + 1, 97));
  const status = await r.call('GET', '/api/workspaces/ws/docs');
  assert.equal(status.body.docs.base.state, 'too_large');
  assert.equal(status.body.docs.base.bytes, DOC_LIMIT + 1);
  assert.equal(status.body.baseSource, 'workspace');
  const read = await r.call('GET', '/api/workspaces/ws/docs/base');
  assert.equal(read.status, 413);
  assert.equal(read.body.code, 'doc_too_large');
  assert.equal(Object.hasOwn(read.body, 'content'), false);

  const write = await r.call('PUT', '/api/workspaces/ws/docs/base', { content: 'small' });
  assert.equal(write.status, 200);
  assert.match(write.body.backedUp, /BASE-PROMPT\.md/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'small');
  const clear = await r.call('DELETE', '/api/workspaces/ws/docs/base');
  assert.equal(clear.status, 200);
  assert.equal(fs.existsSync(target), false);
});

test('strict keys and bodies reject traversal, aliases, inherited names, non-strings, extras, and oversized input without disk writes', async t => {
  const r = await rig(t);
  for (const route of ['..%2Fx', 'SYSTEM.MD', 'unknown', 'toString', '__proto__', 'constructor', 'hasOwnProperty']) {
    for (const [method, body] of [['GET', undefined], ['PUT', { content: 'x' }], ['DELETE', undefined]]) {
      const result = await r.call(method, `/api/workspaces/ws/docs/${route}`, body);
      assert.equal(result.status, 400, `${method} ${route}`);
      assert.equal(result.body.code, 'invalid_doc_key');
    }
  }
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs/system?source=app')).body.code, 'invalid_doc_source');
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs/base?source=other')).body.code, 'invalid_doc_source');
  for (const body of [{}, { content: 3 }, { content: null }, { content: 'x', extra: true }, []]) {
    const result = await r.call('PUT', '/api/workspaces/ws/docs/system', body);
    assert.equal(result.status, 400);
  }
  const tooLarge = await r.call('PUT', '/api/workspaces/ws/docs/system', { content: '界'.repeat(DOC_LIMIT) });
  assert.equal(tooLarge.status, 413);
  assert.equal(tooLarge.body.code, 'content_too_large');
  assert.equal(fs.existsSync(doc(r.workDir, 'system')), false);
  assert.equal(fs.existsSync(path.join(r.root, 'x')), false);
  assert.deepEqual(fs.readdirSync(r.workDir), []);
});

test('empty document keys stay outside the docs route and leave the workspace untouched', async t => {
  const r = await rig(t);
  const before = fs.readdirSync(r.workDir);
  for (const [method, body] of [['PUT', { content: 'x' }], ['DELETE', undefined]]) {
    assert.equal((await r.call(method, '/api/workspaces/ws/docs/', body)).status, 404);
  }
  assert.deepEqual(fs.readdirSync(r.workDir), before);
  assert.deepEqual(historyFiles(r.workDir), []);
});

test('workspace directories that disappear or become files are refused and never recreated', async t => {
  const r = await rig(t);
  fs.rmSync(r.workDir, { recursive: true });
  for (const action of [
    () => r.call('GET', '/api/workspaces/ws/docs'),
    () => r.call('GET', '/api/workspaces/ws/docs/system'),
    () => r.call('PUT', '/api/workspaces/ws/docs/system', { content: 'x' }),
    () => r.call('DELETE', '/api/workspaces/ws/docs/system'),
  ]) {
    const result = await action();
    assert.equal(result.status, 409);
    assert.equal(result.body.code, 'workspace_unavailable');
  }
  assert.equal(fs.existsSync(r.workDir), false);

  const file = path.join(r.root, 'not-directory');
  fs.writeFileSync(file, 'x');
  r.workspaces[0].workDir = file;
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs')).body.code, 'workspace_unavailable');
  assert.equal(fs.readFileSync(file, 'utf8'), 'x');
});

test('history path conflicts stop writes and deletes before the original changes', { skip: process.platform === 'win32' ? 'directory permissions differ on Windows' : false }, async t => {
  for (const shape of ['mousecrew-file', 'mousecrew-link', 'history-file', 'history-link', 'history-unwritable']) {
    await t.test(shape, async t2 => {
      const r = await rig(t2);
      const target = doc(r.workDir, 'system');
      fs.writeFileSync(target, 'original');
      const mousecrew = path.join(r.workDir, '.mousecrew');
      const history = path.join(r.workDir, HISTORY_DIRECTORY);
      const outside = path.join(r.root, 'outside-history');
      if (shape === 'mousecrew-file') fs.writeFileSync(mousecrew, 'not a dir');
      else if (shape === 'mousecrew-link') { fs.mkdirSync(outside); fs.symlinkSync(outside, mousecrew); }
      else {
        fs.mkdirSync(mousecrew);
        if (shape === 'history-file') fs.writeFileSync(history, 'not a dir');
        if (shape === 'history-link') { fs.mkdirSync(outside); fs.symlinkSync(outside, history); }
        if (shape === 'history-unwritable') { fs.mkdirSync(history); fs.chmodSync(history, 0o500); }
      }
      for (const [method, body] of [['PUT', { content: 'changed' }], ['DELETE', undefined]]) {
        const result = await r.call(method, '/api/workspaces/ws/docs/system', body);
        assert.equal(result.status, 409);
        assert.equal(result.body.code, 'history_unavailable');
        assert.equal(fs.readFileSync(target, 'utf8'), 'original');
      }
      if (shape === 'history-unwritable') fs.chmodSync(history, 0o700);
    });
  }
});

test('temporary-file and delete failures preserve the old document and leave no temporary files', { skip: process.platform === 'win32' ? 'POSIX directory mode fixture' : false }, async t => {
  const r = await rig(t);
  const target = doc(r.workDir, 'system');
  fs.writeFileSync(target, 'original');
  fs.mkdirSync(path.join(r.workDir, HISTORY_DIRECTORY), { recursive: true, mode: 0o700 });
  fs.chmodSync(r.workDir, 0o555);
  const write = await r.call('PUT', '/api/workspaces/ws/docs/system', { content: 'changed' });
  assert.equal(write.status, 500);
  assert.equal(write.body.code, 'doc_write_failed');
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
  assert.equal(fs.readdirSync(r.workDir).some(name => name.includes('.mousecrew-') && name.endsWith('.tmp')), false);
  const clear = await r.call('DELETE', '/api/workspaces/ws/docs/system');
  assert.equal(clear.status, 500);
  assert.equal(clear.body.code, 'doc_delete_failed');
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
  fs.chmodSync(r.workDir, 0o700);
});

test('CLAUDE pointer status, full reads, writes, clears, and backups share the same judgement', async t => {
  const r = await rig(t);
  fs.writeFileSync(doc(r.workDir, 'agents'), 'manual');
  fs.writeFileSync(doc(r.workDir, 'claude'), '@AGENTS.md\nextra');
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs')).body.docs.claude.pointer, false);
  fs.writeFileSync(doc(r.workDir, 'claude'), '@AGENTS.md\n');
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs')).body.docs.claude.pointer, true);
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs/claude')).body.content, '@AGENTS.md\n');

  const written = await r.call('PUT', '/api/workspaces/ws/docs/claude', { content: 'standalone' });
  assert.equal(written.status, 200);
  assert.match(written.body.backedUp, /CLAUDE\.md/);
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs')).body.docs.claude.pointer, false);
  const cleared = await r.call('DELETE', '/api/workspaces/ws/docs/claude');
  assert.equal(cleared.status, 200);
  assert.match(cleared.body.backedUp, /CLAUDE\.md/);
  const backups = historyFiles(r.workDir)
    .map(name => fs.readFileSync(path.join(r.workDir, HISTORY_DIRECTORY, name), 'utf8'));
  assert.deepEqual(new Set(backups), new Set(['@AGENTS.md\n', 'standalone']));

  fs.symlinkSync(DOC_FILES.agents, doc(r.workDir, 'claude'));
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs')).body.docs.claude.pointer, true);
});

test('HTTP edits leave a running window untouched and reach later Claude and Pi prompt boundaries', async t => {
  const managerCalls = [];
  const manager = {
    list() { managerCalls.push('list'); return [{ id: 'running', workspace: 'ws' }]; },
    get() { managerCalls.push('get'); return {}; },
    updateConfig() { managerCalls.push('updateConfig'); return true; },
    prepareRemove() { managerCalls.push('prepareRemove'); return { ok: true, saved: true }; },
    runtime() { managerCalls.push('runtime'); return { stop() { managerCalls.push('stop'); } }; },
    remove() { managerCalls.push('remove'); return true; },
    add() { managerCalls.push('add'); return true; },
  };
  const r = await rig(t, { manager });
  fs.writeFileSync(doc(r.workDir, 'system'), 'system');
  fs.writeFileSync(doc(r.workDir, 'user'), 'old user');
  fs.writeFileSync(doc(r.workDir, 'base'), 'old base');
  useMainAgent({ read: () => ({ workspace: 'ws' }) });
  t.after(() => useMainAgent(null));
  const cfg = {
    workDir: r.workDir, workspaceDir: r.workDir, claudeHome: path.join(r.root, 'claude-home'), systemPromptFile: null,
    compactKind: 'work', workspace: 'ws',
  };
  const running = buildClaudeSystemPrompt({ ...cfg, id: 'running' }).file;
  const runningContents = fs.readFileSync(running, 'utf8');

  const listed = await r.call('GET', '/api/workspaces');
  assert.deepEqual(listed.body.workspaces[0].windows, ['running']);
  managerCalls.length = 0;
  assert.equal((await r.call('PUT', '/api/workspaces/ws/docs/user', { content: 'next user' })).status, 200);
  assert.equal((await r.call('DELETE', '/api/workspaces/ws/docs/base')).status, 200);
  assert.equal((await r.call('PUT', '/api/workspaces/ws/docs/mainAgent', { content: 'next main agent' })).status, 200);
  assert.deepEqual(managerCalls, []);
  assert.equal(fs.readFileSync(running, 'utf8'), runningContents);

  const appBase = fs.readFileSync(APP_DOCS.base, 'utf8');
  const next = (id, build) => fs.readFileSync(build({ ...cfg, id }).file, 'utf8');
  for (const [id, build] of [['next-claude', buildClaudeSystemPrompt], ['next-pi', buildPiSystemPrompt]]) {
    const contents = next(id, build);
    assert.match(contents, /next user/);
    assert.equal(contents.includes('old user'), false);
    assert.equal(contents.includes('old base'), false);
    assert.equal(contents.includes(appBase), build === buildClaudeSystemPrompt, `${id}：只有 Claude 带第三段`);
    assert.match(contents, /next main agent/);
  }
  assert.equal((await r.call('PUT', '/api/workspaces/ws/docs/mainAgentInclude', { include: false })).status, 200);
  assert.equal(fs.readFileSync(running, 'utf8'), runningContents);
  for (const [id, build] of [['later-claude', buildClaudeSystemPrompt], ['later-pi', buildPiSystemPrompt]]) {
    assert.equal(next(id, build).includes('next main agent'), false, `${id}：去掉勾以后不带`);
  }
});

test('overlapping HTTP writes serialize at the owner: the later handler wins and both old values are backed up', async t => {
  let enteredResolve;
  const entered = new Promise(resolve => { enteredResolve = resolve; });
  let first = true;
  const r = await rig(t, { onRequest(req, _res, next) {
    if (first && req.method === 'PUT' && req.url.includes('/docs/system')) {
      first = false;
      enteredResolve();
    }
    next();
  } });
  fs.writeFileSync(doc(r.workDir, 'system'), 'initial');

  const late = new Promise((resolve, reject) => {
    const request = http.request(new URL('/api/workspaces/ws/docs/system', r.base), {
      method: 'PUT', headers: {
        Authorization: `Bearer ${SERVER_TOKEN}`,
        'Content-Type': 'application/json',
        'Transfer-Encoding': 'chunked',
      },
    }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(body) }));
    });
    request.on('error', reject);
    request.write('{"content":"late');
    entered.then(async () => {
      const early = await r.call('PUT', '/api/workspaces/ws/docs/system', { content: 'early' });
      assert.equal(early.status, 200);
      request.end('"}');
    }).catch(reject);
  });
  const result = await late;
  assert.equal(result.status, 200);
  assert.equal(fs.readFileSync(doc(r.workDir, 'system'), 'utf8'), 'late');
  const backups = historyFiles(r.workDir).map(name => fs.readFileSync(path.join(r.workDir, HISTORY_DIRECTORY, name), 'utf8'));
  assert.deepEqual(new Set(backups), new Set(['initial', 'early']));
  assert.equal(fs.readdirSync(r.workDir).some(name => name.endsWith('.tmp')), false);
});

test('the real auth gate allows App and phone reads and writes, and rejects scoped or missing tokens', async t => {
  const r = await rig(t);
  assert.equal((await r.call('PUT', '/api/workspaces/ws/docs/system', { content: 'app' })).status, 200);
  assert.equal((await r.call('GET', '/api/v1/workspaces/ws/docs', undefined, PHONE_TOKEN)).status, 200);
  assert.equal((await r.call('GET', '/api/v1/workspaces/ws/docs/system', undefined, PHONE_TOKEN)).status, 200);
  assert.equal((await r.call('PUT', '/api/v1/workspaces/ws/docs/system', { content: 'phone' }, PHONE_TOKEN)).status, 200);
  assert.equal(fs.readFileSync(doc(r.workDir, 'system'), 'utf8'), 'phone');
  assert.equal((await r.call('DELETE', '/api/v1/workspaces/ws/docs/system', undefined, PHONE_TOKEN)).status, 200);
  assert.equal((await r.call('GET', '/api/v1/workspaces/ws/docs/system', undefined, PHONE_TOKEN)).status, 404);
  const scoped = r.scopedTokens.create('window-a');
  for (const [method, route, body] of [
    ['GET', '/api/workspaces/ws/docs', undefined],
    ['GET', '/api/workspaces/ws/docs/system', undefined],
    ['PUT', '/api/workspaces/ws/docs/system', { content: 'scoped' }],
    ['DELETE', '/api/workspaces/ws/docs/system', undefined],
    ['PUT', '/api/workspaces/ws/docs/mainAgent', { content: 'scoped' }],
    ['PUT', '/api/workspaces/ws/docs/mainAgentInclude', { include: false }],
  ]) assert.equal((await r.call(method, route, body, scoped)).status, 403);
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs', undefined, null)).status, 401);
  assert.equal(fs.existsSync(doc(r.workDir, 'system')), false);
  assert.equal(fs.existsSync(doc(r.workDir, 'mainAgent')), false);
  assert.equal((await r.call('GET', '/api/workspaces/ws/docs')).body.mainAgentInclude, true);
});
