import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, button, click, dispatch, failOnConsoleErrors, load, mount, replaceGlobal, settled, submit, text, type } from './dom-harness.mjs';

failOnConsoleErrors();

const MobilePrivateHeader = load('../mobile/MobilePrivateHeader.jsx');
const MobileSettings = load('../mobile/MobileSettings.jsx');
const MobileConversation = load('../mobile/MobileConversation.jsx');
const MobileCrewGroup = load('../mobile/MobileGroups.jsx', 'MobileCrewGroup');

function mockCanvasAndDecode(t) {
  const png = new Blob(['mobile-avatar-png'], { type: 'image/png' });
  const preview = { clearRect() {}, drawImage() {} };
  const exported = { scale() {}, beginPath() {}, clip() {}, arc() {}, drawImage() {} };
  t.mock.method(HTMLCanvasElement.prototype, 'getContext', function () { return this.isConnected ? preview : exported; });
  t.mock.method(HTMLCanvasElement.prototype, 'toBlob', function (callback) { callback(png); });
  replaceGlobal(t, 'createImageBitmap', async () => ({ width: 120, height: 120, close() {} }));
  return png;
}

async function pickAndSaveAvatar(dialog) {
  const picker = dialog.querySelector('input[type="file"]');
  const file = new File([new Uint8Array([1, 2, 3])], 'photo.jpg', { type: 'image/jpeg' });
  Object.defineProperty(picker, 'files', { configurable: true, value: [file] });
  await dispatch(picker, new Event('change', { bubbles: true }));
  await settled();
  await click(button(dialog, '保存头像'));
  await settled();
}

test('mobile private header renames local windows, displays server errors, hides rename for residence or non-local windows, and shows every avatar without an edit entry', async t => {
  const renames = [];
  let failRename = true;
  const localProps = {
    selected: 'win-1',
    agent: { displayName: 'Helper', transport: 'local' },
    avatar: 'blob:current',
    sideWindows: [],
    state: 'idle',
    statusButton: React.createElement('button', { className: 'mobile-status-link', type: 'button' }, 'Idle'),
    onSaveName: async value => {
      renames.push(value);
      if (failRename) throw Object.assign(new Error('name rejected by backend'), { details: ['duplicate window name'] });
    },
  };
  const view = await mount(React.createElement(MobilePrivateHeader, localProps));
  t.after(view.unmount);

  await click(button(view.container, '修改Helper的名字'));
  const renameDialog = view.container.querySelector('dialog.rename-dialog');
  assert.ok(renameDialog?.matches(':modal'), 'rename opens the shared RenameDialog');
  await type(renameDialog.querySelector('input'), 'Renamed');
  await submit(renameDialog.querySelector('form'));
  await settled();
  assert.deepEqual(renames, ['Renamed']);
  assert.ok(view.container.querySelector('dialog.rename-dialog'), 'failed rename keeps the dialog open');
  assert.match(text(renameDialog), /name rejected by backend/);
  assert.match(text(renameDialog), /duplicate window name/);

  failRename = false;
  await submit(renameDialog.querySelector('form'));
  await settled();
  assert.deepEqual(renames, ['Renamed', 'Renamed']);
  assert.equal(view.container.querySelector('dialog.rename-dialog'), null, 'successful rename closes the dialog');

  assert.equal(view.container.querySelector('.avatar-image').getAttribute('src'), 'blob:current');
  assert.equal(view.container.querySelector('.editable-avatar'), null, 'avatar changes live in settings, not the conversation header');

  for (const agent of [
    { displayName: 'Remote Resident', transport: 'local', residence: { device: 'other', name: 'Other Mac', kind: 'main' } },
    { displayName: 'External Agent', transport: 'external' },
  ]) {
    const blocked = await mount(React.createElement(MobilePrivateHeader, { ...localProps, agent }));
    t.after(blocked.unmount);
    assert.equal(blocked.container.querySelector('.mobile-rename-trigger'), null, `${agent.displayName} has no rename button`);
    assert.ok(blocked.container.querySelector('.avatar-image'), `${agent.displayName} still shows its avatar`);
    assert.equal(blocked.container.querySelector('.editable-avatar'), null, `${agent.displayName} has no avatar button`);
    assert.equal(text(blocked.container.querySelector('.mobile-heading strong')), agent.displayName);
  }
});

