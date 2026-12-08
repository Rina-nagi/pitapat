'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');

const FILE = 'delivery-flow.json';
const AFTER_MERGE = ['main', 'merger', 'none'];

function cellsShape(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && typeof value.review === 'string' && typeof value.merge === 'string'
    && typeof value.after_merge === 'string';
}

function flowShape(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  return ['review', 'merge', 'after_merge'].every((key) => {
    const cell = value[key];
    return Boolean(cell) && typeof cell === 'object' && typeof cell.who === 'string'
      && (cell.workspace === null || typeof cell.workspace === 'string');
  });
}

function createDeliveryFlow({ dataDir, mainAgent, store, workspaces = () => [], fileSystem = fs }) {
  const file = path.join(dataDir, FILE);

  function writeStore(configured) {
    atomicWrite(fileSystem, file, `${JSON.stringify(configured, null, 2)}\n`);
  }

  function readWithLoss() {
    const empty = { default: null, projects: {} };
    let raw;
    try { raw = fileSystem.readFileSync(file, 'utf8'); } catch { return { value: empty, lost: false }; }
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return { value: empty, lost: true }; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { value: empty, lost: true };
    const listed = parsed.projects && typeof parsed.projects === 'object' && !Array.isArray(parsed.projects)
      ? parsed.projects : {};
    const projects = {};
    let lost = Boolean(parsed.projects) && listed !== parsed.projects;
    for (const [id, cells] of Object.entries(listed)) {
      if (cellsShape(cells)) projects[id] = cells;
      else lost = true;
    }
    const kept = cellsShape(parsed.default);
    if (parsed.default && !kept) lost = true;
    return { value: { default: kept ? parsed.default : null, projects }, lost };
  }

  function read() {
    return readWithLoss().value;
  }

  function setAside(now) {
    const stamp = String(now).replace(/[:.]/g, '-');
    const backup = `${file}.bad-${stamp}`;
    atomicWrite(fileSystem, backup, fileSystem.readFileSync(file));
    return backup;
  }

  function workspaceList() {
    return (workspaces() || [])
      .filter((workspace) => workspace && workspace.id)
      .map((workspace) => ({ id: workspace.id, name: workspace.displayName || workspace.id }));
  }

  function workspaceIdOf(value) {
    const wanted = String(value || '').trim();
    if (!wanted) return null;
    const hit = (workspaces() || []).find((workspace) => workspace && (workspace.id === wanted
      || workspace.displayName === wanted));
    return hit ? hit.id : null;
  }

  function pick(value, roles) {
    const wanted = String(value || '').trim();
    if (roles.includes(wanted)) return wanted;
    return workspaceIdOf(wanted);
  }

  function effectiveOf(configured, projectId) {
    const own = projectId ? configured.projects[projectId] : null;
    if (own) return { cells: own, source: 'project' };
    if (configured.default) return { cells: configured.default, source: 'default' };
    return null;
  }

  function effective(projectId) {
    return effectiveOf(read(), projectId);
  }

  function view(projectId, now = new Date().toISOString()) {
    const configured = read();
    const chosen = effectiveOf(configured, projectId);
    const resolved = chosen ? resolveCells(chosen.cells, chosen.source, now) : unset();
    return {
      default: configured.default,
      projects: configured.projects,
      effective: chosen ? { ...chosen.cells, source: chosen.source } : null,
      ready: resolved.ok ? { ok: true, flow: resolved.flow } : { error: resolved.body },
    };
  }

  function mainAgentWorkspace() {
    const resolved = mainAgent && mainAgent.resolve({ allowEmpty: true });
    if (!resolved || resolved.problem || !resolved.workspace) return null;
    return resolved.workspace;
  }

  function cellOf(value, kind, { main, merge }) {
    if (kind === 'after_merge') {
      if (value === 'main') return { who: 'main', workspace: main };
      if (value === 'merger') return merge ? { who: 'merger', workspace: merge.workspace } : null;
      if (value === 'none') return { who: 'none', workspace: null };
      return null;
    }
    if (kind === 'review' && value === 'user') return { who: 'user', workspace: null };
    if (value === 'main') return { who: 'main', workspace: main };
    return workspaceIdOf(value) ? { who: value, workspace: value } : null;
  }

  function hints() {
    return {
      review: '谁验收：main（主 agent 自己验）、user（用户本人在 App 里点通过 / 退回），或者一个工作区名。',
      merge: '谁合并进主干：main（主 agent 自己合），或者一个工作区名。',
      after_merge: '合完谁收尾：main、merger（合并的那只）、none（不用）。',
    };
  }

  function resolveCells(cells, source, now) {
    const wantsMain = cells.review === 'main' || cells.merge === 'main' || cells.after_merge === 'main';
    const main = wantsMain ? mainAgentWorkspace() : null;
    if (wantsMain && !main) {
      return { ok: false, status: 409, body: { error: 'main_agent_unset' } };
    }
    const merge = cellOf(cells.merge, 'merge', { main, merge: null });
    const review = cellOf(cells.review, 'review', { main, merge: null });
    const afterMerge = cellOf(cells.after_merge, 'after_merge', { main, merge });
    const broken = [
      !review && `review「${cells.review}」`,
      !merge && `merge「${cells.merge}」`,
      !afterMerge && `after_merge「${cells.after_merge}」`,
    ].filter(Boolean);
    if (broken.length) {
      return {
        ok: false, status: 409,
        body: { error: 'delivery_flow_unset', broken, workspaces: workspaceList(), main_agent: main },
      };
    }
    return { ok: true, flow: { review, merge, after_merge: afterMerge, source, at: now } };
  }

  function unset() {
    return {
      ok: false, status: 409,
      body: { error: 'delivery_flow_unset', workspaces: workspaceList(), main_agent: mainAgentWorkspace() },
    };
  }

  function copyFor(projectId, now = new Date().toISOString()) {
    const chosen = effective(projectId);
    if (!chosen) return unset();
    return resolveCells(chosen.cells, chosen.source, now);
  }

  function stamp(order, now = new Date().toISOString()) {
    const copied = copyFor(order.project_id, now);
    if (!copied.ok) return copied;
    store.order.setDeliveryFlow.run(JSON.stringify(copied.flow), order.id);
    return copied;
  }

  function save({ review, merge, after_merge, project, clear, setBy } = {}, now = new Date().toISOString()) {
    const { value: configured, lost } = readWithLoss();
    const commit = () => {
      const backup = lost ? setAside(now) : null;
      writeStore(configured);
      return backup ? { backup, notice: `原来那份文件坏了，留在 ${backup}` } : {};
    };
    const projectId = project ? String(project).trim() : null;
    if (project && clear) {
      delete configured.projects[projectId];
      return { ok: true, saved: 'project_cleared', project: projectId, default: configured.default, ...commit() };
    }
    const cells = {
      review: pick(review, ['main', 'user']),
      merge: pick(merge, ['main']),
      after_merge: AFTER_MERGE.includes(String(after_merge || '').trim()) ? String(after_merge).trim() : null,
    };
    const broken = [
      !cells.review && `review「${review}」`,
      !cells.merge && `merge「${merge}」`,
      !cells.after_merge && `after_merge「${after_merge}」`,
    ].filter(Boolean);
    if (broken.length) {
      return {
        ok: false, status: 400,
        body: { error: `认不出：${broken.join('、')}`, can_fill: hints(), workspaces: workspaceList() },
      };
    }
    const stored = { ...cells, set_by: setBy || null, set_at: now };
    if (projectId) configured.projects[projectId] = stored;
    else configured.default = stored;
    return { ok: true, saved: projectId ? 'project' : 'default', flow: stored, ...commit() };
  }

  function setOrderFlow({ id, review, merge, after_merge, actor }, now = new Date().toISOString()) {
    const order = store.order.getById.get(id);
    if (!order) return { ok: false, status: 404, body: { error: 'order not found' } };
    if (order.status === 'pending_restart' || order.status === 'closed') {
      return {
        ok: false, status: 409,
        body: { error: `这张单是 ${order.status}，不再改交付流程` },
      };
    }
    const cells = {
      review: pick(review, ['main', 'user']),
      merge: pick(merge, ['main']),
      after_merge: AFTER_MERGE.includes(String(after_merge || '').trim()) ? String(after_merge).trim() : null,
    };
    const broken = [
      !cells.review && `review「${review}」`,
      !cells.merge && `merge「${merge}」`,
      !cells.after_merge && `after_merge「${after_merge}」`,
    ].filter(Boolean);
    if (broken.length) {
      return {
        ok: false, status: 400,
        body: { error: `认不出：${broken.join('、')}`, can_fill: hints(), workspaces: workspaceList() },
      };
    }
    const before = parseOrderFlow(order.delivery_flow);
    if (order.status === 'auditing' && (!before || before.review.who !== cells.review)) {
      return {
        ok: false, status: 409,
        body: { error: '正在审，先撤回再换审的人', code: 'review_frozen' },
      };
    }
    const resolved = resolveCells(cells, 'this_order', now);
    if (!resolved.ok) return resolved;
    if (before && before.review && before.review.who === resolved.flow.review.who) {
      resolved.flow.review = { ...resolved.flow.review, workspace: before.review.workspace };
    }
    store.order.setDeliveryFlow.run(JSON.stringify(resolved.flow), order.id);
    store.log.insert.run(order.id, actor || 'unknown', 'flow_changed', JSON.stringify({
      from: before, to: resolved.flow,
    }));
    return { ok: true, flow: resolved.flow };
  }

  return { FILE, read, effective, view, save, copyFor, stamp, setOrderFlow, workspaceList };
}

function parseOrderFlow(raw) {
  if (!raw) return null;
  let value = raw;
  if (typeof raw === 'string') {
    try { value = JSON.parse(raw); } catch { return null; }
  }
  return flowShape(value) ? value : null;
}

module.exports = { createDeliveryFlow, parseOrderFlow, FILE };