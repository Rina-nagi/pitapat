import test from 'node:test';
import assert from 'node:assert/strict';
import { projectSidebarGroups, threadOwnerWindow, sideWindowOrders } from '../src/projectSidebarData.js';

const projects = [{ id: 'quiet', name: '安静项目' }, { id: 'active', name: '进行中项目' }];
const workspaces = [{ id: 'desk', mouseName: '实现鼠', homeIdentity: { id: 'maker', aliases: ['旧名字'] }, windows: ['main', 'side'] }];
const agents = { main: { displayName: '实现鼠' }, side: {} };
const threads = [
  { name: '讨论', project: 'quiet', kind: 'main', status: 'discussing', owner: 'maker' },
  { name: '在做', project: 'active', kind: 'main', status: 'building', owner: 'maker' },
  { name: '要决定', project: 'active', kind: 'main', status: 'building' },
  { name: '都收了', project: 'active', kind: 'main', status: 'building' },
  { name: '卡住', project: 'active', kind: 'main', status: 'building', blocked_by: '等外部回话' },
  { name: '没挂项目', kind: 'main', status: 'discussing' },
  { name: '分支', project: 'active', kind: 'branch', status: 'building' },
  { name: '完了', project: 'active', kind: 'main', status: 'done' },
  { name: '归档', project: 'active', kind: 'main', status: 'building', archived: true },
];
const sides = [
  { id: 'side', workspace: 'desk', displayName: '实现鼠 · 在做', side: { parentThread: '在做', branch: 'branch', collected: false } },
  { id: 'ask', workspace: 'desk', side: { parentThread: '要决定', collected: false } },
  { id: 'sleep', workspace: 'desk', side: { parentThread: '都收了', collected: true } },
];

test('projects put awake work first, ungrouped last, and each unfinished main in exactly one of three groups', () => {
  const result = projectSidebarGroups(projects, threads, sides, [{ thread: '要决定', text: '先做哪一个？', state: 'open' }], workspaces, agents);
  assert.deepEqual(result.map(item => item.id), ['active', 'quiet', '']);
  assert.deepEqual(result[0].lines.map(item => [item.thread.name, item.group]), [['在做', 'doing'], ['要决定', 'ask'], ['都收了', 'rest'], ['卡住', 'rest']]);
  assert.equal(result.flatMap(item => item.lines).length, 6);
  assert.equal(result[0].lines[1].awake.length, 1);
  assert.deepEqual(result[0].lines[1].questions, ['先做哪一个？']);
  assert.match(result[0].lines[2].reason, /副窗都收了/);
  assert.equal(result[0].lines[3].reason, '卡住：等外部回话');
  assert.equal(result[1].lines[0].reason, '讨论中');
});

test('needs_human still marks a decision; projects without windows hide but a unique owner main counts', () => {
  const result = projectSidebarGroups([...projects, { id: 'new', name: '刚建的' }], [{ ...threads[1], needs_human: '请决定' }], [], [], [{ ...workspaces[0], windows: ['main'] }], agents);
  assert.deepEqual(result.map(project => project.id), ['active']);
  assert.equal(result[0].lines[0].group, 'ask');
  assert.deepEqual(projectSidebarGroups(projects, threads, [], [], [], {}).map(project => project.id), ['']);
  assert.deepEqual(projectSidebarGroups(projects, [threads[3]], [sides[2]], [], [], {}).map(project => project.id), ['active']);
  assert.deepEqual(projectSidebarGroups(projects, [], null, [], [], {}).map(project => project.id), ['quiet', 'active']);
  assert.deepEqual(projectSidebarGroups(projects, [threads[0]], [], [], [{ ...workspaces[0], windows: ['main', 'other'] }], { main: {}, other: {} }), []);
});

test('branch questions map through existing side windows; unknown project reads do not relabel assigned threads as ungrouped', () => {
  const result = projectSidebarGroups(projects, threads, sides, [{ thread: 'branch', state: 'replied', text: '选哪一种？' }, { thread: 'branch', state: 'closed', text: '已决定' }], workspaces, agents);
  assert.equal(result[0].lines[0].group, 'ask'); assert.deepEqual(result[0].lines[0].questions, ['选哪一种？']);
  assert.equal(projectSidebarGroups([], threads, sides, [], workspaces, agents)[0].lines[0].thread.name, '没挂项目');
  assert.equal(projectSidebarGroups(projects, threads, null, [], workspaces, agents)[0].lines[0].reason, '副窗清单还没读到');
});

test('owner matches public home identity aliases, resolves only a unique main, and never chooses a side as owner', () => {
  for (const owner of ['desk', 'maker', '旧名字', '实现鼠']) assert.equal(threadOwnerWindow({ owner }, workspaces, agents, sides).id, 'main');
  assert.equal(threadOwnerWindow({ owner: '服务器鼠' }, workspaces, agents, sides).id, undefined);
  assert.equal(threadOwnerWindow({ owner: '服务器鼠' }, workspaces, agents, sides).name, '服务器鼠');
  assert.equal(threadOwnerWindow({ owner: 'maker' }, [{ ...workspaces[0], windows: ['main', 'side', 'second'] }], { ...agents, second: {} }, sides).id, undefined);
  assert.equal(threadOwnerWindow({ owner: 'maker' }, workspaces, agents, null).id, undefined);
});

test('side work only uses orders from its main thread and matching window or workspace identity', () => {
  const space = { id: 'desk', homeIdentity: { id: 'maker', aliases: ['实现鼠'] } };
  const orders = [
    { id: 'A', thread: '在做', assignee: 'maker' }, { id: 'B', thread: '在做', assignee: 'side' },
    { id: 'C', thread: '在做', assignee: '实现鼠 · 在做' }, { id: 'D', thread: '别的线', assignee: 'maker' },
    { id: 'E', thread: '在做', assignee: '别人' },
  ];
  assert.deepEqual(sideWindowOrders(sides[0], threads[1], orders, [space]).map(order => order.id), ['A', 'B', 'C']);
});
