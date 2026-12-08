// A successful seat read replaces identity: a missing model is unknown,
// not permission to reuse the previous runner's cached model.
export function seatAgent(agent, seat) {
  return { ...agent, displayName: seat.displayName,
    launchReady: true, workspace: seat.workspace, workDir: seat.workDir ?? '', workDirOverride: seat.workDirOverride ?? '',
    extraArgs: seat.extraArgs || [], effort: seat.effort || '', runner: seat.runner, provider: seat.modelProvider ?? '', capabilities: seat.capabilities,
    compactKind: seat.compactKind || 'work', lifetick: seat.lifetick === true, wakeMessage: seat.wakeMessage ?? null, quotaSwap: seat.quotaSwap || null,
    ...Object.fromEntries(['autoWash', 'autoWashActive', 'autoCompact', 'washRule', 'autoCompactAvailable', 'idleShutdown'].filter(key => seat[key] !== undefined).map(key => [key, seat[key]])),
    permissions: seat.permissions || 'ask', localMcp: seat.localMcp !== false, kimiCu: seat.kimiCu !== false, model: seat.pi?.model || seat.acp?.model || seat.model || null };
}

// Re-reading every seat on each poll stalls typing once collected side windows pile up:
// only identity edits re-read them all; otherwise a window re-reads after a brain change.
export function createSeatReads({ api, refresh, memory, known, apply }) {
  const wanted = new Map(), sent = new Map();
  let every = false, sends = 0;
  const send = ids => { sends += 1; for (const id of ids) sent.set(id, sends); return sends; };
  const show = (id, { brain, brains }, seat, ticket) => {
    if (sent.get(id) !== ticket) return;
    if (known(id)) brains.set(id, brain); // a reply for a removed window is dropped by apply, so it must not count as read
    apply(id, seat);
  };
  const one = (id, entry) => refresh(`identity:${id}`, async () => {
    const ticket = send([id]);
    return { ticket, seat: await api(`/api/agents/${encodeURIComponent(id)}/seat`) };
  }, ({ ticket, seat }) => show(id, entry, seat, ticket));
  const many = list => {
    for (const [id, entry] of list) wanted.set(id, entry);
    return refresh('identity:seats', async () => {
      const asked = new Map(wanted), ticket = send(asked.keys());
      try { return { asked, ticket, seats: await api('/api/agents/seats') }; }
      catch (error) { if (error.status === 404) return { asked, legacy: true }; throw error; }
    }, ({ asked, ticket, seats, legacy }) => {
      for (const [id, entry] of asked) {
        if (wanted.get(id) === entry) wanted.delete(id);
        if (legacy) one(id, entry);
        else if (Object.hasOwn(seats, id)) show(id, entry, seats[id], ticket);
      }
    });
  };
  return {
    everyNext() { every = true; },
    read(key, data, active) {
      const all = every; every = false;
      const brains = memory.get(key) || new Map();
      memory.set(key, brains);
      for (const id of brains.keys()) if (!Object.hasOwn(data, id)) brains.delete(id);
      const list = [];
      for (const [id, status] of Object.entries(data)) {
        const brain = JSON.stringify([status.runner ?? null, status.lastBrainSwitch ?? null]);
        if (all || id === active || brains.get(id) !== brain) list.push([id, { brain, brains }]);
      }
      return list.length < 2 ? Promise.all(list.map(([id, entry]) => one(id, entry))) : many(list);
    },
  };
}
