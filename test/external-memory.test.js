'use strict';

// 外部记忆库那五个口子（提示词、点接入、两份文件的状态、条目、召回监控）、
// 真鉴权、接入完成走生产装配（真 local-dm-delivery + 真 memory-recall + 真名册写）。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const express = require('express');
const { createRosterStore } = require('../src/lib/roster-store');
const { normalizeAgent } = require('../src/config');
const { createRequireToken, ScopedTokenRegistry } = require('../src/lib/require-token');
const { createWorkspaceMemorySwitches } = require('../src/lib/workspace-memory-switches');
const { createWorkspaceMemorySwitchesRouter } = require('../src/routes/workspace-memory-switches');
const { createExternalMemoryRouter } = require('../src/routes/external-memory');
const { buildPrompt, renderPrompt } = require('../src/lib/external-memory-prompt');
const MemoryLibrary = require('../src/lib/memory-library');
const { boot } = require('./routes-helpers.cjs');

const TOKEN = 'server-fixture';
const DEVICE_TOKEN = 'device-fixture';
const PROMPT_FILES = path.resolve(__dirname, '../kit/seat/external-memory');
const ENTRY = { id: 'note-1', content: '阿树在聊天里头一回叫小满老公。', title: '头一回叫老公', happenedAt: '2025-12-15', triggers: ['叫老公'] };
const RECALL = { at: '2026-11-18T23:40:00+08:00', message: '还记得我第一次叫你老公吗', surfaced: [{ id: 'note-1', title: '头一回叫老公', why: '叫老公' }] };
const ROUTES = [
  ['GET', '/api/workspaces/ws/memory/external/prompt?kind=claude'],
  ['POST', '/api/workspaces/ws/memory/external/start'],
  ['GET', '/api/workspaces/ws/memory/external'],
  ['GET', '/api/workspaces/ws/memory/external/entries'],
  ['GET', '/api/workspaces/ws/memory/external/recall-log'],
];

function workspacesOf(t, memory) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'external-memory-routes-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const directory = path.join(root, '.mousecrew', 'external-memory');
  const write = (name, lines) => {
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, name), lines.map((line) => (
      typeof line === 'string' ? line : JSON.stringify(line))).join('\n') + '\n');
  };
  return {
    root, directory, write,
    file: (name) => path.join(directory, name),
    spaces: [
      { id: 'ws', displayName: '外部鼠', workDir: root, ...(memory ? { memory } : {}) },
      { id: 'other', displayName: '别处鼠', workDir: root },
    ],
  };
}

async function rig(t, { memory, roster, homeKind = null } = {}) {
  const { spaces, ...space } = workspacesOf(t, memory);
  const rows = roster || [
    { id: 'main', displayName: '外部鼠', workspace: 'ws', runner: 'claude' },
    { id: 'elsewhere', displayName: '别处鼠', workspace: 'other', runner: 'claude' },
  ];
  const registry = new Map(rows.map((row) => [row.id, normalizeAgent(row, spaces)]));
  const updates = [];
  const manager = {
    get: (id) => registry.get(id) || null,
    list: () => [...registry.values()],
    updateConfig(id, cfg, restart) {
      updates.push({ id, restart, memory: cfg.memory });
      registry.set(id, cfg);
      return true;
    },
  };
  const rosterStore = createRosterStore({
    manager, identity: { replace() {} }, workspace: { refresh() {} },
    config: { workspaces: spaces }, roster: rows, agentsFile: path.join(space.root, 'agents.json'),
  });
  rosterStore.writeRoster(rosterStore.roster);
  const switches = createWorkspaceMemorySwitches({ rosterStore, manager });
  const scoped = new ScopedTokenRegistry();
  const authorize = createRequireToken({
    loadToken: () => TOKEN, scopedTokens: scoped,
    deviceKeys: {
      authenticate: (token) => (token === DEVICE_TOKEN ? { id: 'dev', name: 'phone' } : null),
      trackConnection() {},
    },
  });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => { if (authorize(req, res)) next(); });
  app.use(createWorkspaceMemorySwitchesRouter({ rosterStore, manager, homeBridge: { config: { kind: homeKind } }, switches }));
  app.use(createExternalMemoryRouter({ rosterStore, manager, homeBridge: { config: { kind: homeKind } }, switches }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const agentsFile = path.join(space.root, 'agents.json');
  async function request(method, route, body, { token = TOKEN } = {}) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${route}`, {
      method,
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    let json = null;
    try { json = await res.json(); } catch { /* 没有正文 */ }
    return { status: res.status, body: json };
  }
  const rowsNow = () => JSON.parse(fs.readFileSync(agentsFile, 'utf8')).workspaces;
  // 拼提示词那一手换成注入的：只用来证「抛了 ⇒ 回 500」，不走真的文件。
  async function promptWith(promptOf) {
    const other = express();
    other.use(express.json());
    other.use((req, res, next) => { if (authorize(req, res)) next(); });
    other.use(createExternalMemoryRouter({ rosterStore, manager, homeBridge: { config: { kind: homeKind } }, switches, promptOf }));
    const server = other.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/workspaces/ws/memory/external/prompt?kind=claude`, {
        headers: { Authorization: `Bearer ${TOKEN}` },
      });
      return { status: res.status, body: await res.json() };
    } finally {
      if (server.closeAllConnections) server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  }
  return { request, updates, rowsNow, registry, scoped, promptWith, rosterStore, ...space };
}