test('mobile settings saves profile name and avatar through shared editors and disables both when offline', async t => {
  const png = mockCanvasAndDecode(t);
  const names = [], avatars = [];
  let failName = true;
  const props = {
    client: { api: async () => ({ enabled: false }), subscribe: () => () => {}, revision: () => 0 },
    crew: { workspaces: [], agents: {}, readWorkspaceArchives: async () => ({ archives: [], nextCursor: null }), restoreWorkspace: async () => ({}) },
    connected: true,
    unreachable: false,
    profile: { name: 'Owner', avatar: 'blob:owner' },
    onSaveName: async value => {
      names.push(value);
      if (failName) throw new Error('profile write denied');
    },
    onSaveAvatar: async blob => { avatars.push(blob); },
  };
  const view = await mount(React.createElement(MobileSettings, props));
  t.after(view.unmount);

  await click(button(view.container, '修改Owner的名字'));
  const input = view.container.querySelector('input[aria-label="新的名字"]');
  await type(input, 'New Owner');
  await submit(view.container.querySelector('.mobile-profile form'));
  await settled();
  assert.deepEqual(names, ['New Owner']);
  assert.match(text(view.container), /profile write denied/);

  failName = false;
  await submit(view.container.querySelector('.mobile-profile form'));
  await settled();
  assert.deepEqual(names, ['New Owner', 'New Owner']);
  assert.equal(view.container.querySelector('input[aria-label="新的名字"]'), null);

  await click(button(view.container, '更换Owner的头像'));
  const avatarDialog = view.container.querySelector('dialog.avatar-dialog');
  assert.ok(avatarDialog?.matches(':modal'));
  await pickAndSaveAvatar(avatarDialog);
  assert.deepEqual(avatars, [png]);

  await view.rerender(React.createElement(MobileSettings, { ...props, connected: false }));
  assert.equal(view.container.querySelector('.mobile-profile .editable-avatar').disabled, true);
  assert.equal(view.container.querySelector('.mobile-profile .name-pencil').disabled, true);
});

test('private and crew group message avatars show for every sender without an edit entry', async t => {
  const agents = {
    local: { displayName: 'Local Mouse', transport: 'local' },
    resident: { displayName: 'Resident Mouse', transport: 'local', residence: { device: 'mac-2', name: 'Mac 2', kind: 'main' } },
    external: { displayName: 'External Mouse', transport: 'external' },
  };
  const baseCrew = {
    transport: 'ready',
    agents,
    agentsReady: true,
    avatars: { local: 'blob:local', resident: 'blob:resident', external: 'blob:external' },
    profile: { name: 'Owner', avatar: 'blob:owner' },
    sideWindows: [],
    meetingRequests: [],
    meetingRequestsReady: true,
    readOlder() {}, readOlderGroup() {}, noteKeep() {}, noteKeepGroup() {},
    rooms: {
      local: {
        state: 'idle', disconnected: false, approvals: {}, approvalsReady: true,
        messages: [
          { id: 'm-user', role: 'user', text: 'hello', date: '2026-11-30T10:00:00Z' },
          { id: 'm-local', role: 'assistant', text: 'hi', date: '2026-11-30T10:01:00Z' },
        ],
      },
      resident: {
        state: 'idle', disconnected: false, approvals: {}, approvalsReady: true,
        messages: [{ id: 'm-res', role: 'assistant', text: 'from remote', date: '2026-11-30T10:02:00Z' }],
      },
    },
    group: [
      { id: 'g-local', role: 'assistant', windowId: 'local', text: 'group local', date: '2026-11-30T10:03:00Z' },
      { id: 'g-resident', role: 'assistant', windowId: 'resident', text: 'group resident', date: '2026-11-30T10:04:00Z' },
      { id: 'g-external', role: 'assistant', windowId: 'external', text: 'group external', date: '2026-11-30T10:05:00Z' },
    ],
  };
  const client = { deviceId: 'home', key: (...parts) => parts.join(':'), revision: () => 0 };

  const privateView = await mount(React.createElement(MobileConversation, {
    crew: baseCrew, client, selected: 'local', connected: true, draft: '', onChange() {}, pending: false, onSend: async () => true,
    attachments: [], onAddFiles() {}, onRemoveAttachment() {},
  }));
  t.after(privateView.unmount);

  const avatarsOf = view => [...view.container.querySelectorAll('.message-identity > .avatar-image')].map(img => img.getAttribute('src'));
  assert.deepEqual(avatarsOf(privateView), ['blob:owner', 'blob:local']);
  assert.equal(privateView.container.querySelector('.editable-avatar'), null, 'avatar changes live in settings, not the conversation');

  const groupView = await mount(React.createElement(MobileCrewGroup, {
    name: '工单群', crew: baseCrew, client, connected: true, draft: '', onChange() {}, onSend: async () => true, pending: false,
    attachments: [], onAddFiles() {}, onRemoveAttachment() {},
  }));
  t.after(groupView.unmount);

  assert.deepEqual(avatarsOf(groupView), ['blob:local', 'blob:resident', 'blob:external']);
  assert.equal(groupView.container.querySelector('.editable-avatar'), null);
});
