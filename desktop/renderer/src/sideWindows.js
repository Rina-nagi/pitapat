export function sideWindowFor(sides, id) {
  if (!Array.isArray(sides)) return null;
  return sides.find(item => item?.id === id) || null;
}

const collected = side => side?.side?.collected === true;

export function workspaceWindowIds(workspace, sides) {
  const ids = new Set(workspace.windows || []);
  for (const side of sides || []) if (side?.workspace === workspace.id) ids.add(side.id);
  return [...ids];
}

export function workspaceWindowGroups(workspace, agents, sides) {
  const rows = workspaceWindowIds(workspace, sides).filter(id => agents[id]).map(id => ({ id, side: sideWindowFor(sides, id) }));
  return { awake: rows.filter(item => !collected(item.side)), collected: rows.filter(item => collected(item.side)) };
}

export function collectedPageRows(rows, agents, sides) {
  return rows.filter(row => agents[row.id]).map(row => ({ id: row.id, side: sideWindowFor(sides, row.id) || row })).filter(item => collected(item.side));
}

export function windowWorkspace(workspaces, sides, id) {
  const workspace = workspaces.find(item => item.windows.includes(id));
  if (workspace) return workspace;
  const side = (sides || []).find(item => item.id === id);
  return side ? workspaces.find(item => item.id === side.workspace) : undefined;
}

export function windowInWorkspace(workspaces, sides, id, workspaceId) {
  return !!workspaceId && windowWorkspace(workspaces, sides, id)?.id === workspaceId;
}

export function collectedCount(sideWindowWorkspaces, workspaceId) {
  return (sideWindowWorkspaces || []).find(item => item?.workspace === workspaceId)?.collectedCount || 0;
}

export function sideWindowLimit(workspaces, workspaceId) {
  if (!Array.isArray(workspaces)) return null;
  const state = workspaces.find(item => item?.workspace === workspaceId);
  return Number.isSafeInteger(state?.limit) ? state.limit : null;
}