test('拼提示词：三种 kind × 两种 platform，三个占位都换掉、用户那行还在、路径是绝对路径', () => {
  const workDir = path.resolve(os.tmpdir());
  for (const kind of ['claude', 'pi', 'other']) {
    for (const platform of ['posix', 'windows']) {
      const prompt = buildPrompt({ kind, platform, workDir });
      assert.ok(!prompt.includes('请粘贴或转发以下提示词给小机'), `${kind}/${platform} 给用户看的那句在界面上，不进提示词`);
      assert.ok(prompt.startsWith('我已经有一套自己的记忆库'), `${kind}/${platform} 开头就是对小机说的话`);
      assert.ok(!prompt.includes('{{工作区根目录}}'), `${kind}/${platform} 工作区根目录已换`);
      assert.ok(!prompt.includes('{{格式说明的路径}}'), `${kind}/${platform} 格式说明的路径已换`);
      assert.ok(!prompt.includes('{{窗口那一节}}'), `${kind}/${platform} 窗口那一节已换`);
      assert.ok(prompt.includes('{{在这里写库的名字'), `${kind}/${platform} 留给她填的那行原样`);
      assert.ok(prompt.includes(workDir), `${kind}/${platform} 写的是绝对路径`);
      assert.ok(prompt.includes(path.join(PROMPT_FILES, 'file-format.md')), `${kind}/${platform} 格式说明是绝对路径`);
      assert.ok(prompt.includes('## 一、先弄清这套库') && prompt.includes('## 四、召回那段代码要守的')
        && prompt.includes('## 六、做完自己验一遍'), `${kind}/${platform} 六节都在`);
    }
  }
  assert.ok(buildPrompt({ kind: 'claude', platform: 'posix', workDir }).includes('Mac / Linux'));
  assert.ok(buildPrompt({ kind: 'claude', platform: 'windows', workDir }).includes('C:/'));
  assert.ok(!buildPrompt({ kind: 'claude', platform: 'posix', workDir }).includes('C:/'));
  assert.ok(buildPrompt({ kind: 'pi', platform: 'windows', workDir }).includes('pi-extension.mjs'));
  assert.ok(buildPrompt({ kind: 'other', platform: 'windows', workDir }).includes('没有自动召回'));
});

test('口子回提示词：kind 不是那三个 400，回包里有 workspace / kind / platform / prompt', async (t) => {
  const r = await rig(t);
  const ok = await r.request('GET', '/api/workspaces/ws/memory/external/prompt?kind=pi');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.workspace, 'ws');
  assert.equal(ok.body.kind, 'pi');
  assert.equal(ok.body.platform, process.platform === 'win32' ? 'windows' : 'posix');
  assert.ok(ok.body.prompt.includes(r.root));
  assert.equal((await r.request('GET', '/api/workspaces/ws/memory/external/prompt?kind=acp')).status, 400);
  assert.equal((await r.request('GET', '/api/workspaces/ws/memory/external/prompt')).status, 400);
});

