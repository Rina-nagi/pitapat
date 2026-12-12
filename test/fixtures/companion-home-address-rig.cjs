'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { boot, bootMember, untilDone } = require('../routes-helpers.cjs');
const { temporaryRoot } = require('../server-cli-fixture.cjs');
const { createFakeProcess, piRpc } = require('./pi-fixture');
const homeRoster = require('../../src/lib/homeRoster');
const { AgentManager } = require('../../src/lib/agent-manager');
const PiLogin = require('../../src/lib/PiLogin');
const toPiSession = require('../../kit/import/toPiSession');
const findPiSessionFile = require('../../src/lib/pi-session-file');

function companionRoster({ addressed = true, side = false, twoMice = false } = {}) {
  const workspaces = (twoMice ? ['A', 'B'] : ['A']).map(id => ({ id, displayName: `Workspace ${id}`,
    companion: true, conversationRelay: { enabled: false },
    ...(addressed ? { homeIdentity: { id: `companion-${id.toLowerCase()}`, name: `Mouse ${id}`, aliases: [] } } : {}) }));
  const agents = workspaces.flatMap(space => [1, 2].map(number => ({ id: `${space.id.toLowerCase()}${number}`,
    workspace: space.id, displayName: `${space.id} main ${number}`,
    ...(addressed ? { homeIdentity: { id: number === 1 ? space.homeIdentity.id : `${space.homeIdentity.id}-m22222222`, aliases: [] } } : {}) })));
  if (side) agents.push({ id: 'aside', workspace: 'A', displayName: 'A side',
    homeIdentity: { id: 'companion-a-s33333333', aliases: [] },
    side: { parent: 'a1', branch: 'topic', parentThread: 'topic', collected: false } });
  return { workspaces, agents };
}

