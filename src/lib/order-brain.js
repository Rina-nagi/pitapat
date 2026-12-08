'use strict';

const { createWorkspaceBrain } = require('./workspace-brain');
const { capabilitiesFor, isRunner } = require('./runner-capabilities');
const { brainOfRow } = require('./runners/window-config');
const { buildIdentity } = require('./identity');

// The account only separates two brains when the brain can pick one: claude with the
// default account and claude with account X are two different brains.
function comparesAccount(brain) {
  return !isRunner(brain.runner) || capabilitiesFor(brain.runner).accountSelection;
}

function sameBrain(left, right) {
  if (!left || !right) return left === right;
  return left.runner === right.runner && left.provider === right.provider
    && left.model === right.model
    && (!comparesAccount(left) || (left.account || null) === (right.account || null));
}

// A remote or terminal row's brain is not on this machine: naming it would ask the local
// table for a runner that is not installed here, and its claudeHome / pi session are local
// config that does not describe that window. Rows without a transport have always been
// local, so only an explicit non-local transport takes this branch.
function windowBrain(cfg) {
  if (cfg && cfg.transport && cfg.transport !== 'local') {
    return { runner: cfg.runner, provider: null, model: null };
  }
  return brainOfRow(cfg);
}

function mainAgentGate(req, res, { mainAgent, manager }) {
  if (req.mousecrewAuth?.kind === 'server') return true;
  const main = mainAgent.resolve();
  if (main.problem) {
    res.status(409).json({ error: 'main agent unavailable', workspace: main.workspace, problem: main.problem });
    return false;
  }
  const caller = manager.get(req.mousecrewOriginatingAgent);
  if (!caller || caller.workspace !== main.workspace) {
    res.status(403).json({ error: '只有主 agent 工作区能给单挑模型或使用这个主 agent 工具' });
    return false;
  }
  return true;
}

async function checkedBrain(req, res, workspaceBrain) {
  const body = req.body || {};
  if (!Object.hasOwn(body, 'brain')) return { ok: true, brain: null };
  const checked = workspaceBrain.validate(body.brain);
  if (!checked.ok) {
    res.status(checked.status).json(checked);
    return null;
  }
  const rows = await workspaceBrain.providers();
  const loggedOut = rows && workspaceBrain.loggedOutError(checked.brain, rows);
  if (loggedOut) {
    res.status(400).json(loggedOut);
    return null;
  }
  const modelError = rows && workspaceBrain.modelError(checked.brain, rows);
  if (modelError) { res.status(400).json(modelError); return null; }
  if (req.mousecrewAuth?.kind === 'scoped' && checked.brain.permissions === 'never') {
    res.status(400).json({
      error: '不用问就跑命令要用户自己在 App 里设', code: 'permissions_never_app_only',
    });
    return null;
  }
  if (req.mousecrewAuth?.kind === 'scoped') {
    const billing = await workspaceBrain.billing(checked.brain);
    if (billing !== 'subscription' && body.allow_metered !== true) {
      res.status(400).json({
        error: `这个模型是${billing === 'metered' ? '按量计费' : '计费方式未知'}；用户明确说要用后再带 allow_metered`,
        code: 'metered_confirmation_required', billing,
      });
      return null;
    }
  }
  return checked;
}

function selectionOf(order) {
  if (!order?.brain) return { brain: null, allow_metered: false };
  const value = typeof order.brain === 'string' ? JSON.parse(order.brain) : order.brain;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('单上的模型不是对象');
  return Object.hasOwn(value, 'brain')
    ? { brain: value.brain, allow_metered: value.allow_metered === true }
    : { brain: value, allow_metered: order.allow_metered === true };
}

function isOrderAssignee(order, workspaceId, rosterStore) {
  return buildIdentity(rosterStore.roster, rosterStore.workspaces).workTargetOf(order.assignee)?.workspaceId === workspaceId;
}