test('模板缺三个占位里的任何一个 ⇒ 当场抛，⛔ 拼一份缺一节的提示词', () => {
  const template = fs.readFileSync(path.join(PROMPT_FILES, 'connect.md'), 'utf8');
  const section = fs.readFileSync(path.join(PROMPT_FILES, 'window-pi.md'), 'utf8');
  for (const placeholder of ['{{工作区根目录}}', '{{格式说明的路径}}', '{{窗口那一节}}']) {
    const broken = { template: template.replaceAll(placeholder, ''), section, workDir: '/tmp/ws' };
    assert.throws(() => renderPrompt(broken), /template/, placeholder);
  }
  assert.ok(renderPrompt({ template, section, workDir: '/tmp/ws' }).includes('/tmp/ws'));
});

test('占位按字面量换：路径里的 $& / $1 原样留着；格式说明读不到就不拼', (t) => {
  const template = fs.readFileSync(path.join(PROMPT_FILES, 'connect.md'), 'utf8');
  const section = fs.readFileSync(path.join(PROMPT_FILES, 'window-pi.md'), 'utf8');
  const workDir = '/tmp/price$&tax$1';
  const prompt = renderPrompt({ template, section, workDir });
  assert.ok(prompt.includes(workDir), '工作区根原样填进去');
  // 工作区根里带着占位字样（B3）：填进去以后 ⛔ 再被换一遍，路径原样留着。
  const tricky = '/tmp/{{窗口那一节}}/{{工作区根目录}}/ws';
  const kept = renderPrompt({ template, section, workDir: tricky });
  assert.ok(kept.includes(tricky), '填进去的字没被第二次替换');
  assert.ok(kept.includes(section.trim().slice(0, 40)), '窗口那一节照旧落在自己那格');
  assert.ok(!prompt.includes('{{工作区根目录}}'));
  const original = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (String(file) === path.join(PROMPT_FILES, 'file-format.md')) {
      throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
    }
    return original(file, ...rest);
  });
  assert.throws(() => buildPrompt({ kind: 'pi', platform: 'posix', workDir: '/tmp/ws' }));
});

test('拿不出来就回 500 prompt_unavailable：拼提示词抛了就换成固定人话', async (t) => {
  const r = await rig(t);
  const answer = await r.promptWith(() => { throw new Error('template'); });
  assert.equal(answer.status, 500);
  assert.equal(answer.body.code, 'prompt_unavailable');
  assert.equal(answer.body.error, '接入提示词暂时拿不出来，请稍后再试。');
  assert.ok(!JSON.stringify(answer.body).includes('template'), '回包里不带内部报错的原话');
});

test('点接入只写一次 since，第二次不动；回第 5 条的形状；窗口当场换配置、不重启', async (t) => {
  const r = await rig(t, { memory: { library: true, recall: true } });
  const first = await r.request('POST', '/api/workspaces/ws/memory/external/start', {});
  assert.equal(first.status, 200);
  assert.equal(first.body.started, true);
  assert.equal(typeof first.body.since, 'string');
  assert.equal(first.body.connectedAt, null);
  assert.equal(first.body.workspace, 'ws');
  assert.deepEqual(Object.keys(first.body).sort(), ['connectedAt', 'entries', 'recalls', 'since', 'started', 'workspace']);
  assert.deepEqual(first.body.entries, { state: 'missing', updatedAt: null, stale: false });
  assert.deepEqual(first.body.recalls, { state: 'missing', updatedAt: null, lastAt: null });
  assert.deepEqual(r.updates.map(({ id, restart }) => ({ id, restart })), [{ id: 'main', restart: false }]);
  assert.equal(r.rowsNow()[0].memory.external.since, first.body.since);

  const second = await r.request('POST', '/api/workspaces/ws/memory/external/start', {});
  assert.equal(second.body.since, first.body.since);
  assert.equal(r.rowsNow()[0].memory.external.since, first.body.since);

  const extra = await r.request('POST', '/api/workspaces/ws/memory/external/start', { since: '2020-01-01T00:00:00Z' });
  assert.equal(extra.status, 400);
  assert.equal(r.rowsNow()[0].memory.external.since, first.body.since);
});

