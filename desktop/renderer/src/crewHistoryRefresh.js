export function createCrewHistoryRefresh({ timers, load, waitRounds }) {
  const pending = new Map();
  return {
    delay(id) {
      if (pending.has(id)) return;
      let release;
      const settled = new Promise(resolve => { release = resolve; });
      const job = { release };
      pending.set(id, job);
      waitRounds(id, settled);
      const timer = setTimeout(async () => {
        timers.delete(timer);
        pending.delete(id);
        try { await load(id); }
        finally { release(); }
      }, 250);
      timers.add(timer);
    },
    clear() {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      for (const job of pending.values()) job.release();
      pending.clear();
    },
  };
}
