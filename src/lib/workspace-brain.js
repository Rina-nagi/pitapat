'use strict';

const { windowBrainNames } = require('./runner-capabilities');
const { windowRequestFor } = require('./runners/window-config');
const { classifyAcpBilling, classifyPiBilling, piAuthType } = require('./usage-billing');
const { providerRunner } = require('../../kit/launch-options.mjs');
const { acpProviderName } = require('./acp-login-table');

const BRAIN_KEYS = new Set(['runner', 'provider', 'model', 'account', 'effort', 'permissions']);

function nonEmpty(value) {
  return typeof value === 'string' && Boolean(value.trim());
}

function loggedInOf(provider) {
  const accounts = providerRunner(provider.id) === 'claude' && Array.isArray(provider.accounts) ? provider.accounts : [];
  return Boolean(provider.loggedIn || accounts.some((account) => account.loggedIn));
}

function createWorkspaceBrain({ rosterStore, validateConfig, claudeAccountsDir, login, logbook }) {
  function workspace(id) {
    return rosterStore.workspaces.find((item) => item.id === id) || null;
  }

  function toWindowConfig(brain) {
    return {
      runner: brain.runner,
      ...(brain.effort !== undefined ? { effort: brain.effort } : {}),
      ...(brain.permissions !== undefined ? { permissions: brain.permissions } : {}),
      ...windowRequestFor(brain.runner, brain, { claudeAccountsDir, login }),
    };
  }

  function validate(brain) {
    if (!brain || typeof brain !== 'object' || Array.isArray(brain)) {
      return { ok: false, status: 400, error: 'brain must be an object' };
    }
    const extra = Object.keys(brain).find((key) => !BRAIN_KEYS.has(key));
    if (extra) return { ok: false, status: 400, error: `brain does not accept ${extra}` };
    if (!windowBrainNames().includes(brain.runner)) {
      return { ok: false, status: 400, error: `brain.runner must be one of ${windowBrainNames().join(' | ')}` };
    }
    if (!nonEmpty(brain.provider)) {
      return { ok: false, status: 400, error: 'brain.provider must be a non-empty string' };
    }
    const expected = providerRunner(brain.provider);
    if ((expected === 'acp' || brain.runner === 'acp') && brain.runner !== expected) {
      return { ok: false, status: 400, error: `${brain.provider} 的 runner 必须是 ${expected}；${acpProviderName(brain.provider)} 使用 acp` };
    }
    if (!(brain.runner === 'acp' && (brain.model === undefined || brain.model === '')) && !nonEmpty(brain.model)) {
      return { ok: false, status: 400, error: 'brain.model must be a non-empty string' };
    }
    if (brain.runner === 'claude' && brain.provider !== 'claude') {
      return { ok: false, status: 400, error: 'Claude brain.provider must be "claude"' };
    }
    if (brain.runner !== 'claude' && brain.account !== undefined) {
      return { ok: false, status: 400, error: 'brain.account is only for Claude' };
    }
    if (brain.account !== undefined && !nonEmpty(brain.account)) {
      return { ok: false, status: 400, error: 'brain.account must be a non-empty string' };
    }
    const normalized = Object.fromEntries(Object.entries(brain).map(([key, value]) => (
      [key, typeof value === 'string' ? value.trim() : value]
    )));
    const configError = validateConfig(brain.runner === 'acp'
      ? { runner: brain.runner, acp: { provider: normalized.provider, ...(normalized.model ? { model: normalized.model } : {}) }, ...(normalized.permissions ? { permissions: normalized.permissions } : {}), ...(normalized.effort !== undefined ? { effort: normalized.effort } : {}) }
      : toWindowConfig(normalized));
    if (configError) return { ok: false, status: 400, error: configError };
    return { ok: true, brain: normalized };
  }

  // The rows behind brain_list, models included — listProviders alone carries
  // none, so the same-shaped rows are the only place a same-model hint can come
  // from. An unreadable list stays out of the way, exactly like billing's
  // unknown, so a check built on it never refuses on its own.
  async function providers() {
    const listed = await list();
    return listed.ok ? listed.providers : null;
  }

  // Opening only uses loggedOutError as a yes/no and never shows its same-model
  // hint, so it skips the model lists (each a CLI round trip); a brain that
  // passes with no rows at all needs no read.
  async function openingLogins(brain) {
    if (!loggedOutError(brain, [])) return null;
    let listed;
    try { listed = await login.listProviders(); } catch { return null; }
    return (listed.providers || []).map((provider) => ({ id: provider.id, loggedIn: loggedInOf(provider) }));
  }

  // One judgement for Pi/ACP providers without a login on this machine:
  // brain_not_logged_in, naming an alternative with the same model for Pi.
  // Claude brains and their accounts keep the check they always had.
  function loggedOutError(brain, rows) {
    if (providerRunner(brain.provider) === 'claude' && brain.runner !== 'pi') return null;
    if (brain.runner === 'acp' && !rows.find(item => item.id === brain.provider)?.loggedIn) {
      return { ok: false, status: 400, code: 'brain_not_logged_in', error: `${acpProviderName(brain.provider)} 没登录；请在 App 登录里去终端登录 ${acpProviderName(brain.provider)}，再重读。` };
    }
    if (rows.find((item) => item.id === brain.provider)?.loggedIn) return null;
    const elsewhere = rows.filter((row) => row.loggedIn && row.id !== brain.provider
      && (row.models || []).some((model) => model.id === brain.model)).map((row) => row.id);
    return {
      ok: false, status: 400, code: 'brain_not_logged_in',
      error: elsewhere.length
        ? `${brain.provider} 没登录；${brain.model} 在 ${elsewhere.join('、')} 下有`
        : `${brain.provider} 没登录；能用的登录里没有 ${brain.model}`,
    };
  }

  function modelError(brain, rows) {
    if (providerRunner(brain.provider) !== 'acp' || !brain.model) return null;
    if (rows.find(item => item.id === brain.provider)?.models?.some(item => item.id === brain.model)) return null;
    return { ok: false, status: 400, error: `这台机器认不出模型 ${brain.provider}/${brain.model}` };
  }

  function noteLoginIgnored(id, brain) {
    try {
      logbook?.append({
        level: 'warn', kind: 'workspace-brain',
        text: `工作区 ${id} 的模型 provider ${brain.provider} 没登录，开窗时忽略`,
      });
    } catch { /* logging must not break opening */ }
  }

  function noteInvalid(id, error) {
    try {
      logbook?.append({ level: 'warn', kind: 'workspace-brain', text: `工作区 ${id} 的 brain 无效，开窗时忽略：${error}` });
    } catch { /* logging must not break opening */ }
  }

  function read(id, { logInvalid = true } = {}) {
    const space = workspace(id);
    if (!space || space.brain === undefined) return null;
    const checked = validate(space.brain);
    if (!checked.ok) {
      if (logInvalid) noteInvalid(id, checked.error);
      return null;
    }
    return checked.brain;
  }

  function write(id, brain) {
    const space = workspace(id);
    if (!space) return { ok: false, status: 404, error: 'unknown workspace' };
    if (space.mouse) return { ok: false, status: 409, error: '锁定工作区不能改模型', code: 'locked_workspace' };
    let nextBrain = null;
    if (brain !== null) {
      const checked = validate(brain);
      if (!checked.ok) return checked;
      nextBrain = checked.brain;
    }
    const workspaces = rosterStore.workspaces.map((item) => {
      if (item.id !== id) return item;
      const next = { ...item };
      if (nextBrain) next.brain = nextBrain;
      else delete next.brain;
      return next;
    });
    try { rosterStore.commitRoster(rosterStore.roster, workspaces, () => {}); }
    catch {
      return { ok: false, status: 500, error: '工作区模型暂时写不进去', code: 'workspace_brain_write_failed' };
    }
    return { ok: true, status: 200, workspace: id, brain: nextBrain };
  }

  async function billing(brain) {
    if (providerRunner(brain.provider) === 'claude' && brain.runner === 'claude') return 'subscription';
    if (providerRunner(brain.provider) === 'acp' && brain.runner === 'acp') return classifyAcpBilling(brain.provider);
    try {
      const listed = await login.listProviders();
      const provider = (listed.providers || []).find((item) => item.id === brain.provider);
      return classifyPiBilling(brain.provider, piAuthType(provider?.credential));
    } catch {
      return 'unknown';
    }
  }

  async function list() {
    let listed;
    try { listed = await login.listProviders(); }
    catch {
      return { ok: false, status: 502, error: '模型清单读不到，请稍后再试', code: 'brain_list_unavailable' };
    }
    const providers = await Promise.all((listed.providers || []).map(async (provider) => {
      const runner = providerRunner(provider.id), claude = runner === 'claude';
      const accounts = claude && Array.isArray(provider.accounts) ? provider.accounts : [];
      const loggedIn = loggedInOf(provider);
      let models = [];
      let modelsProblem = null;
      if (loggedIn && !claude) {
        try {
          models = (await login.listModels(provider.id)).map((model) => ({
            id: model.id, name: model.name, thinkingLevels: model.thinkingLevels,
          }));
        } catch { modelsProblem = '读不到'; }
      }
      const row = {
        id: provider.id,
        runner,
        name: provider.name,
        loggedIn,
        billing: claude ? 'subscription' : runner === 'acp' ? classifyAcpBilling(provider.id)
          : classifyPiBilling(provider.id, piAuthType(provider.credential)),
        catalogCheckedAt: provider.catalogCheckedAt ?? null,
        models,
      };
      if (modelsProblem) row.modelsProblem = modelsProblem;
      if (claude) {
        row.defaultLoggedIn = Boolean(provider.loggedIn);
        row.accounts = accounts.map((account) => ({
          id: account.id,
          loggedIn: Boolean(account.loggedIn),
          ...(typeof account.subscriptionType === 'string'
            ? { subscriptionType: account.subscriptionType } : {}),
        }));
      }
      return row;
    }));
    return { ok: true, status: 200, providers };
  }

  return { billing, list, loggedOutError, modelError, noteLoginIgnored, openingLogins, providers, read, toWindowConfig, validate, write };
}

module.exports = { createWorkspaceBrain };