test('两份文件的状态、条目、召回监控各回各的形状', async (t) => {
  const r = await rig(t, { memory: { external: { since: '2026-11-18T23:00:00.000Z' } } });
  r.write('entries.jsonl', [ENTRY, 'bad line']);
  r.write('recalls.jsonl', [RECALL]);
  const external = await r.request('GET', '/api/workspaces/ws/memory/external');
  assert.equal(external.status, 200);
  assert.equal(external.body.started, true);
  assert.equal(external.body.since, '2026-11-18T23:00:00.000Z');
  assert.equal(external.body.entries.state, 'present');
  assert.equal(typeof external.body.entries.updatedAt, 'string');
  assert.equal(external.body.entries.stale, false);
  assert.equal(external.body.recalls.state, 'present');
  assert.equal(external.body.recalls.lastAt, RECALL.at);

  const entries = await r.request('GET', '/api/workspaces/ws/memory/external/entries');
  assert.equal(entries.status, 200);
  assert.equal(entries.body.entries.length, 1);
  assert.equal(entries.body.skipped, 1);
  assert.equal(entries.body.truncated, false);
  assert.equal(entries.body.entries[0].workspaceId, 'ws');
  assert.equal(entries.body.entries[0].source, 'external');

  const log = await r.request('GET', '/api/workspaces/ws/memory/external/recall-log');
  assert.equal(log.status, 200);
  assert.equal(log.body.rounds.length, 1);
  assert.equal(log.body.rounds[0].mode, 'external');
  assert.equal(log.body.rounds[0].errorCode, null);
  assert.equal(typeof log.body.rounds[0].id, 'string');
  assert.equal((await r.request('GET', '/api/workspaces/ws/memory/external/recall-log?limit=1')).body.rounds.length, 1);
});

test('条目：坏游标回 400，只有没传游标才当首页', async (t) => {
  const r = await rig(t);
  r.write('entries.jsonl', [ENTRY]);
  for (const query of ['?cursor=', '?cursor=zzz', '?cursor=zzz&cursor=yyy']) {
    const bad = await r.request('GET', `/api/workspaces/ws/memory/external/entries${query}`);
    assert.equal(bad.status, 400, query);
    assert.equal(bad.body.code, 'invalid_cursor', query);
  }
  const first = await r.request('GET', '/api/workspaces/ws/memory/external/entries');
  assert.equal(first.status, 200);
  assert.equal(first.body.entries.length, 1);
});

test('没点过接入：started 假、since 空，两份文件在也不自己算接入', async (t) => {
  const r = await rig(t);
  r.write('entries.jsonl', [ENTRY]);
  const external = await r.request('GET', '/api/workspaces/ws/memory/external');
  assert.equal(external.body.started, false);
  assert.equal(external.body.since, null);
  assert.equal(external.body.connectedAt, null);
  assert.equal(external.body.entries.state, 'present');
});

test('工作区不在 404；窗口不在本机 409（两个码、人话各自写）', async (t) => {
  const missing = await rig(t);
  for (const [method, route] of ROUTES) {
    const sent = method === 'POST' ? {} : undefined;
    assert.equal((await missing.request(method, route.replace('/ws/', '/nope/'), sent)).status, 404, route);
  }
  const home = await rig(t, {
    roster: [{ id: 'main', displayName: '外部鼠', workspace: 'ws', runner: 'claude', homeIdentity: { id: 'mine', aliases: [] } }],
    homeKind: 'mousecrew',
  });
  for (const [method, route] of ROUTES) {
    const sent = method === 'POST' ? {} : undefined;
    const answer = await home.request(method, route, sent);
    assert.equal(answer.status, 409, route);
    assert.equal(answer.body.code, 'home_required');
    assert.ok(!answer.body.error.includes('/'), '人话里不带路径');
  }
  const remote = await rig(t, {
    roster: [{ id: 'main', displayName: '外部鼠', workspace: 'ws', runner: 'claude', transport: 'terminal' }],
  });
  const answer = await remote.request('GET', '/api/workspaces/ws/memory/external');
  assert.equal(answer.status, 409);
  assert.equal(answer.body.code, 'not_local');
});

