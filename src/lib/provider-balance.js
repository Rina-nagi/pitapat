// provider-balance.js — the "how much is left at each API provider" reader.
// Balance lives at the provider, so this spawns one short-lived `pi --mode rpc`
// process with @narumitw/pi-usage plus kit/pi/balanceProbe.js, asks for usage-v1
// capabilities first, then refreshes a report only for providers that advertise
// the balance measurement. Subscription-billed providers
// (usage-billing.classifyPiBilling) are never sent to the probe at all —
// their allowance already has its own surface — and providers whose billing
// cannot be read stay unqueried too. pi-usage is resolved from the
// node_modules next to the pi being launched, never from the backend's own
// tree. Keys never leave the pi process — pi-usage resolves them itself;
// everything coming back is provider ids, numbers, and reason
// codes. Ordinary reads cache each provider until its own expiresAt; fresh
// reads ask every metered provider. Calls still share one probe, so the
// per-minute dashboard refresh never spawns more than one pi at a time.
// Nothing is written to disk; a backend restart just probes again.

const { spawn } = require('node:child_process');
const path = require('node:path');
const { classifyPiBilling, piAuthType } = require('./usage-billing');

const NOTIFY_PREFIX = 'mousecrew-balance:';
const PROBE_EXTENSION = path.resolve(__dirname, '../../kit/pi/balanceProbe.js');
const PROBE_DEADLINE_MS = 120_000;
const KILL_GRACE_MS = 3_000;
const UNAVAILABLE_TTL_MS = 60_000;
const CAPABILITIES_TTL_MS = 15 * 60_000;
const READY_TIMEOUT_MS = 10_000;

// pi-usage travels with the pi that will load it: resolve it from the
// directories above the located pi's entry point, never from the backend's
// own tree — a PATH pi that has no pi-usage beside it answers unavailable
// instead of silently picking up someone else's copy.
function usageExtensionBeside(located, resolveImpl = require.resolve) {
  if (!located || typeof located.entry !== 'string') return null;
  try {
    return resolveImpl('@narumitw/pi-usage/dist/index.ts', { paths: [path.dirname(located.entry)] });
  } catch { return null; }
}

// Numbers, labels, and reason codes only — nothing a provider or a key could
// have written survives this boundary.
function sanitizeMetric(metric) {
  if (!metric || typeof metric !== 'object') return null;
  const out = {};
  if (typeof metric.id !== 'string' || typeof metric.label !== 'string') return null;
  out.id = metric.id;
  out.label = metric.label;
  if (typeof metric.value === 'number' && Number.isFinite(metric.value)) out.value = metric.value;
  else if (typeof metric.value === 'string') out.value = metric.value;
  else return null;
  if (['percent', 'usd', 'currency', 'count'].includes(metric.unit)) out.unit = metric.unit;
  if (typeof metric.currency === 'string') out.currency = metric.currency;
  return out;
}

function sanitizeBucket(bucket) {
  if (!bucket || typeof bucket !== 'object') return null;
  const out = {};
  if (typeof bucket.id !== 'string' || typeof bucket.label !== 'string') return null;
  out.id = bucket.id;
  out.label = bucket.label;
  if (typeof bucket.groupId === 'string') out.groupId = bucket.groupId;
  if (typeof bucket.groupLabel === 'string') out.groupLabel = bucket.groupLabel;
  for (const field of ['used', 'remaining', 'limit']) {
    if (typeof bucket[field] === 'number' && Number.isFinite(bucket[field])) out[field] = bucket[field];
  }
  if (['percent', 'usd', 'currency', 'count'].includes(bucket.unit)) out.unit = bucket.unit;
  if (typeof bucket.period === 'string') out.period = bucket.period;
  if (typeof bucket.windowMinutes === 'number' && Number.isFinite(bucket.windowMinutes)) {
    out.windowMinutes = bucket.windowMinutes;
  }
  if (typeof bucket.resetsAt === 'number' && Number.isFinite(bucket.resetsAt)) out.resetsAt = bucket.resetsAt;
  return out;
}

