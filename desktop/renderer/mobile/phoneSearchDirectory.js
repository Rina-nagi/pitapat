import { directoryEntries } from '../src/windowDirectory.js';
import { avatarFor } from '../src/avatars.js';

function residentEntries(crew) {
  return Object.entries(crew.agents).filter(([, agent]) => agent.residence).map(([id, agent]) => {
    const name = agent.displayName || id;
    return { id, name, avatar: crew.avatars?.[id] || avatarFor(id, undefined, name), side: agent.residence.kind === 'side', collected: agent.residence.collected === true, workspace: agent.residence.name };
  });
}

const windowsOf = crew => [...directoryEntries(crew.workspaces, crew.agents, crew.sideWindows, crew.avatars), ...residentEntries(crew)];

// 窗口段照首页的分法（phoneWindowGroups）：一扇窗只出一行，标的设备和首页一样，打开时去首页点它会去的那台。
export function matchPhoneWindows(groups, query, only) {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  return groups.filter(group => group.device && (only === null || group.device.id === only)).flatMap(group => windowsOf(group.crew)
    .filter(entry => entry.name.toLocaleLowerCase().includes(needle))
    .map(entry => ({ ...entry, deviceId: group.fallback ? 'home' : group.device.id, deviceName: group.device.name })));
}

// 群名、会议名只有家这台的：手机只连着家这台的群和会议。
export function phoneSearchDirectory({ devices, homeCrew, states, groupName, meetings }) {
  return new Map(devices.map(device => {
    const crew = device.id === 'home' ? homeCrew : states[device.id];
    const entry = { windows: crew ? windowsOf(crew) : [] };
    return [device.id, device.id === 'home' ? { ...entry, groupName, meetings: Object.fromEntries(meetings.map(room => [room.id, room.topic])) } : entry];
  }));
}