test('真鉴权：App 令牌五个口子都通；窗口令牌、设备钥匙五个都拒，名册不动', async (t) => {
  const r = await rig(t);
  for (const [method, route] of ROUTES) {
    const sent = method === 'POST' ? {} : undefined;
    assert.ok((await r.request(method, route, sent)).status < 400, `App 令牌 ${method} ${route}`);
  }
  const before = fs.readFileSync(path.join(r.root, 'agents.json'), 'utf8');
  const windowToken = r.scoped.create('main');
  for (const [method, route] of ROUTES) {
    const sent = method === 'POST' ? {} : undefined;
    assert.equal((await r.request(method, route, sent, { token: windowToken })).status, 403, `窗口令牌 ${method} ${route}`);
    assert.equal((await r.request(method, route, sent, { token: DEVICE_TOKEN })).status, 403, `设备钥匙 ${method} ${route}`);
    assert.equal((await r.request(method, route, sent, { token: null })).status, 401, `没令牌 ${method} ${route}`);
  }
  assert.equal(fs.readFileSync(path.join(r.root, 'agents.json'), 'utf8'), before);
});

test('原生系统错误不外泄：chmod 000、lstat 过了以后被删，回包没有绝对路径、没有 EACCES / ENOENT 原文', async (t) => {
  const r = await rig(t, { memory: { external: { since: '2026-11-18T23:00:00.000Z' } } });
  r.write('entries.jsonl', [ENTRY]);
  r.write('recalls.jsonl', [RECALL]);
  if (process.platform !== 'win32') {
    fs.chmodSync(r.file('entries.jsonl'), 0o000);
    t.after(() => { try { fs.chmodSync(r.file('entries.jsonl'), 0o600); } catch { /* 目录已经删了 */ } });
  }
  const external = await r.request('GET', '/api/workspaces/ws/memory/external');
  assert.equal(external.status, 200);
  if (process.platform !== 'win32') {
    assert.equal(external.body.entries.state, 'unreadable');
    const blocked = await r.request('GET', '/api/workspaces/ws/memory/external/entries');
    for (const body of [external, blocked].map((answer) => JSON.stringify(answer.body))) {
      assert.ok(!body.includes(r.root), '回包里没有绝对路径');
      assert.ok(!/EACCES|ENOENT|EPERM/.test(body), '回包里没有原生错误的原话');
    }
    assert.equal(blocked.status, 200, '读不了这一档不读，回空表');
    assert.deepEqual(blocked.body.entries, []);
    fs.chmodSync(r.file('entries.jsonl'), 0o600);
  }
  t.mock.method(fs.promises, 'open', async () => {
    throw Object.assign(new Error('ENOENT: no such file or directory, open'), { code: 'ENOENT' });
  });
  const entries = await r.request('GET', '/api/workspaces/ws/memory/external/entries');
  const log = await r.request('GET', '/api/workspaces/ws/memory/external/recall-log');
  for (const answer of [entries, log]) {
    const body = JSON.stringify(answer.body);
    assert.equal(answer.status, 500);
    assert.equal(answer.body.code, 'external_unreadable');
    assert.ok(!body.includes(r.root), '回包里没有绝对路径');
    assert.ok(!/EACCES|ENOENT|EPERM/.test(body), '回包里没有原生错误的原话');
  }
});

test('判过以后被原子换掉：不读新的那一份，回固定的 external_unreadable', async (t) => {
  const r = await rig(t, { memory: { external: { since: '2026-11-18T23:00:00.000Z' } } });
  r.write('entries.jsonl', [ENTRY]);
  const original = fs.promises.open;
  let swapped = false;
  t.mock.method(fs.promises, 'open', async (file, flags) => {
    if (!swapped && String(file) === r.file('entries.jsonl')) {
      swapped = true;
      const next = r.file('entries.jsonl.next');
      fs.writeFileSync(next, `${JSON.stringify({ ...ENTRY, id: 'note-swapped' })}\n`);
      fs.renameSync(next, r.file('entries.jsonl'));
    }
    return original(file, flags);
  });
  const answer = await r.request('GET', '/api/workspaces/ws/memory/external/entries');
  assert.equal(swapped, true, '这一趟真的换过');
  assert.equal(answer.status, 500);
  assert.equal(answer.body.code, 'external_unreadable');
  assert.ok(!JSON.stringify(answer.body).includes('note-swapped'), '没读到换上去的那一份');
  assert.ok(!JSON.stringify(answer.body).includes(r.root), '回包里没有绝对路径');
});

