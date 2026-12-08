'use strict';

const fs = require('node:fs');
const http = require('node:http');
const { temporaryRoot, closeWithTest } = require('../server-cli-fixture.cjs');
const path = require('node:path');
const { build } = require('../../src/server');
const { createFakeWindowsPrivateFiles } = require('../fake-windows-private-files');
const { createDeliveryFlowStub } = require('../delivery-flow-stub.cjs');

async function workspaceHooksFixture(t, configure) {
  const root = fs.realpathSync(temporaryRoot(t).root);
  const workDir = path.join(root, '工作区 有空格');
  fs.mkdirSync(workDir);
  const token = 'hook-http-fixture-desktop';
  const tokenFile = path.join(root, 'token.json');
  fs.writeFileSync(tokenFile, JSON.stringify({ token }), { mode: 0o600 });
  const privateFiles = process.platform === 'win32' ? createFakeWindowsPrivateFiles() : null;
  const windows = [
    { id: 'a', displayName: 'A窗口', transport: 'local', runner: 'claude', workspace: 'ws', workDir },
    { id: 'b', displayName: 'B窗口', transport: 'local', runner: 'pi', workspace: 'ws', workDir },
  ];
  if (configure) configure({ root, workDir, windows });
  const ctx = build({ config: {
    host: '127.0.0.1', port: 0, tokenFile, dbPath: path.join(root, 'store.db'),
    archivePath: path.join(root, 'archive.jsonl'), projectsDir: path.join(root, 'projects'),
    projectDiscoveryFile: path.join(root, 'project-discovery.json'),
    notify: { type: 'none' }, delivery: {}, nudge: { enabled: false }, contextWatch: { enabled: false },
    crewMcp: true, workspaces: [{ id: 'ws', displayName: 'Hook工作区', workDir }],
  }, agents: windows }, { ...(privateFiles ? { privateFiles: privateFiles.files } : {}),
    deliveryFlow: createDeliveryFlowStub() });
  const server = http.createServer(ctx.app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  await closeWithTest(t, async () => {
    ctx.homeBridge?.destroy();
    ctx.login.destroy();
    ctx.projectDocuments.detach();
    ctx.meetings.detach();
    ctx.hub.detach();
    ctx.dispatcher.detach();
    ctx.threadWatcher.stop();
    ctx.lifetick.stop();
    ctx.watchdogFollowup.stop();
    ctx.manager.destroyAll();
    ctx.logbook.close();
    await ctx.store.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, route, body, key = token) => {
    const response = await fetch(base + route, { method,
      headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() };
  };
  const file = relative => path.resolve(workDir, relative);
  const write = (relative, text) => {
    const target = file(relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text, { mode: 0o644 });
    return target;
  };
  const json = (relative, value) => write(relative, `${JSON.stringify(value, null, 2)}\n`);
  return { root, workDir, file, write, json, call, ctx, windows, token, base };
}

workspaceHooksFixture.secret = 'only-the-original-settings-keeps-this';
workspaceHooksFixture.source = hooks => ({ env: { HOOK_FIXTURE_PRIVATE: workspaceHooksFixture.secret },
  permissions: { allow: ['Read(./*)'] }, statusLine: { type: 'command', command: 'echo status' }, model: 'fixture-model', hooks });
module.exports = workspaceHooksFixture;
