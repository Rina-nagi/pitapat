import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { all, button, click, failOnConsoleErrors, load, mount, settled, type } from './dom-harness.mjs';

failOnConsoleErrors();
const h = React.createElement;
const LIST = '/api/mcp/external';
const SEEN = '/api/mcp/external/import-notice/seen';
const workspaces = [{ id: 'desk', displayName: 'Desk' }, { id: 'lab', displayName: 'Lab' }];
const docsRead = { docs: Object.fromEntries(['system', 'user', 'base', 'claude', 'agents'].map(key => [key, { key, state: 'missing', bytes: 0, symlink: false }])), baseSource: 'app' };

const commandEntry = (patch = {}) => ({ id: 'files', name: 'files', type: 'command', command: 'npx', args: ['-y', 'files-mcp'], env: [{ name: 'TOKEN', filled: true }], enabled: true, workspaceIds: ['desk'], status: { state: 'connected' }, ...patch });
const urlEntry = (patch = {}) => ({ id: 'notes', name: 'notes', type: 'url', url: 'https://mcp.example.test/notes', headers: [], enabled: true, workspaceIds: [], status: { state: 'auth_required', reason: '这个 MCP 要先授权。' }, ...patch });

function mcpClient({ entries = [], imported, read, kind = 'local' } = {}) {
  const calls = [];
  const client = {
    device: () => ({ kind }),
    bridge: kind === 'local' ? { openMcpAuthorization: async () => ({ ok: true }) } : {},
    api(path, options = {}) {
      calls.push({ method: options.method || 'GET', path, body: options.body });
      if (!options.method && path === LIST) return read ? read() : Promise.resolve({ entries, ...(imported ? { imported } : {}) });
      if (path === SEEN) return Promise.resolve({ ok: true });
      if (path === '/api/workspaces/desk/docs') return Promise.resolve(docsRead);
      return Promise.resolve(path.startsWith(LIST) ? { entries } : {});
    },
  };
  const writes = () => calls.filter(call => call.method !== 'GET' && call.path.startsWith(LIST) && call.path !== SEEN);
  return { client, calls, writes };
}

async function settings(t, options) {
  const fake = mcpClient(options);
  const view = await mount(h(load('ExternalMcpSettings.jsx'), { client: fake.client, workspaces, disabled: false }));
  t.after(view.unmount);
  await settled();
  const root = view.container;
  return { ...fake, root, dialog: () => root.querySelector('dialog.mcp-edit-dialog'), confirm: () => all(root, 'dialog').find(node => node.textContent.includes('无法恢复')) };
}

const field = (scope, id) => scope.querySelector(`#${id}`);
async function fillPair(scope, kind, name, value) {
  const names = all(scope, `input[id^="mcp-${kind}-name-"]`), values = all(scope, `input[id^="mcp-${kind}-value-"]`);
  await type(names.at(-1), name); await type(values.at(-1), value);
}

test('adding a command MCP posts the command, one argument per line and its environment variables', async t => {
  const s = await settings(t);
  await click(button(s.root, '添加'));
  const dialog = s.dialog();
  await type(field(dialog, 'mcp-name'), 'files');
  await type(field(dialog, 'mcp-command'), 'npx');
  await type(field(dialog, 'mcp-args'), '-y\nfiles-mcp\n');
  await click(button(dialog, '添加环境变量'));
  await fillPair(dialog, 'env', 'TOKEN', 'secret-value');
  await click(button(dialog, '添加')); await settled();
  assert.deepEqual(s.writes(), [{ method: 'POST', path: LIST, body: { name: 'files', type: 'command', command: 'npx', args: ['-y', 'files-mcp'], env: { TOKEN: 'secret-value' }, workspaceIds: [] } }]);
  assert.equal(s.dialog(), null);
  assert.match(s.root.textContent, /已保存「files」。/);
});

test('adding a URL MCP posts the address and request headers instead of a command', async t => {
  const s = await settings(t);
  await click(button(s.root, '添加'));
  const dialog = s.dialog();
  await type(field(dialog, 'mcp-name'), 'notes');
  await click(button(dialog, '网址'));
  await type(field(dialog, 'mcp-url'), 'https://mcp.example.test/notes');
  await click(button(dialog, '添加请求头'));
  await fillPair(dialog, 'headers', 'Authorization', 'Bearer sample');
  await click(button(dialog, '添加')); await settled();
  assert.deepEqual(s.writes(), [{ method: 'POST', path: LIST, body: { name: 'notes', type: 'url', url: 'https://mcp.example.test/notes', headers: { Authorization: 'Bearer sample' }, workspaceIds: [] } }]);
});

