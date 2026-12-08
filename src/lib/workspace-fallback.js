'use strict';

function createWorkspaceFallback({ rosterStore, workspaceBrain, say }) {
  function validate(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)
        || Object.keys(value).some(key => !['brain', 'at'].includes(key))) {
      return { ok: false, status: 400, error: 'fallback must contain brain and at' };
    }
    const at = value.at === undefined ? 95 : value.at;
    if (!Number.isInteger(at) || at < 1 || at > 100) {
      return { ok: false, status: 400, error: 'at must be an integer from 1 to 100' };
    }
    const checked = workspaceBrain.validate(value.brain);
    return checked.ok ? { ok: true, fallback: { brain: checked.brain, at } } : checked;
  }

  function read(id) {
    const value = rosterStore.workspaces.find(row => row.id === id)?.fallback;
    if (value === undefined) return null;
    const checked = validate(value);
    if (!checked.ok) {
      say('warn', `工作区 ${id} 的备用模型无效，已忽略`);
      return null;
    }
    return checked.fallback;
  }

  function write(id, value) {
    const space = rosterStore.workspaces.find(row => row.id === id);
    if (!space) return { ok: false, status: 404, error: 'unknown workspace' };
    if (space.mouse) return { ok: false, status: 409, code: 'locked_workspace', error: '锁定工作区不能改备用模型' };
    let fallback = null;
    if (value !== null) {
      const checked = validate(value);
      if (!checked.ok) return checked;
      fallback = checked.fallback;
    }
    const spaces = rosterStore.workspaces.map(row => {
      if (row.id !== id) return row;
      const next = { ...row };
      if (fallback) next.fallback = fallback;
      else delete next.fallback;
      return next;
    });
    try { rosterStore.commitRoster(rosterStore.roster, spaces, () => {}); }
    catch (error) {
      say('warn', `备用模型写入失败（${error.code || error.message}）`);
      return { ok: false, status: 500, error: '备用模型暂时写不进去' };
    }
    return { ok: true, status: 200, workspace: id, fallback };
  }

  return { read, write };
}

module.exports = { createWorkspaceFallback };
