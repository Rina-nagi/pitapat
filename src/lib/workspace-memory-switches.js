'use strict';

const { memorySwitches } = require('./workspace-validation');

// 工作区的两个开关（记忆库、召回）住在名册那一行的 memory 里。读只走 memorySwitches
// （没写算开），写走 commitRoster，并让这个工作区正在跑的每扇窗当场换配置——不重启窗口。
// 外部记忆库那一栏（memory.external）不归这里判，但写开关时原样留着；点过接入以后
// 两个开关都开着也不能把那一栏删掉。
function createWorkspaceMemorySwitches({ rosterStore, manager }) {
  const find = (id) => rosterStore.workspaces.find((row) => row.id === id) || null;

  function read(id) {
    const space = find(id);
    return space ? memorySwitches(space.memory) : null;
  }

  function write(id, patch = {}) {
    if (!find(id)) return { ok: false, status: 404, error: '没有这个工作区。' };
    const picked = {};
    for (const key of ['library', 'recall']) if (patch[key] !== undefined) picked[key] = patch[key];
    const { library, recall } = { ...read(id), ...picked };
    const spaces = rosterStore.workspaces.map((row) => {
      if (row.id !== id) return row;
      const box = row.memory && typeof row.memory === 'object' && !Array.isArray(row.memory) ? row.memory : null;
      const kept = box && Object.hasOwn(box, 'external') ? box.external : undefined;
      const external = patch.external
        ? { ...(kept && typeof kept === 'object' && !Array.isArray(kept) ? kept : {}), ...patch.external }
        : kept;
      const next = { ...row };
      // 两个都开着、又没有外部记忆库那一栏，就不留这一栏：名册里没有它就是开。
      if (library && recall && external === undefined) delete next.memory;
      else next.memory = { ...(external === undefined ? {} : { external }), library, recall };
      return next;
    });
    try {
      rosterStore.commitRoster(rosterStore.roster, spaces, (agents) => {
        for (const agent of agents.filter((item) => item.workspace === id)) {
          if (!manager.updateConfig(agent.id, agent, false)) throw new Error('window disappeared');
        }
      });
    } catch {
      return { ok: false, status: 500, error: '开关没能保存，请重试。' };
    }
    return { ok: true, status: 200, workspace: id, library, recall };
  }

  return { read, write };
}

module.exports = { createWorkspaceMemorySwitches };