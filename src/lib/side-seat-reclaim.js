'use strict';

function createSideSeatReclaim({ manager, sides, queue, lineLanded, say }) {
  const idleSince = new Map();
  const collecting = new Map();
  const picked = new Map();
  const missed = new Set();
  const runs = new Map();
  let clock = 0;

  function awakeSide(id) {
    return sides.list().find((side) => side.id === id && side.side.collected !== true) || null;
  }

  function candidate(side, workspace) {
    return side.workspace === workspace && side.side.collected !== true
      && !collecting.has(side.id) && !picked.has(side.id) && !missed.has(side.id)
      && sides.isIdleNow(side.id) && !manager.runtime(side.id)?.humanReviewHeld?.();
  }

  function openingWithoutSeat(workspace, seats) {
    if (!seats) return 0;
    const rows = sides.list().filter((side) => side.workspace === workspace);
    let resumesUnderway = seats.awake - rows.filter((side) => side.side.collected !== true).length;
    return queue.openingIn(workspace).filter((thread) => {
      const row = rows.find((side) => side.side.parentThread === thread);
      if (!row) return true;
      if (row.side.collected !== true) return false;
      resumesUnderway -= 1;
      return resumesUnderway < 0;
    }).length;
  }

  function stillWanted(workspace) {
    const seats = sides.workspaceState(workspace);
    const free = seats ? Math.max(0, seats.limit - seats.awake) : 0;
    const freeing = new Set([...collecting, ...picked]
      .filter(([id, item]) => item === workspace && awakeSide(id)).map(([id]) => id));
    return queue.waitingIn(workspace) + openingWithoutSeat(workspace, seats) - free - freeing.size;
  }

  async function landed(side) {
    try {
      return await lineLanded(side.side.parentThread);
    } catch (error) {
      say(`腾座位：读线「${side.side.parentThread}」失败（${error.message}），不收 ${side.id}`);
      return false;
    }
  }

  function again(workspace) {
    if (queue.waitingIn(workspace) > 0) void reclaim(workspace);
  }

  function free(side) {
    picked.set(side.id, side.workspace);
    sides.collect(side.id)
      .catch((error) => say(`腾座位：收 ${side.id} 失败（${error.message}）`))
      .finally(() => {
        picked.delete(side.id);
        if (awakeSide(side.id)) missed.add(side.id);
        again(side.workspace);
      });
  }

  async function pass(workspace) {
    const idle = sides.list().filter((side) => candidate(side, workspace))
      .sort((a, b) => (idleSince.get(a.id) || 0) - (idleSince.get(b.id) || 0));
    for (const side of idle) {
      if (stillWanted(workspace) <= 0) return;
      if (!(await landed(side)) || !candidate(side, workspace)) continue;
      if (stillWanted(workspace) > 0) free(side);
    }
  }

  function reclaim(workspace) {
    const run = (runs.get(workspace) || Promise.resolve())
      .then(() => pass(workspace))
      .catch((error) => say(`腾座位：${workspace} 失败（${error.message}）`))
      .finally(() => { if (runs.get(workspace) === run) runs.delete(workspace); });
    runs.set(workspace, run);
    return run;
  }

  manager.on('side:collect', ({ agent, phase }) => {
    if (phase !== 'end') {
      const side = awakeSide(agent);
      if (side) collecting.set(agent, side.workspace);
      return;
    }
    const workspace = collecting.get(agent);
    collecting.delete(agent);
    if (workspace) again(workspace);
  });
  manager.on('state', ({ agent, state }) => {
    missed.delete(agent);
    const side = awakeSide(agent);
    if (!side || state !== 'idle' || !sides.isIdleNow(agent)) {
      idleSince.delete(agent);
      return;
    }
    if (!idleSince.has(agent)) idleSince.set(agent, clock += 1);
    again(side.workspace);
  });
  queue.onWaiting((workspace) => { void reclaim(workspace); });
  return { reclaim };
}

module.exports = { createSideSeatReclaim };
