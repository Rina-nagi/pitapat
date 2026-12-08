'use strict';

const crypto = require('crypto');
const { validateAgents } = require('../config');
const { buildWindowEntry } = require('./window-entry');
const { sideEntry } = require('./window-side-entry');
const { mainHomeIdentityFor } = require('./side-window');
const { threadDiscussing, threadFinished, threadArchived,
  threadPrivate, mouseContext, missingAsNull } = require('./side-threads');
const { isSideRow } = require('./side-capacity');
const { uncollectedWindows } = require('./uncollected-windows');
const { selectMouseWindow } = require('./mouse-window-target');
const { createBoardThreadActions } = require('./board-thread-actions');
const { createOpeningConfig } = require('./window-opening-brain');
const { sameBrain } = require('./order-brain');
const { isCompanionWorkspace } = require('./workspace-validation');
const { createExistingSideOpening } = require('./existing-side-opening');

const RECENT_MAIN_THREADS = 50;

function threadNameOf(row) {
  return row && (row.name || row.thread);
}
function threadKindOf(row) {
  return row && row.kind;
}

function createWindowOpening({ manager, rosterStore, sides, homeBridge, validateConfig, workspaceBrain = null, orderBrain = null, quotaOpening, brainSwitch }) {
  let queue = null;
  const openExisting = createExistingSideOpening({ manager, sides, workspaceBrain, brainSwitch });
  const { configSource, loginRows, openingConfig, requireLocal } = createOpeningConfig({
    workspaceBrain, quotaOpening, latestWindow: (id) => latestWindow(id),
  });

  function workspace(id) {
    return rosterStore.workspaces.find((item) => item.id === id) || null;
  }

  function workspaceWindows(id) {
    return rosterStore.roster.filter((agent) => agent.workspace === id);
  }

  function mainWindows(id) {
    return workspaceWindows(id).filter((agent) => !isSideRow(agent));
  }

  function latestWindow(id) {
    return selectMouseWindow(manager.list().filter((agent) => agent.workspace === id), manager);
  }

  function mainWindow(id, preferredId = null) {
    const mains = mainWindows(id);
    if (preferredId) {
      const preferred = mains.find((agent) => agent.id === preferredId);
      if (preferred) return preferred;
    }
    if (mains.length === 1) return mains[0];
    const live = manager.activeCompanionWindow?.(mains);
    if (live) return live;
    const identified = mains.filter((agent) => agent.homeIdentity);
    if (identified.length === 1) return identified[0];
    const recent = latestWindow(id);
    return recent && !isSideRow(recent) ? recent : mains.at(-1) || null;
  }

  const localMouseContext = (space) => mouseContext(space, homeBridge);

  // The only copy of "can a main / a side window open in this workspace now".
  // commitMain / open / openSide enforce it; options() reports it. Keeping it
  // in one place is the contract: a changed gate changes both answers.
  function canOpenMain(space) {
    if (space.mouse && workspaceWindows(space.id).length) {
      return { ok: false, status: 409, error: `这个工作区已经有${space.mouse.displayName}了`, code: 'locked_workspace_occupied' };
    }
    if (!isCompanionWorkspace(space) && mainWindows(space.id).length) {
      return {
        ok: false, status: 409, code: 'main_window_exists',
        error: '这个工作区已经有主窗了，要开就开个副窗、填一个主题',
      };
    }
    return { ok: true };
  }

  // Workspace conditions only: request-specific checks — the body
  // config itself and which window supplies the template — stay at build time.
  function canOpenSide(space, { parentId = null } = {}) {
    return canOpenSideBase(space)
      || requireLocal(mainWindow(space.id, parentId))
      || { ok: true };
  }

  // The two workspace gates that always precede a bad-config answer.
  function canOpenSideBase(space) {
    if (space.mouse) return { ok: false, status: 409, error: '锁定工作区不开副窗', code: 'locked_workspace' };
    if (homeBridge && !space.homeIdentity) {
      return {
        ok: false, status: 409, code: 'home_identity_pending',
        error: '这个工作区还没有家里身份',
      };
    }
    return null;
  }

  function sameThreadSide(workspaceId, thread) {
    return rosterStore.roster.find((agent) => isSideRow(agent)
      && agent.workspace === workspaceId && agent.side.parentThread === thread) || null;
  }

  function threadTaken(existing) {
    return {
      ok: false, status: 409, code: 'thread_taken', existingId: existing?.id || null,
      error: '这条主线已经有副窗了',
    };
  }

  async function ensureMainThread(mouse, name, project, { forOrder = false, read = null } = {}) {
    const current = await sides.threads.getThread(name, read).catch(missingAsNull);
    if (current) {
      if (current.error || current.ok === false) {
        return {
          ok: false, status: current.status || 409,
          error: current.error || 'main thread unavailable',
          code: current.code || 'thread_unavailable',
        };
      }
      if (threadArchived(current)) {
        return { ok: false, status: 409, error: '这条主线已经归档了', code: 'thread_archived' };
      }
      if (threadPrivate(current)) {
        return { ok: false, status: 409, error: '私有线没有支线，开不了副窗', code: 'private_no_side' };
      }
      if (['branch', '分支'].includes(threadKindOf(current))) {
        return { ok: false, status: 400, error: '分支线不能再开副窗', code: 'branch_thread' };
      }
      return { ok: true, thread: current };
    }
    if (forOrder) {
      // An order message lands on the thread the order names; routing never
      // invents one — a thread nobody has sends the message back to the main window.
      return { ok: false, status: 404, error: '这条线不在了', code: 'thread_not_found' };
    }
    try {
      const created = await sides.threads.openMain(mouse, name, project);
      return { ok: true, thread: created, fresh: true };
    } catch (error) {
      return { ok: false, status: error.status || 500, error: error.message, ...(error.code ? { code: error.code } : {}) };
    }
  }

  function commitMain(space, body) {
    const gate = canOpenMain(space);
    if (!gate.ok) return gate;
    if (!space.mouse && (typeof body?.displayName !== 'string' || !body.displayName.trim())) {
      return { ok: false, status: 400, error: 'displayName must be a non-empty string' };
    }
    const configError = space.mouse ? null : validateConfig(body);
    if (configError) return { ok: false, status: 400, error: configError, code: 'invalid_mouse_config' };
    const id = crypto.randomUUID();
    const next = buildWindowEntry({ workspace: space, body: body || {}, id });
    if (space.homeIdentity) next.homeIdentity = mainHomeIdentityFor(space.homeIdentity, id, mainWindows(space.id));
    const nextRoster = [...rosterStore.roster, next];
    const { errors } = validateAgents(nextRoster, rosterStore.workspaces);
    if (errors.length) return { ok: false, status: 400, error: 'agent roster is invalid', details: errors };
    try {
      rosterStore.commitRoster(nextRoster, rosterStore.workspaces, (agents) => {
        if (!manager.add(agents.find((agent) => agent.id === id))) {
          throw new Error('generated window id is already registered');
        }
      });
    } catch (error) {
      return { ok: false, status: 500, error: `agent roster update failed: ${error.message}` };
    }
    return { ok: true, status: 201, id };
  }

  async function admitSide(space, parent, thread, project, cancelled = () => false, preferredBranch = null, forOrder = false, attempt = null) {
    const mouse = localMouseContext(space);
    const ensured = await ensureMainThread(mouse, thread, project,
      { forOrder, read: attempt?.station('main_thread_read') || null });
    if (!ensured.ok) return ensured;
    if (cancelled()) return { ok: false, status: 408, code: 'cancelled' };
    let existing = sameThreadSide(space.id, thread);
    // A side already holding the thread keeps it — resume decides when a
    // branch finally grows — so admission never dies on thread_taken here.
    if (existing?.side.branch === thread) {
      return { ok: true, existing, branch: thread, thread: ensured.thread };
    }
    // Finished refuses a NEW side only: a side already holding a branch of
    // this thread still resumes — the contract's done row reads「照旧」.
    if (!existing && !forOrder && threadFinished(ensured.thread)) {
      return { ok: false, status: 409, error: '这条线已经完成了，开不了副窗', code: 'thread_finished' };
    }
    let branch;
    try {
      const branchRow = await sides.threads.branchFor(mouse, thread, attempt?.station('branch_lookup') || null);
      branch = threadNameOf(branchRow) || existing?.side.branch || preferredBranch || null;
    } catch (error) { return { ok: false, status: error.status || 500, error: error.message, ...(error.code ? { code: error.code } : {}) }; }
    if (cancelled()) return { ok: false, status: 408, code: 'cancelled' };
    // Still-discussing and brand-new threads have no branch to hold: the side
    // holds the thread itself.
    if (!branch && (ensured.fresh || threadDiscussing(ensured.thread))) branch = thread;
    if (!branch) {
      try {
        branch = await sides.threads.openBranch(mouse, thread, ensured.thread.project || project || '');
      } catch (error) { return { ok: false, status: error.status || 500, error: error.message, ...(error.code ? { code: error.code } : {}) }; }
    }
    if (cancelled()) return { ok: false, status: 408, code: 'cancelled' };
    // openBranch is another remote boundary: a collect or competing open
    // replaces the roster row, so reuse decides from the current row.
    existing = sameThreadSide(space.id, thread);
    if (existing && existing.side.branch !== branch) return threadTaken(existing);
    return { ok: true, existing, branch, thread: ensured.thread };
  }

  async function openSide(entry, orderRefs = [], cancelled = () => false, attempt = null) {
    if (orderBrain && orderRefs.length) {
      const checked = await orderBrain.checkOpening(entry, orderRefs, sides.threads);
      if (!checked.ok) return checked;
      entry = { ...entry, brain: checked.brain };
    }
    const space = workspace(entry.workspace);
    if (!space) return { ok: false, status: 404, error: 'unknown workspace' };
    if (cancelled()) return { ok: false, status: 408, code: 'cancelled' };
    const gate = canOpenSide(space, { parentId: entry.parentId });
    if (!gate.ok) return gate;
    const parent = mainWindow(space.id, entry.parentId);
    const rows = await loginRows(space.id, entry.body);
    const selected = openingConfig(space, parent, entry.body, entry.brain, true, false, rows);
    const localError = requireLocal(selected.template || selected.body);
    if (localError) return localError;
    const admitted = await admitSide(space, parent, entry.thread, entry.project || '', cancelled, entry.branch || null, orderRefs.length > 0, attempt);
    if (!admitted.ok) return admitted;
    return commitSide(entry, admitted, rows, orderRefs, cancelled, attempt);
  }

  // Thread reads can replace roster rows; never commit against admission's snapshot.
  function commitSide(entry, admitted, rows, orderRefs, cancelled, attempt) {
    const space = workspace(entry.workspace);
    if (!space) return { ok: false, status: 404, error: 'unknown workspace' };
    if (cancelled()) return { ok: false, status: 408, code: 'cancelled' };
    const existing = sameThreadSide(space.id, entry.thread);
    if (entry.acceptSide && !entry.acceptSide(existing?.id || null)) {
      return { ok: false, status: 404, code: 'side_missing', error: '要接回的副窗已经不在了' };
    }
    const gate = canOpenSide(space, { parentId: entry.parentId });
    if (!gate.ok) return gate;
    const parent = mainWindow(space.id, entry.parentId);
    const selected = openingConfig(space, parent, entry.body, entry.brain, true, true, rows);
    const localError = requireLocal(selected.template || selected.body);
    if (localError) return localError;
    if (entry.branch && entry.branch !== admitted.branch) {
      return threadTaken(admitted.existing || { id: entry.sideId || '' });
    }
    const blocked = orderRefs.length && orderBrain?.conflict(space.id, entry.thread, entry.brain, orderRefs);
    if (blocked) return blocked;
    const takesSeat = !existing || existing.side.collected === true;
    if (entry.noSeat && takesSeat) return { ok: false, status: 409, error: '这条消息不占位子，先排队', code: 'side_limit' };
    if (existing) return openExisting(entry, { ...admitted, existing }, orderRefs, cancelled, attempt);
    if (!selected.available) {
      return { ok: false, status: 409, code: 'window_config_missing', error: '这个工作区还没定用哪个模型，也没有可沿用配置的窗口；先用 brain_list，再用 workspace_brain_set' };
    }
    const next = sideEntry({
      space, parent, mouse: localMouseContext(space), template: selected.template, body: selected.body,
      parentThread: entry.thread, branch: admitted.branch, brainSelected: selected.brainSelected,
    });
    const open = () => sides.open({ entry: next, orderRefs, attempt });
    return quotaOpening ? quotaOpening.openSide(selected, next.id, open) : open();
  }

  async function open({ workspaceId, topic = '', project = '', body = null, brain = null,
    parentId = null, orderRefs = [], message = null, withMessage = false, cancelled = () => false,
    timing: attempt = null } = {}) {
    const space = workspace(workspaceId);
    if (!space) return { ok: false, status: 404, error: 'unknown workspace' };
    const thread = typeof topic === 'string' ? topic.trim() : '';
    if (!thread) return commitMain(space, body || {});
    const gate = canOpenSideBase(space);
    if (gate) return gate;
    if (body) {
      const configError = validateConfig(body);
      if (configError) return { ok: false, status: 400, error: configError, code: 'invalid_mouse_config' };
    }
    if (brain) {
      const checked = workspaceBrain?.validate(brain);
      if (!checked?.ok) return checked || { ok: false, status: 400, error: 'brain is unavailable' };
      brain = checked.brain;
    }
    const parent = mainWindow(space.id, parentId);
    const parentError = requireLocal(parent);
    if (parentError) return parentError;
    const localError = requireLocal(configSource(space, parent, body));
    if (localError) return localError;
    if (!queue) throw new Error('window opening queue is not connected');
    if (orderBrain && orderRefs.length) {
      const checked = await orderBrain.checkOpening({ workspace: workspaceId, thread, brain }, orderRefs, sides.threads);
      if (!checked.ok) return checked;
      brain = checked.brain;
    }
    const existing = sameThreadSide(space.id, thread);
    const result = await queue.place({
      workspace: space.id,
      parentId: parent?.id || null,
      thread,
      project: typeof project === 'string' ? project.trim() : '',
      sideId: existing?.id || null,
      orderRefs,
      body,
      brain,
    }, { message, cancelled, withMessage, timing: attempt });
    if (brain && result.queued && !sameBrain(result.entry?.brain || null, brain)) result.brainIgnored = true;
    return result;
  }

  async function openMain({ workspaceId, displayName = '', brain = null } = {}) {
    const space = workspace(workspaceId);
    if (!space) return { ok: false, status: 404, error: 'unknown workspace' };
    const gate = canOpenMain(space);
    if (!gate.ok) return gate;
    if (brain) {
      const checked = workspaceBrain?.validate(brain);
      if (!checked?.ok) return checked || { ok: false, status: 400, error: 'brain is unavailable' };
      brain = checked.brain;
    }
    const rows = await loginRows(space.id, null);
    // A roster commit during the read replaces the row and can lock the
    // workspace; re-read it here so the gate and the commit see the same one.
    const current = workspace(workspaceId);
    if (!current) return { ok: false, status: 404, error: 'unknown workspace' };
    const selected = openingConfig(current, null, null, brain, false, true, rows);
    if (!selected.brainSelected) {
      return { ok: false, status: 409, code: 'window_config_missing', error: '这个工作区还没定用哪个模型，也没有可沿用配置的窗口；先用 brain_list，再用 workspace_brain_set' };
    }
    const open = () => commitMain(current, {
      ...selected.body,
      displayName: typeof displayName === 'string' && displayName.trim()
        ? displayName.trim() : space.displayName,
    });
    return quotaOpening ? quotaOpening.openMain(selected, open) : open();
  }

  async function options() {
    const mainRows = await sides.threads.mainRows(RECENT_MAIN_THREADS);
    const mains = mainRows.map((row) => ({ name: threadNameOf(row), project: row.project || null }));
    return Promise.all(rosterStore.workspaces.map(async (space) => {
      const parent = mainWindow(space.id);
      const owner = homeBridge ? space.homeIdentity?.id : space.id;
      let recent = owner ? (await sides.threads.ownerRows(owner))
        .find((row) => ['branch', '分支'].includes(threadKindOf(row)) && row.project) : null;
      if (!recent) {
        const held = workspaceWindows(space.id).map((agent) => agent.side?.parentThread).filter(Boolean);
        recent = (await sides.threads.namedRows(held)).find((row) => row.project);
      }
      return {
        workspace: space.id,
        mainWindow: parent?.id || null,
        threads: mains,
        recentProject: recent?.project || null,
        canOpen: { main: canOpenMain(space), side: canOpenSide(space) },
        sideWindows: uncollectedWindows(workspaceWindows(space.id)).filter((agent) => isSideRow(agent)).map((agent) => ({
          thread: agent.side.parentThread, id: agent.id, collected: agent.side.collected === true,
        })),
      };
    }));
  }

  const boardActions = createBoardThreadActions({ manager, sides, open, workspace, mainWindow });
  return {
    open, openMain, openSide, options, ...boardActions,
    fallbackWindow(workspaceId, preferredId = null) {
      const main = mainWindow(workspaceId, preferredId);
      return main && (main.transport || 'local') === 'local' ? main.id : null;
    },
    setQueue(next) { queue = next; },
    get generic() { return !homeBridge; },
  };
}

module.exports = { createWindowOpening };
