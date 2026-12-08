import { sideWindowFor } from './sideWindows.js';
import { sideWindowPresentation } from './sideWindowPresentation.js';

const windowName = (sides, agents, id) => sideWindowPresentation(sides,
  { id, name: sideWindowFor(sides, id)?.displayName || agents[id]?.displayName || id }).name;

function relayState({ workspace: { relaying }, agents, sides, id }) {
  if (relaying?.from !== id && relaying?.to !== id) return null;
  return {
    label: relaying.to === id ? '正在唤醒' : '正在接力',
    relay: { from: relaying.from && windowName(sides, agents, relaying.from), to: windowName(sides, agents, relaying.to), waking: relaying.to === id },
  };
}

export function companionWindowState({ workspace, agents, sides, id } = {}) {
  if (!workspace || !agents) return null;
  const relaying = relayState({ workspace, agents, sides, id });
  if (relaying) return relaying;
  if (!workspace.activeMain) return null;
  const mains = workspace.windows.filter(windowId => agents[windowId] && !agents[windowId].side && !sideWindowFor(sides, windowId)?.side);
  if (mains.length < 2 || !mains.includes(id) || !mains.includes(workspace.activeMain)) return null;
  return {
    label: id === workspace.activeMain ? '当前' : '休眠',
    currentName: windowName(sides, agents, workspace.activeMain),
  };
}

export function dormantWindowStatus(state, status) {
  return state?.label === '休眠' && ['stopped', 'unspawned'].includes(status) ? '休眠' : null;
}

export function nextCompanionRelays(current, event) {
  if (!event) return {};
  const rest = Object.fromEntries(Object.entries(current).filter(([workspace]) => workspace !== event.workspace));
  return event.phase === 'start' ? { ...rest, [event.workspace]: { from: event.from, to: event.to } } : rest;
}

export const withCompanionRelays = (workspaces, relays) => workspaces.map(workspace => relays[workspace.id]
  ? { ...workspace, relaying: relays[workspace.id] } : workspace);
