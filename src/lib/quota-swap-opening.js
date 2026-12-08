'use strict';

const { normalizeAgent } = require('../config');
const runners = require('./runners');
const { runnerNames } = require('./runner-capabilities');
const { windowConfigKeys, windowRowFor } = require('./runners/window-config');
const { windowBrain, sameBrain } = require('./order-brain');

function createQuotaSwapOpening({ store, manager, quotaStore, workspaceBrain, validateConfig, say, now = Date.now }) {
  function select(space, selected) {
    let source = selected.brainSelected ? {
      ...selected.body, contextLimit: selected.template?.contextLimit,
    } : selected.template;
    if (!source || (source.transport && source.transport !== 'local')) return selected;
    const records = store.read().swaps.filter(row => row.workspace === space.id && Date.parse(row.resetsAt) > now());
    if (!selected.brainSelected && source.id) {
      const parent = records.find(row => row.windows[source.id]?.state === 'away'
        && sameBrain(windowBrain(manager.get(source.id)), row.windows[source.id].to));
      if (parent) source = parent.windows[source.id].restoreBody;
    }
    source = normalizeAgent({ ...source,
      ...(source.claudeHomeExplicit === false ? { claudeHome: undefined } : {}),
      id: 'quota-opening', workspace: space.id, workDir: space.workDir }, [space]);
    const quota = quotaStore.forWindow(runners.quotaProfileFor(source));
    const record = quota.billing === 'subscription' && records.find(row => quotaStore.sameQuota(row, quota));
    if (!record) return selected;
    const restoreBody = store.capture(source);
    if (validateConfig(restoreBody)) return selected;
    const body = { ...workspaceBrain.toWindowConfig(record.fallback.brain),
      permissions: source.permissions, effort: source.effort || '', contextLimit: source.contextLimit };
    let template = selected.template;
    if (template && !selected.brainSelected) {
      template = { ...template };
      for (const key of ['runner', 'model', 'effort', 'permissions',
        ...runnerNames().flatMap(name => windowConfigKeys(name))]) delete template[key];
      Object.assign(template, body, windowRowFor(body.runner, { body, workDir: space.workDir, inherited: false }));
    }
    return { ...selected, body, template, quotaOrigin: {
      workspace: record.workspace, provider: record.provider, ...(record.account ? { account: record.account } : {}),
      from: windowBrain(source), restoreBody,
    } };
  }

  function record(id, selected) {
    if (!selected.quotaOrigin) return;
    const cfg = manager.get(id);
    const origin = selected.quotaOrigin;
    try {
      store.update(data => {
        const swap = data.swaps.find(row => row.workspace === origin.workspace && quotaStore.sameQuota(row, origin));
        if (!swap) return;
        swap.windows[id] = { state: 'away', from: origin.from, to: windowBrain(cfg),
          restoreBody: origin.restoreBody, reason: null, failureNotified: false };
      });
    } catch (error) {
      say('warn', `新窗口 ${id} 已开，但额度换模型记录没写成，到点不会自动换回（${error.code || error.message}）`);
    }
  }

  async function openSide(selected, id, open) {
    const result = open();
    if (manager.get(id)) record(id, selected);
    return await result;
  }

  function openMain(selected, open) {
    const result = open();
    if (result.ok) record(result.id, selected);
    return result;
  }

  return { select, openSide, openMain };
}

module.exports = { createQuotaSwapOpening };
