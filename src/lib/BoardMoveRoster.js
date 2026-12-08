'use strict';

class BoardMoveRoster {
  constructor({ store, rosterStore, manager }) { Object.assign(this, { store, rosterStore, manager }); }

  prepare(batch, names) {
    const insert = this.store.db.prepare('INSERT INTO board_roster_moves VALUES (?, ?, ?, ?)');
    for (const cfg of this.rosterStore.roster) {
      if (!cfg.side) continue;
      const before = { branch: cfg.side.branch, parentThread: cfg.side.parentThread };
      const after = Object.fromEntries(Object.entries(before).map(([key, value]) => [key, names[value] ?? value]));
      if (JSON.stringify(before) !== JSON.stringify(after)) insert.run(batch, cfg.id, JSON.stringify(before), JSON.stringify(after));
    }
  }

  sync(batch) {
    const plans = new Map(this.store.db.prepare('SELECT * FROM board_roster_moves WHERE batch = ?').all(batch).map(row => [row.window, row]));
    const changed = new Set();
    const roster = this.rosterStore.roster.map(cfg => {
      const plan = plans.get(cfg.id);
      if (!plan) return cfg;
      const before = JSON.parse(plan.before_json), after = JSON.parse(plan.after_json);
      const side = { ...cfg.side };
      for (const [key, target] of Object.entries(after)) {
        if (side[key] !== before[key] && side[key] !== target) throw Object.assign(new Error('roster_changed'), { code: 'roster_changed' });
        if (side[key] !== target) { side[key] = target; changed.add(cfg.id); }
      }
      return { ...cfg, side };
    });
    if (changed.size) this.rosterStore.commitRoster(roster, this.rosterStore.workspaces, agents => {
      for (const cfg of agents) if (changed.has(cfg.id) && !this.manager.rename(cfg.id, cfg)) throw new Error('roster_changed');
    });
    this.store.db.prepare('UPDATE board_local_moves SET complete = 2 WHERE batch = ?').run(batch);
  }

  recover() {
    for (const row of this.store.db.prepare('SELECT batch FROM board_local_moves WHERE complete = 1').all()) this.sync(row.batch);
  }
}

module.exports = BoardMoveRoster;
