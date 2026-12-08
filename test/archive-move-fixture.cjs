'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { runDailyBackup } = require('../src/lib/db-backup');
const { closeWithTest } = require('./server-cli-fixture.cjs');
const HubMove = require('../desktop/main/HubMove');
const HubService = require('../desktop/main/HubService');
const HubSelection = require('../desktop/main/HubSelection');

async function fixture(t, homeBridge, extra = {}) {
  const root = extra.root ?? fs.mkdtempSync(path.join(os.tmpdir(), 'archive-move-'));
  const token = `archive-move-${randomUUID()}`, tokenFile = path.join(root, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const extraWorkspaces = (extra.workspaces || []).map(workspace => ({ workDir: root, ...workspace }));
  const workspaces = [
    ...(homeBridge ? [{ id: 'seat', displayName: '搬家鼠', workDir: root,
      homeIdentity: { id: 'mouse-id', name: '搬家鼠', aliases: [] } }] : []),
    ...extraWorkspaces,
  ];
  const ownAgents = homeBridge ? [normalizeAgent({ id: 'member-window', displayName: '搬家鼠', workspace: 'seat',
    workDir: root, transport: 'local', runner: 'exec', exec: { command: process.execPath }, localMcp: false,
    homeIdentity: { id: 'home-window', name: '搬家窗', aliases: [] }, ...extra.ownAgent }, workspaces)] : [];
  const extraAgents = (extra.agents || []).map(agent => normalizeAgent({ workDir: root, ...agent }, workspaces));
  const agents = extra.agentsFirst ? [...extraAgents, ...ownAgents] : [...ownAgents, ...extraAgents];
  const ctx = build({ config: { host: '127.0.0.1', port: 0, dbPath: path.join(root, 'store.db'),
    archivePath: path.join(root, 'archive.jsonl'), projectsDir: path.join(root, 'projects'),
    projectDiscoveryFile: path.join(root, 'project-discovery.json'), tokenFile, projects: extra.projects,
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false }, contextWatch: { enabled: false },
    workspaces, ...(homeBridge ? { homeBridge } : {}) }, agents, agentsFile: extra.agentsFile });
  const closers = [];
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const request = async (method, route, body, key = token) => {
    const response = await fetch(baseUrl + route, { method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    return { status: response.status, body: JSON.parse(text), text, headers: response.headers };
  };
  let closed = false;
  const close = async ({ preserveRoot = false } = {}) => {
    if (closed) return;
    closed = true;
    for (const finish of closers) await finish();
    ctx.homeBridge?.destroy(); ctx.login.destroy(); ctx.projectDocuments.detach(); ctx.meetings.detach();
    ctx.hub.detach(); ctx.dispatcher.detach(); ctx.threadWatcher.stop(); ctx.lifetick.stop();
    ctx.watchdogFollowup.stop(); await ctx.manager.destroyAll();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    ctx.logbook.close(); await ctx.store.close();
    if (!preserveRoot) fs.rmSync(root, { recursive: true, force: true });
  };
  await closeWithTest(t, () => close());
  return { root, ctx, request, baseUrl, token, server, close, onClose: finish => closers.push(finish) };
}

function insert(h, windowId, role, content, metadata = {}, ts = '2026-11-01T00:00:00.000Z') {
  return Number(h.ctx.store.msg.insert.run(`dm-${windowId}`, role, content, ts, JSON.stringify(metadata)).lastInsertRowid);
}

function backfill(h) {
  const backup = runDailyBackup({ db: h.ctx.store.db, dbPath: path.join(h.root, 'store.db') });
  assert.equal(h.ctx.conversationArchive.backfill(backup).ready, true);
}

async function connected(t, options = {}) {
  const home = await fixture(t, null, options.home);
  const issued = await home.request('POST', '/api/device-keys', { name: '搬迁设备', issueId: randomUUID() });
  assert.equal(issued.status, 200);
  const keyFile = path.join(home.root, 'member-key.json');
  fs.writeFileSync(keyFile, JSON.stringify({ token: issued.body.key }), { mode: 0o600 });
  const peer = await fixture(t, { kind: 'mousecrew', privateUrl: home.baseUrl, publicUrl: home.baseUrl, tokenFile: keyFile, ...options.bridge }, options.member);
  peer.ctx.homeBridge.start();
  const deadline = Date.now() + 5000;
  while (!peer.ctx.homeBridge.connected || !home.ctx.manager.get('home-window')) {
    assert.ok(Date.now() < deadline, 'waiting for real device-key roster registration');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const devices = [{ id: 'home', state: 'ready' }, { id: 'local', state: 'ready', homeBridge: { connected: true } }];
  const warnings = [], logger = message => warnings.push(message);
  const selection = new HubSelection({ file: path.join(peer.root, 'hub.json'), logger });
  selection.save(value => {
    value.homeDeviceId = 'home';
    value.members.local = { homeDeviceId: 'home', configFingerprint: 'joined-family', needsRestart: false };
  });
  const send = HubService.prototype.request.bind({ fetch, error: HubService.prototype.error,
    server: { connection: () => peer }, devices: { hubSsh: () => ({ connection: () => home }) } });
  const calls = [];
  const request = (...args) => { calls.push(args); return send(...args); };
  const move = new HubMove({ selection, devices: () => devices, request, logger, notify: () => {} });
  peer.onClose(() => move.stop());
  return { home, peer, selection, move, request, devices, warnings, calls, deviceKey: issued.body.key };
}

const localRows = h => h.ctx.store.db.prepare('SELECT * FROM messages WHERE channel = ? ORDER BY ts, id').all('dm-member-window');
const backups = h => h.ctx.store.db.prepare('SELECT * FROM conversation_moved_messages ORDER BY backup_id').all();
const homeRows = h => h.ctx.store.db.prepare('SELECT * FROM messages WHERE channel = ? ORDER BY ts, id').all('dm-home-window');

async function historyPages(h, limit, before, calls) {
  const pages = [];
  for (let i = 0; i < 200; i++) {
    const start = calls.length;
    const page = await h.peer.request('GET', `/api/agent/member-window/history?limit=${limit}`
      + (before ? `&before=${encodeURIComponent(before)}` : ''));
    assert.equal(page.status, 200, JSON.stringify(page.body));
    pages.push({ contents: page.body.messages.map(row => row.content), calls: calls.length - start });
    before = page.body.older;
    if (before === null) return pages;
  }
  assert.fail('history did not reach its oldest page');
}

module.exports = { fixture, connected, insert, backfill, localRows, backups, homeRows, historyPages };
