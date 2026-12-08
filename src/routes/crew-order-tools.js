'use strict';

const { HINTS } = require('../lib/thread-rules');
const { rolesOf } = require('../lib/order-roles');
const { mergeWrapupText } = require('../lib/dispatcher-notify');

const CREW_SERVER = 'mousecrew_crew';

function encoded(value) {
  return encodeURIComponent(value);
}

function localError(message) {
  return { ok: false, data: { error: message } };
}

function toolNameFor(runner, tool) {
  return runner === 'claude' ? `mcp__${CREW_SERVER}__${tool}` : `${CREW_SERVER}_${tool}`;
}

function workspaceLine(list) {
  const names = (list || []).map((workspace) => `${workspace.name}（${workspace.id}）`).join('、');
  return names || '（这个 App 还没建工作区，只能填 main / user 这类角色）';
}

function flowUnsetReply(data, runner, actor) {
  const readyError = (data && data.ready && data.ready.error) || {};
  const workspaces = (data && data.workspaces) || readyError.workspaces;
  const mainAgent = readyError.main_agent || null;
  const tool = toolNameFor(runner, 'delivery_flow_set');
  const last = mainAgent && actor === mainAgent
    ? `这是派单的必经一步：用 ${tool} 存成默认那套（只想让某个项目不一样，就再带 project 存一次），存好后把刚才那次调用原样再发一次（不用另带 flow），这张单就照刚存的那套派出去。⛔ 先问用户、⛔ 停下等用户选；定完回复用户时说一句你定了什么、为什么——用户之后能在全局设置「交付流程」里改。`
    : `这个 App 还没定交付流程，定它要用 ${tool}，只有主 agent 工作区的窗口和用户本人能定。请主 agent 先定交付流程，或者请用户在全局设置「交付流程」里定。`;
  const detail = [
    '这个 App 还没定交付流程，这张单没建、也没派。交付流程管单交上来以后的三格（干活的照旧由你派单时点名）：',
    '- 谁验收 review：main＝主 agent 自己验；user＝用户本人在 App 里点「通过 / 退回」；或者一个工作区名＝交给它审。',
    '- 谁合并进主干 merge：main＝主 agent 自己合；或者一个工作区名＝交给它合。',
    '- 合完谁收尾 after_merge：main＝主 agent；merger＝合并的那只；none＝不用。收尾＝在合好的主线上跑一遍全部测试、把用户那份更新到最新、告诉用户这次能用上什么。',
    '三个快捷：主 agent 全包（main / main / main）；独立审计（review 和 merge 都填同一个审的工作区）；用户把关（user / main / main）。',
    `现在能挑的工作区：${workspaceLine(workspaces)}。`,
    'order_create 的 flow 参数只用来在定好默认以后临时换一张，现在顶不了默认。',
    last,
  ].join('\n');
  return { ok: false, data: { error: 'delivery_flow_unset', detail } };
}

function flowBrokenReply(body) {
  const broken = (body && body.broken) || [];
  const detail = [
    `存档里这几格填的工作区已经不在了：${broken.join('、') || '（说不清是哪一格）'}。`,
    `重新定一次交付流程，再派这张单。现在能挑的工作区：${workspaceLine(body && body.workspaces)}。`,
  ].join('\n');
  return { ok: false, data: { error: 'delivery_flow_unset', detail } };
}

function mainAgentUnsetReply() {
  return {
    ok: false,
    data: {
      error: 'main_agent_unset',
      detail: '要填 main（你自己），但这个 App 还没设主 agent，或者主 agent 那个工作区已经不在了。先在 App 里把主 agent 设好，或者把三格都填成具体的工作区（review 也能填 user），再派这张单。',
    },
  };
}

function readDeliveryFlow(api, project) {
  const query = project ? `?project=${encoded(project)}` : '';
  return api('GET', `/api/delivery-flow${query}`);
}

async function deliveryFlowGate(api, project, runner, actor) {
  const read = await readDeliveryFlow(api, project);
  if (!read.ok) return read;
  if (!read.data || !read.data.effective) return flowUnsetReply(read.data, runner, actor);
  const error = read.data.ready && read.data.ready.error;
  if (!error) return { ok: true, effective: read.data.effective };
  if (error.error === 'main_agent_unset') return mainAgentUnsetReply();
  return flowBrokenReply(error);
}

