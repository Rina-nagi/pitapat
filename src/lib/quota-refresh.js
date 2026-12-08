const { getKimiQuota } = require('./kimi-quota');
const { getCodexQuota } = require('./codex-quota');
const { mergeWindowEnvironment } = require('./window-env');
function canRefreshOnDemand(provider, deps) {
  return provider === 'codex' || provider === 'kimi' || Boolean(deps.acpQuotas?.[provider]);
}

function readFor(cfg, provider, deps) {
  if (provider === 'kimi') return () => getKimiQuota(cfg.pi, deps.kimiQuota);
  if (provider === 'codex') return () => getCodexQuota(cfg.pi, 'subscription', deps.codexQuota);
  const source = deps.acpQuotas?.[provider];
  return source ? () => source.get({ command: cfg.acp.command || null,
    env: mergeWindowEnvironment(process.env, cfg.env, cfg.acp.env) }) : null;
}

function providerOf(cfg, instances, deps, quotaProfileFor) {
  const billing = instances.get(cfg.id)?.runner.billing;
  return deps.quotaStore?.forWindow(quotaProfileFor(cfg, billing)).provider;
}

async function refreshOne(agent, read, { quotaStore, onQuota, onError }) {
  try {
    const signal = await read();
    if (!signal) return;
    const quota = quotaStore.record(signal);
    if (quota && onQuota) onQuota({ agent, ...quota, now: new Date(quotaStore.now()).toISOString() });
  } catch (error) {
    onError({ kind: 'log', agent, message: error.message });
  }
}

function refreshQuotas(configs, instances, deps, { quotaProfileFor, onQuota, onError }) {
  const tasks = [];
  const started = new Set();
  for (const cfg of configs) {
    if (cfg.transport !== 'local') continue;
    const provider = providerOf(cfg, instances, deps, quotaProfileFor);
    if (!canRefreshOnDemand(provider, deps)) continue;
    if (provider !== 'kimi' && started.has(provider)) continue;
    started.add(provider);
    tasks.push(refreshOne(cfg.id, readFor(cfg, provider, deps), {
      quotaStore: deps.quotaStore, onQuota, onError,
    }));
  }
  return Promise.all(tasks);
}

function refreshProvider(provider, deps, { onError }) {
  const source = deps.acpQuotas?.[provider];
  if (!source) return Promise.resolve();
  return refreshOne(provider, () => source.get(), { quotaStore: deps.quotaStore, onQuota: null, onError });
}

module.exports = { refreshQuotas, refreshProvider };
