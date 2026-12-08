import test from 'node:test';
import assert from 'node:assert/strict';
import { avatarFor, workspaceAvatarFor } from '../src/avatars.js';
import { WindowAvatarCache } from '../src/profileActions.js';
import { withSideAvatars } from '../src/sideDirectory.js';
import { directoryEntries } from '../src/windowDirectory.js';
import { avatarInitial } from './avatar-initial.mjs';

const theme = { '--surface-divider': '#000001', '--border-avatar-overlay': '#000002', '--ink-avatar-action': '#000003', '--ui': "'Theme UI', sans-serif", '--font-control': '.8125rem' };
globalThis.document = { documentElement: {} };
globalThis.getComputedStyle = () => ({ getPropertyValue: name => theme[name] });

test('a window without its own avatar gets the first character of its shown name, drawn with the theme variables', () => {
  for (const name of ['backend', 'codex', 'architect', 'reviewer', 'companion']) {
    const src = avatarFor(name);
    assert.ok(src.startsWith('data:image/svg+xml,'), `${name} is no longer a household portrait`);
    assert.equal(avatarInitial(src), name[0]);
  }
  assert.equal(avatarInitial(avatarFor('backend', undefined, '乙鼠')), '乙');
  assert.equal(avatarInitial(avatarFor('x', 'assistant', '🐹仓鼠')), '🐹');
  assert.equal(avatarInitial(avatarFor('x', 'assistant', '𠮷野家')), '𠮷');
  assert.equal(avatarInitial(avatarFor(undefined)), '?');
  assert.equal(avatarInitial(avatarFor('<b>')), '&#60;');
  const svg = decodeURIComponent(avatarFor('甲').split(',')[1]);
  for (const value of ['#000001', '#000002', '#000003', '.8125rem', '&#39;Theme UI&#39;, sans-serif']) assert.ok(svg.includes(value), value);
  assert.equal(avatarFor(null, 'user'), './assets/pitapat-chef.png');
});

test('a workspace default takes the main window name, never a side window name', () => {
  const agents = { main: { displayName: '甲' }, side: { displayName: '副窗 · 线' } };
  const workspace = { id: 'backend', displayName: '后台', mouseName: '乙鼠', windows: ['side', 'main'] };
  assert.equal(avatarInitial(workspaceAvatarFor(workspace, agents, [{ id: 'side' }])), '甲');
  assert.equal(avatarInitial(workspaceAvatarFor(workspace, agents, undefined)), '乙');
  assert.equal(avatarInitial(workspaceAvatarFor({ id: 'backend', windows: [] }, {}, [])), 'b');
});

test('side windows without their own avatar share the workspace default through the avatar cache and side directory, awake or collected', async () => {
  const agents = { main: { displayName: 'backend', transport: 'local' }, awake: { displayName: '旧别称 · 编辑器', transport: 'local' }, collected: { displayName: '旧别称 · 历史', transport: 'local' } };
  const workspaces = [{ id: 'desk', displayName: '工作区', windows: ['main', 'awake'] }];
  const sides = ['awake', 'collected'].map(id => ({ id, workspace: 'desk', displayName: agents[id].displayName, mouseName: 'frontend', side: { collected: id === 'collected', parentThread: '线' } }));
  let published;
  const cache = new WindowAvatarCache(value => { published = value; }, () => { throw Error('no avatar revision, nothing to read'); });
  cache.sync(['main', 'awake']);
  cache.setDefaults(workspaces, agents, sides);
  await cache.refresh({ main: { transport: 'local', avatarRevision: null }, awake: { transport: 'local', avatarRevision: null } });
  const rows = directoryEntries(workspaces, agents, sides, withSideAvatars(published, workspaces, agents, sides)).filter(row => row.side);
  assert.deepEqual(rows.map(row => [row.id, row.name]), [['awake', 'frontend'], ['collected', 'frontend']]);
  assert.equal(avatarInitial(rows[0].avatar), 'b', 'awake side shares the workspace default');
  assert.equal(avatarInitial(rows[1].avatar), 'b', 'collected side shares the workspace default');
});