test('审过以后换成指向工作区外的链接：不跟着读，回空', async (t) => {
  const r = await rig(t, { memory: { external: { since: '2026-11-18T23:00:00.000Z' } } });
  r.write('entries.jsonl', [ENTRY]);
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'external-memory-outside-'));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  const outside = path.join(outsideDir, 'entries.jsonl');
  fs.writeFileSync(outside, `${JSON.stringify({ ...ENTRY, id: 'note-outside' })}\n`);
  const original = fs.promises.lstat;
  let swapped = false;
  t.mock.method(fs.promises, 'lstat', async (file) => {
    if (!swapped && String(file) === r.file('entries.jsonl')) {
      swapped = true;
      fs.unlinkSync(r.file('entries.jsonl'));
      fs.symlinkSync(outside, r.file('entries.jsonl'));
    }
    return original(file);
  });
  const answer = await r.request('GET', '/api/workspaces/ws/memory/external/entries');
  assert.equal(answer.status, 200);
  assert.deepEqual(answer.body.entries, [], '回空，不读工作区外那一份');
  const body = JSON.stringify(answer.body);
  assert.ok(!body.includes('note-outside'), '回包里没有工作区外那一份的 id');
  assert.ok(!body.includes(r.root), '回包里没有绝对路径');
  assert.ok(!body.includes(outsideDir), '回包里没有工作区外的路径');
  assert.equal(swapped, true, '这一趟真的换过');
});

test('第 5 条：召回记录 lstat 过了、打开前被删 ⇒ 500 fixed，回包不带原话和绝对路径', async (t) => {
  const r = await rig(t, { memory: { external: { since: '2026-11-18T23:00:00.000Z' } } });
  r.write('entries.jsonl', [ENTRY]);
  r.write('recalls.jsonl', [RECALL]);
  const original = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (file, flags) => {
    if (String(file) === r.file('recalls.jsonl')) {
      fs.unlinkSync(file);
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${file}'`), { code: 'ENOENT' });
    }
    return original(file, flags);
  });
  for (const [method, route] of [['GET', '/api/workspaces/ws/memory/external'],
    ['POST', '/api/workspaces/ws/memory/external/start']]) {
    // 每一趟都先把文件放回去：判的是「判过以后打开那一下失败」，不是「文件本来就不在」。
    r.write('recalls.jsonl', [RECALL]);
    const answer = await r.request(method, route, method === 'POST' ? {} : undefined);
    assert.equal(answer.status, 500, `${method} ${route}`);
    assert.equal(answer.body.code, 'external_unreadable');
    const body = JSON.stringify(answer.body);
    assert.ok(!body.includes(r.root), `${method} 回包里没有绝对路径`);
    assert.ok(!/ENOENT|EACCES|EPERM/.test(body), `${method} 回包里没有原生错误的原话`);
  }
});

test('接入 POST：算形状那一手失败也回固定的 500，不把请求挂住', async (t) => {
  const r = await rig(t, { memory: { external: { since: '2026-11-18T23:00:00.000Z' } } });
  r.rosterStore.workspaces[0].workDir = null;
  const answer = await r.request('POST', '/api/workspaces/ws/memory/external/start', {});
  assert.equal(answer.status, 500);
  assert.equal(answer.body.code, 'external_unreadable');
  assert.ok(!JSON.stringify(answer.body).includes('TypeError'), '回包里不带内部报错');
});