function sanitizeReport(result) {
  if (!result || typeof result !== 'object' || result.status !== 'ready') return null;
  const report = result.report;
  if (!report || typeof report !== 'object') return null;
  const metrics = (Array.isArray(report.metrics) ? report.metrics : []).map(sanitizeMetric).filter(Boolean);
  const buckets = (Array.isArray(report.buckets) ? report.buckets : []).map(sanitizeBucket).filter(Boolean);
  const expiresAt = Number.isFinite(result.expiresAt) ? result.expiresAt : null;
  const capturedAt = Number.isFinite(report.capturedAt) ? report.capturedAt : null;
  if (expiresAt === null || capturedAt === null) return null;
  return {
    status: 'found',
    metrics, buckets,
    ...(typeof report.providerName === 'string' ? { providerName: report.providerName } : {}),
    ...(report.semantics && typeof report.semantics === 'object' && typeof report.semantics.label === 'string'
      ? { semanticsLabel: report.semantics.label } : {}),
    capturedAt, expiresAt,
  };
}

function unavailableItem(reason) {
  return { status: 'unavailable', reason };
}

class ProviderBalance {
  constructor({
    packageSource, listProviders, usageExtension = usageExtensionBeside,
    spawnImpl = spawn, resolveImpl = require.resolve,
    now = Date.now, deadlineMs = PROBE_DEADLINE_MS,
    unavailableTtlMs = UNAVAILABLE_TTL_MS, capabilitiesTtlMs = CAPABILITIES_TTL_MS,
    timers = { setTimeout, clearTimeout },
    logbook,
  } = {}) {
    this.packageSource = packageSource;
    this.listProviders = listProviders;
    this.usageExtension = usageExtension;
    this.resolveImpl = resolveImpl;
    this.spawn = spawnImpl;
    this.now = now;
    this.deadlineMs = deadlineMs;
    this.unavailableTtlMs = unavailableTtlMs;
    this.capabilitiesTtlMs = capabilitiesTtlMs;
    this.timers = timers;
    this.logbook = logbook || null;
    this.items = new Map();
    this.pending = null;
  }

  _note(text) {
    try { this.logbook?.append({ level: 'warn', kind: 'provider-balance', text }); } catch { /* logging must not break the route */ }
  }

  _launchArgs() {
    const located = this.packageSource && typeof this.packageSource.locate === 'function'
      ? this.packageSource.locate()
      : null;
    const extension = this.usageExtension(located, this.resolveImpl);
    if (!located || !extension) return null;
    const probeArgs = ['--mode', 'rpc', '--no-session', '-e', extension, '-e', PROBE_EXTENSION];
    if (located.appContext) {
      return {
        command: [located.executable, located.cli],
        args: probeArgs,
        env: { ELECTRON_RUN_AS_NODE: '1', PI_CODING_AGENT_DIR: located.authDir },
      };
    }
    return { command: [located.command], args: probeArgs, env: {} };
  }

