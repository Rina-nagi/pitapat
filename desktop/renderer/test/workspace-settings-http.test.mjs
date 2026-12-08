import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as sleep } from 'node:timers/promises';
import React from 'react';
import { dispatch, failOnConsoleErrors, load, mount, settled, type } from './dom-harness.mjs';
import { testElectronEnv } from './test-electron.mjs';

failOnConsoleErrors();
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const request = (url, { method = 'GET', headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const sent = http.request(url, { method, headers }, response => {
    let text = ''; response.setEncoding('utf8');
    response.on('data', chunk => { text += chunk; });
    response.on('end', () => resolve({ status: response.statusCode, text }));
  });
  sent.on('error', reject); sent.end(body);
});

test('工作区表单只把编辑字段交给真实后台，回退鼠名不变成显式覆盖', { timeout: 25000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workspace-settings-http-'));
  const home = path.join(root, 'home'), tmp = path.join(root, 'tmp'), claude = path.join(root, 'claude'), config = path.join(root, 'config');
  for (const directory of [home, tmp, claude, config]) fs.mkdirSync(directory);
  const env = testElectronEnv({ home, searchPath: process.env.PATH, tmp, claudeConfig: claude, extra: { XDG_CONFIG_HOME: config } });
  const data = path.join(root, 'data'), log = fs.openSync(path.join(root, 'server.log'), 'a');
  fs.mkdirSync(data);
  fs.writeFileSync(path.join(data, 'config.json'), JSON.stringify({ host: '127.0.0.1', port: 0, tokenFile: path.join(data, 'auth.json') }));
  const child = spawn(process.execPath, ['bin/mousecrew-server.js', 'run', '--data-dir', data], { cwd: repo, env, stdio: ['ignore', log, log] });
  t.after(async () => {
    if (child.exitCode === null) { const ended = once(child, 'exit'); child.kill('SIGTERM'); await ended; }
    fs.closeSync(log); fs.rmSync(root, { recursive: true, force: true });
  });
  let base, token, ready = false;
  for (let i = 0; i < 150; i++) {
    if (fs.existsSync(path.join(data, 'server.json')) && fs.existsSync(path.join(data, 'auth.json'))) {
      base = `http://127.0.0.1:${JSON.parse(fs.readFileSync(path.join(data, 'server.json'))).port}`;
      token = JSON.parse(fs.readFileSync(path.join(data, 'auth.json'))).token;
      ready = await request(base + '/healthz').then(response => response.status >= 200 && response.status < 300).catch(() => false);
      if (ready) break;
    }
    if (child.exitCode !== null) break;
    await sleep(100);
  }
  assert.equal(ready, true, `isolated backend started: ${fs.readFileSync(path.join(root, 'server.log'), 'utf8')}`);
  assert.equal(fs.existsSync(path.join(home, 'mousecrew/companion/SYSTEM.md')), true, 'factory workspaces belong to the test HOME');
  const api = async (method, route, body) => {
    const response = await request(base + route, { method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: JSON.parse(response.text) };
  };
  for (const scenario of [
    { name: '65字合法工作区名只改工作区名', initial: 'x'.repeat(65), input: { displayName: 'Short' } },
    { name: '短回退鼠名也不应被固化', initial: '旧工作区', input: { displayName: '新工作区' } },
    { name: '只改鼠名不带写工作区名', initial: '工作区', input: { mouseName: '新鼠' } },
    { name: '两个字段都改仍一次保存', initial: '双改工作区', input: { displayName: '两项更新', mouseName: '双改鼠' } },
  ]) {
    await t.test(scenario.name, async t => {
      const workDir = fs.mkdtempSync(path.join(root, 'workspace-'));
      const created = await api('POST', '/api/workspaces', { displayName: scenario.initial, workDir });
      assert.equal(created.status, 201);
      const id = created.body.workspace.id;
      const read = await api('GET', '/api/workspaces');
      assert.equal(read.status, 200);
      const workspace = read.body.workspaces.find(row => row.id === id);
      assert.equal(workspace.mouseName, scenario.initial);
      const stored = () => JSON.parse(fs.readFileSync(path.join(data, 'agents.json'))).workspaces.find(row => row.id === id);
      assert.equal(Object.hasOwn(stored(), 'mouseName'), false);
      const writes = []; let result, saving, closes = 0;
      const view = await mount(React.createElement(load('WorkspaceSettingsDialog.jsx'), { workspace, client: { bridge: {} }, onArchive() {}, onClose: () => closes++, onSave: input => saving = (async () => {
        writes.push(input); result = await api('PATCH', `/api/workspaces/${id}`, input);
        if (result.status !== 200) throw Error(result.body.error);
      })() }));
      t.after(view.unmount); await settled();
      for (const [key, value] of Object.entries(scenario.input)) await type(view.container.querySelector(`#${key === 'displayName' ? 'workspace-settings-name' : 'workspace-settings-mouse'}`), value);
      // happy-dom treats a script-set value over maxLength as tooLong (browsers only after a user edit), so requestSubmit would refuse the 65-character fallback mouse name.
      await dispatch(view.container.querySelector('dialog.workspace-settings-dialog > form'), new Event('submit', { bubbles: true, cancelable: true }));
      await settled(() => saving?.catch(() => {}));
      assert.equal(result?.status, 200, JSON.stringify({ submitted: writes[0], response: result?.body }));
      assert.deepEqual(writes, [scenario.input]); assert.equal(closes, 1);
      assert.equal(stored().displayName, scenario.input.displayName || scenario.initial);
      assert.equal(Object.hasOwn(stored(), 'mouseName'), Object.hasOwn(scenario.input, 'mouseName'));
      const reread = await api('GET', '/api/workspaces');
      assert.equal(reread.body.workspaces.find(row => row.id === id).mouseName, scenario.input.mouseName || scenario.input.displayName);
    });
  }
});