async function createOrder({ api, threadActor, defaultAssignee, runner }, args) {
  const assignee = args.assignee || defaultAssignee;
  const startsHere = assignee === defaultAssignee && !args.thread;
  if (startsHere && args.brain) return localError('这种单不开副窗，带不了模型');
  if (!startsHere && !String(args.desc ?? '').trim()) {
    return localError('派出去的单要写描述（desc）：接手的窗口只看得到它。先照 skill mousecrew-workflow 的 合同.md 写好再建；自己建了马上自己做的单可以不写。');
  }
  const gate = await deliveryFlowGate(api, args.project, runner, threadActor);
  if (!gate.ok) return gate;
  const created = await api('POST', '/api/orders', {
    title: args.title, description: args.desc || null, assignee,
    repo: args.repo || null, project_id: args.project || null, actor: threadActor,
    ...(args.thread ? { thread: args.thread } : {}), ...(args.step !== undefined ? { step: args.step } : {}),
    ...(args.brain ? { brain: args.brain } : {}), ...(args.allow_metered ? { allow_metered: true } : {}),
  });
  if (!created.ok) return created;
  if (args.flow) {
    const set = await api('PUT', `/api/main-agent/orders/${encoded(created.data.id)}/flow`, args.flow);
    if (!set.ok) {
      return {
        ...set,
        data: {
          ...set.data, id: created.data.id,
          hint: '这张单已经建好、还是 draft，就等这三格：改好再 order_dispatch 派出去，⛔ 不要另建一张。',
        },
      };
    }
  }
  if (startsHere) {
    const started = await api('POST', `/api/orders/${encoded(created.data.id)}/transition`, {
      to_status: 'in_progress', actor: threadActor, comment: 'created and started',
    });
    return started.ok ? { ...started, data: { ...started.data, hint: HINTS.order_started } } : started;
  }
  const dispatched = await api('POST', `/api/orders/${encoded(created.data.id)}/dispatch`, { actor: threadActor });
  return dispatched.ok
    ? { ...dispatched, data: { ...dispatched.data, hint: HINTS.order_dispatched } }
    : { ...dispatched, data: { ...dispatched.data, id: created.data.id } };
}

async function dispatchOrder({ api, threadActor, runner }, args) {
  const current = await api('GET', `/api/orders/${encoded(args.id)}`);
  if (!current.ok) return current;
  if (current.data && current.data.status === 'draft') {
    const gate = await deliveryFlowGate(api, current.data.project_id, runner, threadActor);
    if (!gate.ok) return gate;
  }
  return api('POST', `/api/orders/${encoded(args.id)}/dispatch`, {
    actor: threadActor, ...(args.assignee ? { assignee: args.assignee } : {}),
    ...(args.brain ? { brain: args.brain } : {}), ...(args.allow_metered ? { allow_metered: true } : {}),
  });
}

async function setDeliveryFlow({ api, agent }, args) {
  const path = args.id ? `/api/main-agent/orders/${encodeURIComponent(args.id)}/flow` : '/api/main-agent/delivery-flow';
  const saved = await api('PUT', path, {
    review: args.review, merge: args.merge, after_merge: args.after_merge,
    ...(!args.id && args.project ? { project: args.project } : {}), ...(!args.id && args.clear ? { clear: true } : {}),
    set_by: agent,
  });
  if (!saved.ok) return saved;
  return {
    ...saved,
    data: {
      ...saved.data,
      hint: '存好了。把刚才被拦下的那次调用原样再发一次（不用另带 flow）；回复用户时说一句你定了什么、为什么、能在全局设置「交付流程」里改。',
    },
  };
}

async function auditPass({ api, threadActor, actorWorkspace }, { id, rev, note }) {
  const result = await api('POST', `/api/orders/${encoded(id)}/transition`, {
    to_status: 'accepted', actor: threadActor, comment: note || 'review passed', audit_revision: rev,
  });
  if (!result.ok) return result;
  const { merger } = rolesOf(result.data);
  const hint = merger === actorWorkspace || merger === threadActor
    ? `你也是合并的那只：把 rev ${rev} 合进主干，合好用 order_merged 带 rev。`
    : `系统叫了 ${merger} 去合。`;
  return { ...result, data: { ...result.data, hint } };
}

async function orderMerged({ api, threadActor, actorWorkspace }, { id, rev, no_restart, note }) {
  const result = await api('POST', `/api/orders/${encoded(id)}/transition`, {
    to_status: no_restart ? 'closed' : 'pending_restart', actor: threadActor,
    comment: note || 'merged', audit_revision: rev,
  });
  if (!result.ok) return result;
  const { finisher } = rolesOf(result.data);
  if (!finisher || (finisher !== actorWorkspace && finisher !== threadActor)) return result;
  return { ...result, data: { ...result.data, hint: mergeWrapupText(result.data) } };
}

async function handleOrderTool(context, name, args) {
  switch (name) {
    case 'order_create': return createOrder(context, args);
    case 'order_dispatch': return dispatchOrder(context, args);
    case 'delivery_flow_set': return setDeliveryFlow(context, args);
    case 'order_audit_pass': return auditPass(context, args);
    case 'order_merged': return orderMerged(context, args);
    case 'delivery_flow_show': return readDeliveryFlow(context.api, args.project);
    default: return null;
  }
}

module.exports = { handleOrderTool, deliveryFlowGate, toolNameFor };