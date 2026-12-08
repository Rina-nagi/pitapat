function presenceOf(windows, statuses) {
  const rows = windows.map(window => ({ window, status: statuses[window.id] || {} }));
  if (rows.some(({ status }) => ['busy', 'starting', 'waiting_approval'].includes(status.state)
      || status.queueLength > 0)) return { state: 'busy', detail: 'source:app' };
  if (rows.some(({ status }) => status.state === 'idle')) return { state: 'idle', detail: 'source:app' };
  const state = rows[0]?.status.state || 'unknown';
  return { state: 'stopped', detail: `source:app:${state}` };
}

module.exports = function homePresence(windows, statuses, manager = null) {
  const agents = {};
  const byMouse = new Map();
  for (const window of windows) {
    const id = window.workspaceIdentity?.id;
    if (window.transport !== 'local' || !id) continue;
    if (!byMouse.has(id)) byMouse.set(id, []);
    byMouse.get(id).push(window);
  }
  for (const [id, mouseWindows] of byMouse) {
    const mains = mouseWindows.filter(window => !window.side);
    const main = (mains.length ? manager?.activeCompanionWindow?.(mains) : null) || mains[0];
    agents[id] = presenceOf(main ? [main] : mouseWindows, statuses);
  }
  return { agents };
};
