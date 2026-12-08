export function queuedGroupCount(queued) {
  return Array.isArray(queued) ? queued.length : null;
}

export function workspaceSideState(workspaces, id) {
  if (!Array.isArray(workspaces)) return null;
  return workspaces.find(item => item?.workspace === id) || null;
}

export function awakeSidesFor(sides, workspace) {
  if (!Array.isArray(sides)) return [];
  return sides.filter(item => item?.workspace === workspace && item?.side?.collected !== true);
}

export function matchingSideWindow(sides, workspace, thread) {
  if (!Array.isArray(sides)) return null;
  return sides.find(item => item?.workspace === workspace && item?.side?.parentThread === thread && item?.side?.collected !== true) || null;
}

export function windowKnown(id, agents, workspaces, sides) {
  const side = (Array.isArray(sides) ? sides : []).find(item => item?.id === id);
  const named = typeof side?.displayName === 'string' && side.displayName
    || typeof agents?.[id]?.displayName === 'string' && agents[id].displayName;
  return Boolean(id && agents?.[id] && named && (Array.isArray(workspaces) ? workspaces : []).some(workspace => Array.isArray(workspace?.windows) && workspace.windows.includes(id)));
}
