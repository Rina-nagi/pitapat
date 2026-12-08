export function phoneWindowGroups(devices, home, states) {
  const live = new Set(devices.filter(device => device.id !== 'home' && device.state === 'ready' && states[device.id]?.transport === 'ready' && states[device.id]?.agentsReady).map(device => device.residenceDevice).filter(Boolean));
  const agents = Object.fromEntries(Object.entries(home.agents).filter(([, agent]) => !agent.residence || !live.has(agent.residence.device)));
  const homeCrew = { ...home, agents };
  const groups = [{ device: devices.find(device => device.id === 'home'), crew: homeCrew, connected: home.transport === 'ready' }];
  for (const device of devices.filter(device => device.id !== 'home')) {
    const state = states[device.id];
    const connected = device.state === 'ready' && state?.transport === 'ready' && state?.agentsReady;
    const fallback = Object.fromEntries(Object.entries(agents).filter(([, agent]) => agent.residence?.device === device.residenceDevice));
    for (const id of Object.keys(fallback)) delete agents[id];
    groups.push({ device, connected, crew: connected ? { ...state, agents: Object.fromEntries(Object.entries(state.agents).filter(([, agent]) => !agent.residence)) } : { ...home, agents: fallback, workspaces: [] }, fallback: !connected });
  }
  return groups;
}