test('读口子回包以后句柄已经关了：马上把 .tmp 改名过去能成', async (t) => {
  const r = await rig(t, { memory: { external: { since: '2026-11-18T23:00:00.000Z' } } });
  r.write('entries.jsonl', [ENTRY]);
  assert.equal((await r.request('GET', '/api/workspaces/ws/memory/external/entries')).status, 200);
  const temp = r.file('entries.jsonl.tmp');
  fs.writeFileSync(temp, `${JSON.stringify({ ...ENTRY, id: 'note-2' })}\n`);
  fs.renameSync(temp, r.file('entries.jsonl'));
  const after = await r.request('GET', '/api/workspaces/ws/memory/external/entries');
  assert.deepEqual(after.body.entries.map((entry) => entry.id), ['note-2']);
});

async function connectFixture(t, { since }) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'external-memory-connect-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workspaces = [{ id: 'desk', displayName: '接线桌', workDir: root,
    ...(since ? { memory: { external: { since } } } : {}) }];
  const raw = [{ id: 'one', displayName: '一窗', transport: 'local', runner: 'pi',
    pi: { provider: 'fake', model: 'fake' }, workspace: 'desk', compactKind: 'companion' }];
  const h = await boot(t, raw.map((row) => normalizeAgent(row, workspaces)), {}, { agents: raw, workspaces });
  const sent = [];
  const rt = h.ctx.manager.runtime('one');
  t.mock.method(rt, 'readCommands', async () => ({ known: true, commands: [] }));
  t.mock.method(rt, 'interject', () => null);
  t.mock.method(rt, 'send', (message) => { sent.push(message); return Promise.resolve({ text: '' }); });
  const library = new MemoryLibrary({ store: h.ctx.store, archive: { exportFor: () => [] } });
  library.write({ partition: '', workspaceId: 'desk' },
    [{ content: '那年在木屋过冬，窗外是白桦林。', triggers: ['北海道'] }], { source: 'import' });
  const directory = path.join(root, '.mousecrew', 'external-memory');
  return {
    h, sent, directory,
    rows: () => JSON.parse(fs.readFileSync(h.agentsFile, 'utf8')).workspaces.find((row) => row.id === 'desk'),
    recallRows: () => {
      const table = h.ctx.store.db.prepare("SELECT name FROM sqlite_master WHERE name = 'memory_recall_log'").get();
      return table ? h.ctx.store.db.prepare('SELECT * FROM memory_recall_log').all() : [];
    },
    snapshot: () => {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'entries.jsonl'), `${JSON.stringify(ENTRY)}\n`);
    },
    chat: (message = '北海道还下雪吗') => h.call('POST', '/api/agent/one/chat', { message }),
  };
}

test('没点过接入：两份文件放进去也不关内置召回', async (t) => {
  const f = await connectFixture(t, { since: null });
  f.snapshot();
  assert.equal((await f.chat()).status, 200);
  assert.equal(f.rows().memory, undefined, '名册那一行没多东西');
  assert.equal(f.recallRows().length, 1, '内置召回照翻');
  assert.ok(f.sent[0].includes('【记忆库翻出来的旧事'), '这一句照样带内置召回的块');
});

test('接入完成走生产装配：两份文件到了就把内置召回关掉，再打开就不再被关', async (t) => {
  const f = await connectFixture(t, { since: '2026-11-18T23:00:00.000Z' });
  f.snapshot();
  assert.equal((await f.chat()).status, 200);
  const after = f.rows();
  assert.equal(after.memory.recall, false, '内置召回写成关');
  assert.equal(after.memory.external.since, '2026-11-18T23:00:00.000Z', 'since 不动');
  assert.equal(typeof after.memory.external.connectedAt, 'string', 'connectedAt 有');
  assert.equal(f.recallRows().length, 0, '这一句起不再多一轮内置召回');
  assert.equal(f.sent[0], '北海道还下雪吗', '这一句没带内置召回的块');

  assert.equal((await f.h.call('PUT', '/api/workspaces/desk/memory-switches', { recall: true })).status, 200);
  f.sent.length = 0;
  assert.equal((await f.chat()).status, 200);
  assert.equal(f.rows().memory.recall, true);
  assert.equal(f.rows().memory.external.connectedAt, after.memory.external.connectedAt, 'connectedAt 不变');
  assert.ok(f.sent[0].includes('【记忆库翻出来的旧事'), '打开以后内置召回照翻');
});
