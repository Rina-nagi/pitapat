import { useEffect } from 'react';
import { workspaceWindowGroups } from './sideWindows.js';
import { sideWindowPresentation } from './sideWindowPresentation.js';
import { avatarFor } from './avatars.js';

export function directoryEntries(workspaces, agents, sides, avatars = {}) {
  return (workspaces || []).flatMap(workspace => {
    const groups = workspaceWindowGroups(workspace, agents, sides);
    const entry = collected => ({ id, side }) => {
      const name = side?.displayName || agents[id].displayName || id, shown = sideWindowPresentation(sides, { id, name }).name;
      return { id, name: shown, avatar: avatars[id] || avatarFor(id, undefined, shown), side: !!side, collected, workspace: workspace.displayName || workspace.id };
    };
    return [...groups.awake.map(entry(false)), ...groups.collected.map(entry(true))];
  });
}

export function createWindowDirectory() {
  let byDevice = new Map();
  const listeners = new Set();
  const publish = next => { byDevice = next; listeners.forEach(listener => listener()); };
  return {
    snapshot: () => byDevice,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    set(deviceId, entry) { publish(new Map(byDevice).set(deviceId, entry)); },
    forget(deviceId) {
      if (!byDevice.has(deviceId)) return;
      const next = new Map(byDevice);
      next.delete(deviceId);
      publish(next);
    },
  };
}

export function matchWindows(byDevice, devices, query, only) {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return [];
  return devices.filter(device => device.state === 'ready' && device.enabled !== false && (only === null || device.id === only)).flatMap(device => (byDevice.get(device.id)?.windows || [])
    .filter(entry => entry.name.toLocaleLowerCase().includes(needle))
    .map(entry => ({ ...entry, deviceId: device.id, deviceName: device.name })));
}

export function useWindowDirectoryEntry(directory, deviceId, { workspaces, agents, sides, avatars, groupName, meetings }) {
  useEffect(() => {
    directory?.set(deviceId, { windows: directoryEntries(workspaces, agents, sides, avatars), groupName, meetings: Object.fromEntries((meetings || []).map(room => [room.id, room.topic])) });
  }, [directory, deviceId, workspaces, agents, sides, avatars, groupName, meetings]);
}
