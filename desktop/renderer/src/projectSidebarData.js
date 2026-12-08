import { threadBuilding, threadDiscussing } from './board/thread-words.js';
import { avatarFor } from './avatars.js';
import { sideWindowPresentation } from './sideWindowPresentation.js';

export function workspaceMatches(workspace, owner) {
  return !!owner && [workspace.id, workspace.mouseName, workspace.displayName, workspace.homeIdentity?.id,
    workspace.homeIdentity?.name, ...(workspace.homeIdentity?.aliases || [])].includes(owner);
}

export function threadOwnerWindow(thread, workspaces, agents, sides) {
  const sideIds = new Set((sides || []).map(side => side.id));
  const spaces = workspaces.filter(space => workspaceMatches(space, thread.owner));
  const mains = spaces.flatMap(space => space.windows.filter(id => agents[id] && !sideIds.has(id)).map(id => ({ id, space })));
  const main = sides !== null && mains.length === 1 ? mains[0] : null;
  return { id: main?.id, name: main ? main.space.mouseName || agents[main.id].displayName || thread.owner : spaces[0]?.mouseName || thread.owner || '负责人未知',
    unavailable: sides === null ? '副窗清单还没读到' : mains.length > 1 ? '主窗不止一个' : '这台没有它的主窗' };
}

export function windowIdentity(reference, workspaces, agents, sides, avatars) {
  const named = new Set((sides || []).filter(side => side.displayName === reference).map(side => side.id));
  const matches = Object.keys(agents).filter(id => id === reference || agents[id].displayName === reference || named.has(id));
  const owner = threadOwnerWindow({ owner: reference }, workspaces, agents, sides);
  const id = agents[reference] ? reference : matches.length === 1 ? matches[0] : matches.length ? undefined : owner.id;
  const name = id ? sideWindowPresentation(sides, { id, name: agents[id].displayName || id }).name : owner.name;
  return { id, name, avatar: (id && avatars[id]) || avatarFor(reference, undefined, name) };
}

export function sidebarThreads(threads) {
  return threads.filter(thread => thread.kind === 'main' && !thread.archived && (threadBuilding(thread) || threadDiscussing(thread)));
}

export function projectSidebarGroups(projects, threads, sides, asks, workspaces, agents) {
  const active = sidebarThreads(threads);
  const groups = projects.map(project => ({ ...project, lines: [] }));
  const ungrouped = { id: '', name: '未分组', lines: [] };
  for (const thread of active) {
    const windows = (sides || []).filter(side => side.side?.parentThread === thread.name);
    const awake = windows.filter(side => side.side.collected !== true);
    const questions = asks.filter(ask => (ask.thread === thread.name || windows.some(side => side.side.branch === ask.thread)) && ask.state !== 'closed').map(ask => ask.text).filter(Boolean);
    if (!questions.length && thread.needs_human) questions.push(thread.needs_human);
    const group = thread.project ? groups.find(project => project.id === thread.project) : ungrouped;
    if (!group) continue;
    group.lines.push({ thread, windows, awake, questions, group: questions.length ? 'ask' : awake.length ? 'doing' : 'rest',
      reason: thread.blocked_by ? `卡住：${thread.blocked_by}` : sides === null ? '副窗清单还没读到' : threadDiscussing(thread) ? '讨论中' : windows.length ? `${windows.length} 只副窗都收了` : '还没有副窗' });
  }
  groups.sort((a, b) => Number(b.lines.some(line => line.awake.length)) - Number(a.lines.some(line => line.awake.length)));
  if (ungrouped.lines.length) groups.push(ungrouped);
  return groups.filter(project => !project.id || sides === null || project.lines.some(line => line.windows.length || threadOwnerWindow(line.thread, workspaces, agents, sides).id));
}

export function sideWindowOrders(side, thread, orders, workspaces) {
  const workspace = workspaces.find(space => space.id === side.workspace);
  return orders.filter(order => order.thread === thread.name && [side.id, side.displayName].includes(order.assignee)
    || order.thread === thread.name && workspace && workspaceMatches(workspace, order.assignee));
}
