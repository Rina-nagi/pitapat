'use strict';

const fs = require('node:fs');
const assert = require('node:assert/strict');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { boot, bootMember } = require('../routes-helpers.cjs');
const { setTimeout: realDelay } = require('node:timers/promises');
const { temporaryRoot } = require('../server-cli-fixture.cjs');
const { AgentManager } = require('../../src/lib/agent-manager');
const { createFakeProcess, piRpc, readSessionTailWithRepoPi } = require('./pi-fixture');
const toPiSession = require('../../kit/import/toPiSession');
const findPiSessionFile = require('../../src/lib/pi-session-file');
const homeRoster = require('../../src/lib/homeRoster');
const bus = require('../../src/lib/event-bus');
const { normalizeAgent } = require('../../src/config');

const MOUSE = 'mouse-m';

async function untilDone(check, label) {
  for (let index = 0; index < 300; index++) {
    if (check()) return;
    await realDelay(10);
  }
  assert.fail(label);
}

async function rig(t, { registered = true, companion = false, homeOrigin = false, relay = false, bodyCommandHandlers, bodyExtras = false, bodyWindows = ['b1'], homeDeps = {}, homeGroup } = {}) {
  const refreshes = [];
  t.after(async () => {
    for (const pending of refreshes) await pending;
  });
  const setProvider = AgentManager.prototype.setCompactThreadsProvider;
  t.mock.method(AgentManager.prototype, 'setCompactThreadsProvider', function (provider) {
    return setProvider.call(this, cfg => {
      const controller = provider(cfg), refresh = controller.refresh;
      controller.refresh = function (...args) {
        const pending = refresh.apply(this, args);
        refreshes.push(pending);
        return pending;
      };
      return controller;
    });
  });
  const { root } = temporaryRoot(t);
  const prompts = [], processes = new Map();
  const runtime = AgentManager.prototype.runtime;
  t.mock.method(AgentManager.prototype, 'runtime', function (id) {
    const manager = this;
    this.deps.readSessionTail = readSessionTailWithRepoPi;
    this.deps.spawn = (_command, args) => {
      const windowId = path.basename(args[args.indexOf('--session-dir') + 1]);
      const cfg = manager.get(windowId), proc = createFakeProcess({ input: 'json' });
      let sessionId, sessionFile;
      if (args.includes('--session')) {
        sessionId = args[args.indexOf('--session') + 1];
        sessionFile = findPiSessionFile(fs, cfg.pi.sessionDir, sessionId);
      } else ({ sessionId, path: sessionFile } = toPiSession([], { sessionDir: cfg.pi.sessionDir,
        cwd: cfg.workDir, provider: cfg.pi.provider, model: cfg.pi.model }));
      processes.set(windowId, proc);
      proc.on('stdin-message', request => {
        if (request.type === 'get_state') queueMicrotask(() => proc.say(piRpc.getState({ sessionId, sessionFile })));
        if (request.type === 'get_commands') queueMicrotask(() => proc.say({ type: 'response', command: 'get_commands',
          id: request.id, success: true, data: { commands: [] } }));
        if (request.type === 'prompt') {
          prompts.push({ id: windowId, text: request.message });
          queueMicrotask(() => proc.say({ type: 'response', command: 'prompt', id: request.id, success: true }));
        }
      });
      return proc;
    };
    return runtime.call(this, id);
  });
  const homeSpace = { id: 'home-space', displayName: '梅', workDir: path.join(root, 'home-space'), companion,
    homeIdentity: { id: MOUSE, name: '梅', aliases: ['M梅'] }, conversationRelay: { enabled: relay, content: 'messages' } };
  if (homeOrigin) fs.mkdirSync(homeSpace.workDir);
  const homeWindows = homeOrigin ? ['h1', 'h2'].map((id, i) => ({ id, displayName: id, workspace: homeSpace.id,
    transport: 'local', runner: 'pi', homeIdentity: { id: i ? `${MOUSE}-h2` : MOUSE, aliases: [] },
    permissions: 'never', localMcp: false, kimiCu: false, autoCompact: false, idleShutdown: false, lifetick: true,
    pi: { command: ['fixture-pi'], provider: 'fixture', model: 'fixture', extensions: [], args: [] } })) : [];
  const homeSpaces = homeOrigin ? [homeSpace] : [];
  const home = await boot(t, homeWindows.map(row => normalizeAgent(row, homeSpaces)), {},
    { agents: homeWindows, workspaces: homeSpaces }, homeDeps);
  const homeListeners = new Map(['group:dispatch_mentions', 'group:post'].map(event => [event, bus.rawListeners(event)]));
  async function member(name, ids) {
    const key = (await home.call('POST', '/api/device-keys', { name, issueId: randomUUID() })).body.key;
    const workDir = path.join(root, name);
    fs.mkdirSync(workDir);
    const mouse = name === 'body' && !registered ? 'mouse-separate' : MOUSE;
    const displayName = mouse === MOUSE ? '梅' : '另鼠';
    const workspace = { id: name, displayName, workDir, companion, conversationRelay: { enabled: relay, content: 'messages' },
      homeIdentity: { id: mouse, name: displayName, aliases: mouse === MOUSE ? ['M梅'] : [] } };
    const windows = ids.map((id, i) => ({ id, displayName: id, workspace: name, transport: 'local', runner: 'pi',
      homeIdentity: { id: i === 0 && (name === 'original' || !registered) ? mouse : `${mouse}-${id}`, aliases: [] },
      permissions: 'never', localMcp: false, kimiCu: false, autoCompact: false, idleShutdown: false, lifetick: true,
      pi: { command: ['fixture-pi'], provider: 'fixture', model: 'fixture', extensions: [], args: [] } }));
    const spaces = [workspace];
    if (name === 'body' && bodyExtras) {
      const otherDirectory = path.join(root, 'other');
      fs.mkdirSync(otherDirectory);
      spaces.push({ ...workspace, id: 'other', displayName: '另鼠', workDir: otherDirectory,
        homeIdentity: { id: 'mouse-other', name: '另鼠', aliases: [] } });
      for (const [id, extra] of [['b-side', { side: { parent: 'b1', branch: 'body-branch', parentThread: 'body-thread', collected: false } }],
        ['z-other', { workspace: 'other' }]]) {
        windows.push({ ...windows[0], ...extra, id, displayName: id, homeIdentity: { id: `mouse-${id}`, aliases: [] } });
      }
    }
    const result = await bootMember(t, { homeUrl: home.base, homeKey: key, windows, workspaces: spaces, homeGroup,
      ...(name === 'body' && bodyCommandHandlers !== undefined ? { commandHandlers: bodyCommandHandlers } : {}) });
    const bridge = result.ctx.homeBridge;
    const consumed = [], observe = bridge.inbox.observe;
    t.mock.method(bridge.inbox, 'observe', (record, acknowledge) => {
      const result = observe(record, acknowledge);
      if (record.kind === 'group') consumed.push(record.message);
      return result;
    });
    bridge.timing.request = bridge.connection.timeoutMs = 30000;
    const device = bridge.rosterDevice();
    await home.call('POST', '/api/group/roster', { device, entries: [] }, { token: key });
    const push = () => bridge.rosterPush.push(bridge.controller, result.ctx.manager.list(), homeRoster, { refresh: true });
    const start = async () => {
      bridge.start();
      await untilDone(() => bridge.connected, `${name} connects`);
      await push();
    };
    return { ...result, bridge, device, key, push, start, consumed };
  }
  const original = homeOrigin ? { ...home, device: null, push: async () => {} } : await member('original', ['o1', 'o2']);
  if (!homeOrigin) await original.start();
  const body = await member('body', bodyWindows);
  if (registered) {
    const added = await home.call('POST', '/api/mouse-bodies', { mouse: MOUSE, device: body.device });
    assert.equal(added.status, 200);
  }
  await body.start();
  const reply = async id => {
    const manager = id.startsWith('o') || id.startsWith('h') ? original.ctx.manager : body.ctx.manager;
    const rt = manager.runtime(id), job = rt.currentJob;
    processes.get(id).say(piRpc.messageEnd(''));
    processes.get(id).say(piRpc.agentSettled());
    await untilDone(() => rt.currentJob !== job, `${id} finishes`);
  };
  const poll = async () => {
    for (const member of [original, body].filter(member => member.bridge?.running)) {
      await member.bridge._pending(member.bridge.controller);
      member.bridge.delivery.tick();
    }
  };
  return { home, original, body, prompts, processes, reply, poll, mouse: MOUSE, homeListeners };
}

async function direct(h, member, id, marker) {
  const sent = await member.call('POST', `/api/agent/${id}/chat`, { message: marker });
  assert.equal(sent.status, 200);
  await h.poll();
  await untilDone(() => h.prompts.some(row => row.id === id && row.text.includes(marker)), `${id} received ${marker}`);
}

async function group(h, name, marker) {
  const result = await h.home.call('POST', '/api/group/chat', { message: `@${name} ${marker}` });
  assert.equal(result.status, 200);
  await h.poll();
  await untilDone(() => [h.original, h.body].filter(member => member.bridge?.running).every(member => member.consumed
    .some(row => row.content.includes(marker))), 'both members have consumed the group event');
  return result;
}

module.exports = { rig, direct, group, untilDone };
