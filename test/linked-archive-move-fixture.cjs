'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { randomUUID } = require('node:crypto');
const { build } = require('../src/server');
const { normalizeAgent } = require('../src/config');
const { runDailyBackup } = require('../src/lib/db-backup');
const { temporaryRoot, closeWithTest } = require('./server-cli-fixture.cjs');
const DeviceLink = require('../src/lib/device-link');
const codec = require('../src/lib/device-link-code');
const MemberArchiveMove = require('../src/lib/MemberArchiveMove');
const LinkedArchiveMove = require('../src/lib/LinkedArchiveMove');
const MemberMemoryMove = require('../src/lib/MemberMemoryMove');
const { EventEmitter } = require('node:events');
const { createFakeWindowsPrivateFiles } = require('./fake-windows-private-files');

async function backend(t, { root, member, homeBridge, privateFiles, memory }) {
  root ||= path.join(temporaryRoot(t).root, 'data');
  if (process.platform === 'win32' && !privateFiles)
    require('../kit/core/private-file/getWindowsPrivateFiles')().ensureDirectory(root);
  else fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const token = `linked-archive-${randomUUID()}`;
  const tokenFile = path.join(root, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const workspaces = member ? [{ id: 'seat', displayName: 'Archive mouse', workDir: root,
    ...(memory ? { memory } : {}), homeIdentity: { id: 'archive-mouse', name: 'Archive mouse', aliases: [] } }] : [];
  const agents = member ? [normalizeAgent({ id: 'member-window', displayName: 'Archive window', workspace: 'seat',
    workDir: root, transport: 'local', runner: 'exec', exec: { command: process.execPath }, localMcp: false,
    homeIdentity: { id: 'home-window', name: 'Archive window', aliases: [] } }, workspaces)] : [];
  const ctx = build({ config: { host: '127.0.0.1', port: 0, dbPath: path.join(root, 'store.db'),
    archivePath: path.join(root, 'archive.jsonl'), projectsDir: path.join(root, 'projects'),
    projectDiscoveryFile: path.join(root, 'project-discovery.json'), tokenFile, notify: { type: 'none' },
    delivery: {}, nudge: { enabled: false }, contextWatch: { enabled: false }, workspaces,
    ...(homeBridge ? { homeBridge } : {}) }, agents }, privateFiles ? { privateFiles } : {});
  const backup = runDailyBackup({ db: ctx.store.db, dbPath: path.join(root, 'store.db') });
  assert.equal(ctx.conversationArchive.backfill(backup).ready, true);
  const h = { root, ctx, token, requests: [], intercept: null, closed: false, privateFiles };
  // 同进程种数据会阻塞 Node 的空闲连接回收，和真实分进程部署不同。
  const server = http.createServer({ keepAliveTimeout: 0 }, (req, res) => {
    h.requests.push({ method: req.method, url: req.url });
    if (!h.intercept?.(req, res)) ctx.app(req, res);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  h.base = `http://127.0.0.1:${server.address().port}`;
  h.disconnect = () => server.closeAllConnections();
  h.request = async (method, route, body, key = token) => {
    const res = await fetch(h.base + route, { method,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: res.status, body: await res.json() };
  };
  h.close = async () => {
    if (h.closed) return;
    h.closed = true;
    ctx.homeBridge?.destroy();
    ctx.login.destroy(); ctx.projectDocuments.detach(); ctx.meetings.detach();
    ctx.hub.detach(); ctx.dispatcher.detach(); ctx.threadWatcher.stop(); ctx.lifetick.stop();
    ctx.watchdogFollowup.stop(); ctx.manager.destroyAll();
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    ctx.logbook.close(); await ctx.store.close();
  };
  await closeWithTest(t, h.close);
  return h;
}

function insert(h, id, content) {
  return Number(h.ctx.store.msg.insert.run(`dm-${id}`, 'user', content,
    '2026-11-01T00:00:00.000Z', '{}').lastInsertRowid);
}

const rows = (h, id) => h.ctx.store.db.prepare('SELECT * FROM messages WHERE channel = ? ORDER BY id')
  .all(`dm-${id}`).map(row => ({ ...row }));
const backups = h => h.ctx.store.db.prepare('SELECT * FROM conversation_moved_messages ORDER BY backup_id').all();
const logs = h => fs.readFileSync(path.join(h.root, 'server-log.jsonl'), 'utf8').trim().split('\n')
  .map(line => JSON.parse(line)).filter(line => line.kind === 'archive-move');

async function unitBackend(t) {
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles().files : null;
  const h = await backend(t, { member: true, privateFiles });
  h.link = new DeviceLink({ directory: h.root, privateFiles,
    deviceKeys: { list: () => [] }, pairing: { isCurrent: () => false }, fetch: async url => ({
      ok: true, status: 200, json: async () => url.endsWith('/api/group-names') ? { app: 'Group' }
        : { device: { id: 'member-device', name: 'Member', key: 'a'.repeat(43) }, viewKey: 'b'.repeat(43) },
    }) });
  await h.link.join(codec.encode('http://127.0.0.1:4321', 'c'.repeat(24), 'Home'), 'Member');
  return h;
}

function rig(t, h) {
  const id = `window-${randomUUID()}`;
  const template = h.ctx.manager.get('member-window');
  const window = normalizeAgent({ ...template, id, homeIdentity: { id: `home-${id}`, name: id, aliases: [] } },
    h.ctx.config.workspaces);
  h.ctx.manager.add(window);
  const manager = { list: () => [window], get: key => key === id ? window : null };
  const bridge = { config: { kind: 'mousecrew' }, connected: false, group: new EventEmitter(), calls: [],
    async requestData(method, endpoint, body) {
      this.calls.push({ method, endpoint, body });
      return { imported: (body.rows ?? body.items).length, duplicate: 0 };
    } };
  const member = new MemberArchiveMove({ manager, homeBridge: bridge, conversationArchive: h.ctx.conversationArchive });
  const memoryMember = new MemberMemoryMove({ manager, homeBridge: bridge, memory: h.ctx.manager.deps.getMemory() });
  const worker = new LinkedArchiveMove({ link: h.link, member, memoryMember, homeBridge: bridge, logbook: h.ctx.logbook });
  t.after(() => worker.destroy());
  const connect = async () => {
    bridge.connected = true;
    bridge.group.emit('connection', { connected: true });
    await worker.running;
  };
  return { id, window, manager, bridge, member, memoryMember, worker, connect };
}

async function until(check) {
  const end = Date.now() + 20000;
  while (!await check()) {
    assert.ok(Date.now() < end, 'linked archive move did not settle');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

module.exports = { backend, insert, rows, backups, logs, unitBackend, rig, until };