test('editing leaves a filled secret out of the request when its value stays empty', async t => {
  const s = await settings(t, { entries: [commandEntry()] });
  await click(button(s.root, '编辑 files'));
  const dialog = s.dialog();
  assert.equal(all(dialog, 'input[id^="mcp-env-value-"]')[0].placeholder, '已填 · 留空不改');
  await type(field(dialog, 'mcp-command'), 'bunx');
  await click(button(dialog, '保存')); await settled();
  assert.deepEqual(s.writes(), [{ method: 'PATCH', path: `${LIST}/files`, body: { command: 'bunx' } }]);
});

test('deleting asks first and only sends DELETE after the confirmation', async t => {
  const s = await settings(t, { entries: [commandEntry()] });
  await click(button(s.root, '编辑 files'));
  await click(button(s.dialog(), '删除此 MCP'));
  const confirm = s.confirm();
  assert.match(confirm.textContent, /工作区 Desk 将不能再用它，已填的环境变量一起删除，无法恢复。/);
  assert.deepEqual(s.writes(), []);
  await click(button(confirm, '删除')); await settled();
  assert.deepEqual(s.writes(), [{ method: 'DELETE', path: `${LIST}/files`, body: undefined }]);
  assert.match(s.root.textContent, /已删除「files」。/);
});

test('the enable switch saves at once through the enabled route', async t => {
  const s = await settings(t, { entries: [commandEntry()] });
  await click(button(s.root, '启用 files')); await settled();
  assert.deepEqual(s.writes(), [{ method: 'PUT', path: `${LIST}/files/enabled`, body: { enabled: false } }]);
});

test('an unreadable list offers retry instead of an add button, and retry reads again', async t => {
  let fail = true;
  const s = await settings(t, { read: () => fail ? Promise.reject(Object.assign(new Error('down'), { status: 500 })) : Promise.resolve({ entries: [] }) });
  assert.equal(button(s.root, '添加'), undefined);
  assert.match(s.root.textContent, /读取失败，请重试。/);
  assert.doesNotMatch(s.root.textContent, /还没有添加 MCP/);
  fail = false;
  await click(button(s.root, '重试')); await settled();
  assert.ok(button(s.root, '添加'));
  assert.match(s.root.textContent, /还没有添加 MCP。/);
});

test('a state the screen does not know shows as not connected with the backend reason, without failing the section', async t => {
  const s = await settings(t, { entries: [commandEntry({ status: { state: 'warming_up', reason: '后台正在准备。' } })] });
  const item = s.root.querySelector('.mcp-item');
  assert.match(item.textContent, /○ 未连接/);
  assert.match(item.textContent, /后台正在准备。/);
  assert.ok(button(s.root, '添加'));
});

test('browser authorization buttons only appear when looking at this computer', async t => {
  const here = await settings(t, { entries: [urlEntry()] });
  assert.ok(button(here.root, '在浏览器中授权'));
  const other = await settings(t, { entries: [urlEntry()], kind: 'ssh' });
  assert.equal(button(other.root, '在浏览器中授权'), undefined);
  assert.match(other.root.textContent, /服务器上不能在浏览器中授权，可以改填请求头。/);
});

test('an import notice shows once and is marked seen once; without one nothing is shown or sent', async t => {
  const notice = await settings(t, { entries: [commandEntry()], imported: { count: 2 } });
  assert.match(notice.root.textContent, /已从 Claude Code 导入 2 个。/);
  await click(button(notice.root, '启用 files')); await settled();
  assert.equal(notice.calls.filter(call => call.path === SEEN && call.method === 'POST').length, 1);
  const quiet = await settings(t, { entries: [commandEntry()] });
  assert.doesNotMatch(quiet.root.textContent, /已从 Claude Code 导入/);
  assert.equal(quiet.calls.filter(call => call.path === SEEN).length, 0);
});

test('the workspace MCP tab switches one MCP for this workspace through the workspace route', async t => {
  const fake = mcpClient({ entries: [commandEntry({ workspaceIds: [] })] });
  const props = { workspace: { id: 'desk', displayName: 'Desk', mouseName: '鼠', windows: [] }, client: fake.client, onSaveAvatar: async () => {}, onArchive: async () => {}, onClose() {}, onSave: async () => ({}), mcp: { workspaces, onOpenGlobalSettings() {} } };
  const view = await mount(h(load('WorkspaceSettingsDialog.jsx'), props));
  t.after(view.unmount); await settled();
  await click(all(view.container, '[role="tab"]').find(node => node.textContent === 'MCP')); await settled();
  const row = all(view.container, '.window-setting-row').find(node => node.textContent.includes('files'));
  await click(row.querySelector('[role="switch"]')); await settled();
  assert.deepEqual(fake.writes(), [{ method: 'PUT', path: `${LIST}/files/workspaces/desk`, body: { enabled: true } }]);
});