function createOrderBrain({ mainAgent, manager, identity, rosterStore, queue, ...brainOptions }) {
  const workspaceBrain = createWorkspaceBrain({ rosterStore, ...brainOptions });

  function isAssignee(order, workspaceId) {
    return isOrderAssignee(order, workspaceId, rosterStore);
  }

  function conflict(workspaceId, thread, brain, orderRefs = []) {
    if (!brain || !thread) return null;
    const side = rosterStore.roster.find(row => row.workspace === workspaceId
      && row.side?.parentThread === thread);
    const waiting = queue()?.has(workspaceId, thread);
    const waitingRefs = waiting ? [...(waiting.orderRefs || []),
      ...(waiting.messages || []).map(item => item.record?.message?.orderRef?.id).filter(Boolean)] : [];
    if (!side && waitingRefs.length && waitingRefs.every(id => orderRefs.includes(id))) return null;
    const current = side ? windowBrain(side) : waiting?.brain || null;
    if ((!side && !waiting) || sameBrain(current, brain)) return null;
    const label = value => value ? `${value.runner}/${value.provider}/${value.model}${value.account ? `/${value.account}` : ''}` : '未指定模型';
    return {
      ok: false, status: 409, code: 'order_brain_conflict',
      window: side?.id || null, thread, current, requested: brain,
      error: `这条线已有${side ? `副窗 ${side.id}` : '排队请求'}，用 ${label(current)}；单要 ${label(brain)}。要沿用它，就把回包里的 current 那个模型填进 brain 再派；这一版同一条线换不了模型。若 current 是 null，先等现有排队请求开出副窗，再读该窗的模型`,
    };
  }

  async function prepare(req, res, order) {
    let selected = selectionOf(order);
    if (Object.hasOwn(req.body || {}, 'brain')) {
      if (!mainAgentGate(req, res, { mainAgent, manager })) return null;
      const checked = await checkedBrain(req, res, workspaceBrain);
      if (!checked) return null;
      selected = { brain: checked.brain, allow_metered: req.body.allow_metered === true };
    }
    const workspaceId = identity.workTargetOf(order.assignee)?.workspaceId;
    const blocked = order.id ? conflict(workspaceId, order.thread, selected.brain) : null;
    if (blocked) {
      res.status(blocked.status).json(blocked);
      return null;
    }
    return selected;
  }

  async function available(selected) {
    const checked = workspaceBrain.validate(selected.brain);
    if (!checked.ok) return checked;
    const listed = await workspaceBrain.list();
    if (!listed.ok) return listed;
    const provider = listed.providers.find(item => item.id === checked.brain.provider);
    const account = checked.brain.account;
    if (checked.brain.runner === 'claude'
        && (!provider?.loggedIn || (account && !provider.accounts?.some(item => item.id === account && item.loggedIn)))) {
      return { ok: false, status: 400, error: `这台机器没有 ${checked.brain.provider}${account ? `/${account}` : ''} 的登录` };
    }
    const loggedOut = workspaceBrain.loggedOutError(checked.brain, listed.providers);
    if (loggedOut) return loggedOut;
    const modelError = workspaceBrain.modelError(checked.brain, listed.providers);
    if (modelError) return modelError;
    if (checked.brain.runner === 'pi' && !provider.models.some(item => item.id === checked.brain.model)) {
      return { ok: false, status: 400, error: `这台机器认不出模型 ${checked.brain.provider}/${checked.brain.model}` };
    }
    if (provider.billing !== 'subscription' && !selected.allow_metered) {
      return { ok: false, status: 400, error: `这台机器上 ${provider.id} 是${provider.billing === 'metered' ? '按量计费' : '计费方式未知'}，单上没有用户的计费确认` };
    }
    return checked;
  }

  async function checkOpening(entry, orderRefs, threads) {
    if (!orderRefs.length) return { ok: true, brain: entry.brain || null };
    let selected = { brain: null, allow_metered: false };
    const orders = [];
    for (const id of orderRefs) orders.push(await threads.orderRow(id));
    try {
      for (const order of orders) {
        if (!isAssignee(order, entry.workspace)) continue;
        const next = selectionOf(order);
        if (next.brain && selected.brain && !sameBrain(next.brain, selected.brain)) {
          return { ok: false, status: 409, code: 'order_brain_conflict', thread: entry.thread,
            current: selected.brain, requested: next.brain, error: '这条线的几张单指定了不同的模型，请主 agent 决定怎么处理' };
        }
        if (next.brain) selected = {
          brain: next.brain,
          allow_metered: next.allow_metered && (!selected.brain || selected.allow_metered),
        };
      }
      const blocked = conflict(entry.workspace, entry.thread, selected.brain, orderRefs);
      if (blocked) return blocked;
      const awake = rosterStore.roster.some(row => row.workspace === entry.workspace
        && row.side?.parentThread === entry.thread && row.side.collected !== true);
      if (selected.brain && !awake) {
        const checked = await available(selected);
        if (!checked.ok) return { ...checked, code: 'order_brain_unavailable' };
        selected.brain = checked.brain;
      }
      return { ok: true, brain: selected.brain || entry.brain || null };
    } catch (error) {
      return { ok: false, status: 400, code: 'order_brain_unavailable', error: `单上的模型无法使用：${error.message}` };
    }
  }

  return { workspaceBrain, prepare, checkOpening, conflict, isAssignee };
}

module.exports = { createOrderBrain, checkedBrain, mainAgentGate, selectionOf, sameBrain, windowBrain, isOrderAssignee };