async function rig(t, { roster, active, brokenActive = false, pending = [] } = {}) {
  const { root } = temporaryRoot(t);
  const homeData = path.join(root, 'home-data');
  fs.mkdirSync(homeData);
  if (pending.length) fs.writeFileSync(path.join(homeData, 'pending-dms.json'), JSON.stringify({ pending }));
  const home = await boot(t, [], { dbPath: path.join(homeData, 'test.db') }, { workspaces: [], agents: [] });
  const issued = await home.call('POST', '/api/device-keys', { name: 'home-address-fixture', issueId: randomUUID() });
  const workspaces = roster?.workspaces.map(row => ({ ...row, workDir: path.join(root, row.id) }));
  for (const row of workspaces || []) fs.mkdirSync(row.workDir, { recursive: true });
  const windows = (roster?.agents || []).map(row => ({ transport: 'local', runner: 'pi',
    permissions: 'never', localMcp: false, kimiCu: false, autoCompact: false, idleShutdown: false, lifetick: false,
    contextLimit: 40000,
    pi: { command: ['fixture-pi'], provider: 'fixture', model: 'fixture', extensions: [], args: [] }, ...row }));
  const prompts = [], processes = new Map();
  let manager;
  const spawn = (command, args) => {
    const id = path.basename(args[args.indexOf('--session-dir') + 1]);
    const cfg = manager.get(id);
    const proc = createFakeProcess({ input: 'json' });
    let sessionId, sessionFile;
    if (args.includes('--session')) {
      sessionId = args[args.indexOf('--session') + 1];
      sessionFile = findPiSessionFile(fs, cfg.pi.sessionDir, sessionId);
    } else ({ sessionId, path: sessionFile } = toPiSession([], { sessionDir: cfg.pi.sessionDir,
      cwd: cfg.workDir, provider: cfg.pi.provider, model: cfg.pi.model }));
    processes.set(id, proc);
    proc.on('stdin-message', request => {
      if (request.type === 'get_state') queueMicrotask(() => proc.say(piRpc.getState({ sessionId, sessionFile })));
      if (request.type === 'get_commands') queueMicrotask(() => proc.say({ type: 'response', command: 'get_commands',
        id: request.id, success: true, data: { commands: [] } }));
      if (request.type === 'prompt') {
        prompts.push({ id, text: request.message });
        queueMicrotask(() => proc.say({ type: 'response', command: 'prompt', id: request.id, success: true }));
      }
    });
    return proc;
  };
  const originalRuntime = AgentManager.prototype.runtime;
  t.mock.method(AgentManager.prototype, 'runtime', function (id) {
    this.deps.spawn = spawn;
    return originalRuntime.call(this, id);
  });
  // pi's catalog has no 'fixture' model, so the real lookup answers null only after cold-loading the bundled pi package.
  t.mock.method(PiLogin.prototype, 'modelContextWindow', async () => null);
  const member = await bootMember(t, { homeUrl: home.base, homeKey: issued.body.key, windows, workspaces });
  manager = member.ctx.manager;
  const bridge = member.ctx.homeBridge;
  const requests = new Set(), requestData = bridge.requestData;
  t.mock.method(bridge, 'requestData', function (...args) {
    const work = Promise.resolve(requestData.apply(this, args));
    requests.add(work);
    work.then(() => requests.delete(work), () => requests.delete(work));
    return work;
  });
  const recordFile = path.join(member.dir, 'companion-active.json');
  if (active || brokenActive) {
    fs.writeFileSync(recordFile, brokenActive ? '{broken' : JSON.stringify({ workspaces: active }));
    manager.companionActive().read();
  }
  const initialRecord = fs.existsSync(recordFile) ? fs.readFileSync(recordFile, 'utf8') : null;
  // Home and member share this process: a slow machine stalls both at once, and the
  // bridge's 5 s network deadline would read that stall as the home going silent.
  bridge.timing.request = bridge.connection.timeoutMs = 30000;
  bridge.start();
  await untilDone(() => bridge.connected, 'member connects to the authenticated home');
  bridge.rosterPush.reset();
  await bridge.rosterPush.push(bridge.controller, manager.list(), homeRoster);
  const stored = () => JSON.parse(fs.readFileSync(path.join(member.dir, 'agents.json'), 'utf8'));
  const workspace = async (name = 'Moon') => {
    const workDir = path.join(root, name);
    fs.mkdirSync(workDir, { recursive: true });
    return member.call('POST', '/api/workspaces', { displayName: name, workDir });
  };
  const open = (workspaceId, displayName = 'Same main') => member.call('POST', `/api/workspaces/${workspaceId}/windows`, {
    displayName, runner: 'pi', pi: { command: ['fixture-pi'], provider: 'fixture', model: 'fixture', extensions: [], args: [] },
    permissions: 'never', localMcp: false, kimiCu: false, idleShutdown: false,
  });
  const push = async entries => home.call('POST', '/api/group/roster', {
    device: bridge.rosterDevice(), entries: entries || homeRoster(manager.list()).map(({ window, ...row }) => row),
  }, { token: issued.body.key });
  const listed = async () => (await member.call('GET', '/api/workspaces')).body.workspaces;
  const reply = async id => {
    const runtime = manager.runtime(id), job = runtime.currentJob;
    const proc = processes.get(id);
    proc.say(piRpc.messageEnd(''));
    proc.say(piRpc.agentSettled());
    await untilDone(() => runtime.currentJob !== job, `${id} finishes the received turn`);
    while (requests.size) await Promise.allSettled([...requests]);
  };
  const warm = async id => {
    const text = `control-${id}-${randomUUID()}`;
    if (manager.companionActive().handles(id)) await manager.companionActive().activate(id, () => true);
    const result = await member.call('POST', `/api/agent/${id}/chat`, { message: text, delivery: 'group' });
    if (result.status === 200) {
      await untilDone(() => prompts.some(row => row.id === id && row.text.includes(text)), `${id} control prompt`);
      await reply(id);
    }
    return result;
  };
  const poll = async () => { await bridge._pending(bridge.controller); bridge.delivery.tick(); };
  return { root, home, member, bridge, manager, issued, stored, workspace, open, push,
    listed, prompts, processes, reply, warm, poll, recordFile, initialRecord };
}

module.exports = { rig, companionRoster, until: untilDone };
