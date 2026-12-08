'use strict';

// 交付流程的替身：这些现场没有工作区、也没有主 agent，真档案在这里解析不出三格。
// 这一份只让「派单那条路」走得下去；写进列的值照合同第 4 条的取值写
// （who ∈ main / user / merger / none / 工作区 id；source ∈ default / project / this_order），
// ⛔ 自造角色或 source。真抄那条路由的回归在 test/delivery-flow-routes.test.js 里跑真对象。

const STUB_CELLS = { review: 'auditor', merge: 'auditor', after_merge: 'none' };
const STUB_EFFECTIVE = { ...STUB_CELLS, source: 'default' };

function stubFlow(cells = STUB_CELLS) {
  const cell = (who) => ({ who, workspace: ['user', 'none'].includes(who) ? null
    : who === 'main' ? 'main-seat' : who === 'merger' ? cells.merge : who });
  return {
    review: cell(cells.review),
    merge: cell(cells.merge),
    after_merge: cell(cells.after_merge),
    source: 'default',
    at: new Date().toISOString(),
  };
}

function createDeliveryFlowStub({ cells = STUB_CELLS, onStamp = () => {} } = {}) {
  const flowOf = () => stubFlow(cells);
  return {
    view: () => ({ default: null, projects: {}, effective: { ...cells, source: 'default' }, ready: { ok: true, flow: flowOf() } }),
    copyFor: () => ({ ok: true, flow: flowOf() }),
    stamp: (order) => { const flow = flowOf(); onStamp(order, flow); return { ok: true, flow }; },
    save: () => ({ ok: true, saved: 'default', flow: cells }),
    setOrderFlow: () => ({ ok: true, flow: flowOf() }),
    workspaceList: () => [],
  };
}

function serveDeliveryFlow(app) {
  app.get('/api/delivery-flow', (_req, res) => res.json({
    default: null, projects: {}, effective: STUB_EFFECTIVE, ready: { ok: true },
  }));
}

module.exports = { STUB_CELLS, STUB_EFFECTIVE, stubFlow, createDeliveryFlowStub, serveDeliveryFlow };