  // One probe pass: capabilities for every configured provider, then a refresh
  // query only for those advertising balance. Resolves to a Map(providerId →
  // { item, expiresAt }) and always settles — a dead process just means fewer
  // entries, never an exception.
  _probe(providerIds) {
    const out = new Map();
    const spawnConfig = this._launchArgs();
    if (!spawnConfig) {
      for (const providerId of providerIds) {
        out.set(providerId, { item: unavailableItem('pi-usage-unavailable'), expiresAt: this.now() + this.unavailableTtlMs });
      }
      return Promise.resolve(out);
    }
    return new Promise((resolve) => {
      let done = false;
      let phase = 'ready';
      let proc = null;
      let deadline = null;
      let ready = null;
      let hardKill = null;
      const kill = (signal) => { try { proc && proc.kill(signal); } catch { /* already gone */ } };
      const finish = (reason) => {
        if (done) return;
        done = true;
        if (deadline) this.timers.clearTimeout(deadline);
        if (ready) this.timers.clearTimeout(ready);
        kill('SIGTERM');
        hardKill = this.timers.setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS);
        if (hardKill && typeof hardKill.unref === 'function') hardKill.unref();
        for (const providerId of providerIds) {
          if (!out.has(providerId)) {
            out.set(providerId, { item: unavailableItem(reason), expiresAt: this.now() + this.unavailableTtlMs });
          }
        }
        setImmediate(() => resolve(out));
      };
      // a backend hosted by Electron inherits ELECTRON_RUN_AS_NODE, which
      // would silently downgrade a standalone pi binary into bare node
      const env = { ...process.env, ...spawnConfig.env };
      if (!spawnConfig.env.ELECTRON_RUN_AS_NODE) delete env.ELECTRON_RUN_AS_NODE;
      try {
        proc = this.spawn(spawnConfig.command[0], [...spawnConfig.command.slice(1), ...spawnConfig.args], {
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
      } catch (error) {
        this._note('balance probe failed to start');
        finish('probe-failed');
        return;
      }
      deadline = this.timers.setTimeout(() => {
        this._note('balance probe timed out');
        finish('timeout');
      }, this.deadlineMs);
      if (deadline && typeof deadline.unref === 'function') deadline.unref();
      ready = this.timers.setTimeout(() => finish('probe-failed'), READY_TIMEOUT_MS);
      let buffer = '';
      const onPayload = (payload) => {
        if (!payload || typeof payload !== 'object') return;
        if (payload.kind === 'capabilities') {
          phase = 'capabilities';
          this.timers.clearTimeout(ready);
          const toQuery = [];
          for (const result of Array.isArray(payload.results) ? payload.results : []) {
            const providerId = result && typeof result.providerId === 'string' ? result.providerId : null;
            if (!providerId || !providerIds.includes(providerId)) continue;
            const measurements = result && Array.isArray(result.measurements) ? result.measurements : [];
            if (result.status === 'ready' && result.supported === true && measurements.includes('balance')) {
              toQuery.push(providerId);
            } else if (result.status === 'ready') {
              // the usage service itself answered — no balance measurement is
              // a definitive fact, safe to keep for the long TTL
              out.set(providerId, { item: { status: 'unsupported' }, expiresAt: this.now() + this.capabilitiesTtlMs });
            } else {
              // no offer, an unavailable answer, or a malformed result is a
              // transient failure — short TTL so the next call retries
              const reason = result.status === 'no-service' ? 'service-missing'
                : (typeof result.reason === 'string' ? result.reason : 'probe-failed');
              out.set(providerId, { item: unavailableItem(reason), expiresAt: this.now() + this.unavailableTtlMs });
            }
          }
          if (toQuery.length) {
            try { proc.stdin.write(JSON.stringify({ type: 'prompt', message: `/mousecrew-balance-query ${toQuery.join(' ')}` }) + '\n'); }
            catch { finish('probe-failed'); }
          } else {
            finish('done');
          }
          return;
        }
        if (payload.kind === 'query') {
          phase = 'query';
          for (const result of Array.isArray(payload.results) ? payload.results : []) {
            const providerId = result && typeof result.providerId === 'string' ? result.providerId : null;
            if (!providerId || !providerIds.includes(providerId)) continue;
            const found = sanitizeReport(result);
            if (found) {
              out.set(providerId, { item: found, expiresAt: found.expiresAt });
            } else if (result.status === 'unavailable' && typeof result.reason === 'string') {
              out.set(providerId, { item: unavailableItem(result.reason), expiresAt: this.now() + this.unavailableTtlMs });
            } else if (result.status === 'no-service') {
              out.set(providerId, { item: unavailableItem('service-missing'), expiresAt: this.now() + this.unavailableTtlMs });
            } else {
              out.set(providerId, { item: unavailableItem('query-failed'), expiresAt: this.now() + this.unavailableTtlMs });
            }
          }
          finish('done');
        }
      };
      const onLine = (line) => {
        if (!line.startsWith('{')) return;
        let event;
        try { event = JSON.parse(line); } catch { return; }
        if (event.type === 'extension_ui_request' && event.method === 'notify'
            && typeof event.message === 'string' && event.message.startsWith(NOTIFY_PREFIX)) {
          try { onPayload(JSON.parse(event.message.slice(NOTIFY_PREFIX.length))); } catch { /* malformed notice */ }
          return;
        }
        if (phase === 'ready' && event.type === 'response' && event.command === 'get_state') {
          this.timers.clearTimeout(ready);
          try { proc.stdin.write(JSON.stringify({ type: 'prompt', message: `/mousecrew-balance-capabilities ${providerIds.join(' ')}` }) + '\n'); }
          catch { finish('probe-failed'); }
        }
      };
      proc.stdout.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, index);
          buffer = buffer.slice(index + 1);
          onLine(line);
        }
      });
      // drained so a full pipe cannot stall the child, but never read,
      // returned, or logged — pi may quote secrets there
      proc.stderr.resume();
      proc.on('error', () => finish('probe-failed'));
      proc.on('close', () => { if (hardKill) this.timers.clearTimeout(hardKill); finish('probe-exited'); });
      try {
        proc.stdin.write(JSON.stringify({ id: 'balance-probe', type: 'get_state' }) + '\n');
      } catch { finish('probe-failed'); }
    });
  }

  // Per-configured-provider balance rows. A provider absent from the login
  // listing answers 'not-configured'; anything else answers the freshest probe
  // result. Every cached row keeps its own freshness boundary — an ordinary
  // read re-probes only expired rows; fresh asks every metered provider once.
  async balances({ fresh = false } = {}) {
    const pendingAtStart = this.pending;
    let providers = [];
    try {
      if (typeof this.listProviders === 'function') {
        const listed = await this.listProviders();
        providers = Array.isArray(listed?.providers) ? listed.providers : [];
      }
    } catch {
      return { providers: [] };
    }
    const configured = providers.filter(provider => provider && provider.loggedIn === true
      && typeof provider.id === 'string');
    // billing decides who may be asked at all: subscriptions already have
    // their quota elsewhere and pi-usage only advertises a potential field
    // for them — capabilities and queries alike stay away. anything the
    // billing rule cannot read is left unqueried rather than guessed.
    const queriable = configured.filter(provider =>
      classifyPiBilling(provider.id, piAuthType(provider.credential)) === 'metered');
    // `asked` bounds the loop: an id already probed during this call is never
    // re-probed, so a report that arrives already expired cannot spin probes.
    const asked = new Set();
    while (queriable.length) {
      const now = this.now();
      const staleIds = queriable
        .filter(provider => {
          if (fresh) return true;
          const cached = this.items.get(provider.id);
          return !cached || cached.expiresAt <= now;
        })
        .map(provider => provider.id);
      if (!staleIds.length) break;
      if (this.pending) {
        const pending = this.pending;
        const covered = staleIds.every(id => pending.ids.has(id));
        await pending.promise;
        if (!fresh) for (const id of pending.ids) asked.add(id);
        // A fresh probe started after this call satisfies it; one that was
        // already running never does. Ordinary reads keep the old coverage rule.
        if (fresh && pending !== pendingAtStart && pending.fresh && covered) break;
        if (!fresh && covered) break;
        continue;
      }
      const probeIds = staleIds.filter(id => !asked.has(id));
      if (!probeIds.length) break;
      for (const id of probeIds) asked.add(id);
      const promise = this._probe(probeIds)
        .then((probed) => { for (const [id, entry] of probed) this.items.set(id, entry); })
        .catch(() => {})
        .finally(() => { this.pending = null; });
      this.pending = { ids: new Set(probeIds), promise, fresh };
      await promise;
      if (fresh) break;
    }
    const after = this.now();
    return {
      providers: providers.filter(provider => provider && typeof provider.id === 'string').map((provider) => {
        const row = { providerId: provider.id };
        if (typeof provider.name === 'string') row.name = provider.name;
        if (provider.loggedIn !== true) return { ...row, status: 'not-configured' };
        const billing = classifyPiBilling(provider.id, piAuthType(provider.credential));
        if (billing === 'subscription') return { ...row, status: 'subscription' };
        if (billing !== 'metered') return { ...row, ...unavailableItem('billing-unknown') };
        const cached = this.items.get(provider.id);
        if (!cached || cached.expiresAt <= after) {
          return { ...row, status: 'unavailable', reason: 'unqueried' };
        }
        return { ...row, ...cached.item };
      }),
    };
  }
}

// server.js wiring in one line: the same PiPackage the login service locates
// from (`pi.source`), because 底座 cannot reach 小机的窗口 itself.
ProviderBalance.forServer = function forServer({ pi, logbook }) {
  return new ProviderBalance({
    packageSource: pi && pi.source,
    listProviders: () => pi.listProviders(),
    logbook,
  });
};

module.exports = { ProviderBalance, usageExtensionBeside };
