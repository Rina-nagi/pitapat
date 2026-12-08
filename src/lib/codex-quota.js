const { spawn } = require('node:child_process');
const ExecutableLocator = require('./ExecutableLocator');
const { classifyPiBilling } = require('./usage-billing');

function coded(message, code) {
  return Object.assign(new Error(message), { code });
}

function quotaWindow(value) {
  if (!value || typeof value !== 'object'
      || !Number.isInteger(value.windowDurationMins) || value.windowDurationMins <= 0
      || !Number.isFinite(value.usedPercent) || value.usedPercent < 0 || value.usedPercent > 100
      || !Number.isInteger(value.resetsAt) || value.resetsAt <= 0) return null;
  const reset = value.resetsAt * 1000;
  if (!Number.isFinite(reset) || !Number.isFinite(new Date(reset).getTime())) return null;
  return {
    minutes: value.windowDurationMins,
    usedPercent: value.usedPercent,
    resetsAt: new Date(reset).toISOString(),
  };
}

function resetCredits(value, observedAt) {
  if (!value || !Number.isInteger(value.availableCount)) return undefined;
  const availableCount = Math.max(0, value.availableCount);
  const cards = (Array.isArray(value.credits) ? value.credits : [])
    .filter(card => card && card.status === 'available' && typeof card.id === 'string')
    .map(card => ({ id: card.id,
      expiresAt: Number.isFinite(card.expiresAt) && Number.isFinite(new Date(card.expiresAt * 1000).getTime())
        ? new Date(card.expiresAt * 1000).toISOString() : null,
      title: typeof card.title === 'string' ? card.title.trim() || null : null }))
    .sort((a, b) => (a.expiresAt ?? '\uffff').localeCompare(b.expiresAt ?? '\uffff'))
    .slice(0, availableCount);
  return { availableCount, cards, observedAt };
}

class CodexQuota {
  constructor({
    locator = new ExecutableLocator('codex', {
      fallbacks: ['~/.local/bin/codex', '/opt/homebrew/bin/codex', '/usr/local/bin/codex'],
    }),
    spawnImpl = spawn,
    now = Date.now,
    intervalMs = 60_000,
    timeoutMs = 15_000,
    consumeTimeoutMs = 30_000,
    killGraceMs = 250,
  } = {}) {
    this.locator = locator;
    this.spawn = spawnImpl;
    this.now = now;
    this.intervalMs = intervalMs;
    this.timeoutMs = timeoutMs;
    this.consumeTimeoutMs = consumeTimeoutMs;
    this.generation = 0;
    this.killGraceMs = killGraceMs;
    this.lastAttemptAt = -Infinity;
    this.cached = null;
    this.pending = null;
    this.missingReported = false;
  }

  get() {
    if (this.pending) {
      return this.pending.catch((error) => {
        if (error.code === 'codex_not_installed') return this.cached;
        throw error;
      });
    }
    if (this.now() - this.lastAttemptAt < this.intervalMs) return Promise.resolve(this.cached);
    this.lastAttemptAt = this.now();
    const generation = this.generation;
    this.pending = this._load()
      .then((quota) => {
        if (generation === this.generation) this.cached = quota;
        return this.cached;
      })
      .catch((error) => {
        if (error.code !== 'codex_not_installed' || !this.missingReported) {
          if (error.code === 'codex_not_installed') this.missingReported = true;
          throw error;
        }
        return this.cached;
      })
      .finally(() => { this.pending = null; });
    return this.pending;
  }

  async _load() {
    const executable = await this.locator.locate();
    if (!executable) throw coded('Codex is not installed', 'codex_not_installed');
    const result = await this._request(executable, null, this.timeoutMs);
    return this._snapshot(result);
  }

  _snapshot(result) {
    const limits = result && result.rateLimits;
    const windows = ['primary', 'secondary'].map(key => quotaWindow(limits && limits[key])).filter(Boolean);
    if (!windows.length) throw coded('Codex quota response is invalid', 'codex_response_invalid');
    const observedAt = new Date(this.now()).toISOString();
    const cards = resetCredits(result.rateLimitResetCredits, observedAt);
    return { type: 'quota', provider: 'codex', windows, observedAt,
      ...(cards ? { resetCredits: cards } : {}) };
  }

  async consumeResetCredit(params) {
    const deadline = Date.now() + this.consumeTimeoutMs;
    let timer;
    let executable;
    try {
      executable = await Promise.race([
        this.locator.locate(),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(coded('Codex reset request timed out', 'codex_timeout')), this.consumeTimeoutMs);
        }),
      ]);
    } finally { clearTimeout(timer); }
    if (!executable) throw coded('Codex is not installed', 'codex_not_installed');
    const result = await this._request(executable, params, Math.max(1, deadline - Date.now()));
    let quota = null;
    try { if (result.quota) quota = this._snapshot(result.quota); } catch {}
    // Reads already in flight must not restore pre-reset quota or cards.
    this.generation++;
    this.cached = quota;
    this.lastAttemptAt = quota ? this.now() : -Infinity;
    return { outcome: result.outcome, quota };
  }

  _request(executable, consume, timeoutMs) {
    return new Promise((resolve, reject) => {
      let child;
      let buffer = '';
      let answer;
      let outcome;
      let failure;
      let settled = false;
      let stopping = false;
      let killTimer = null;
      let forceTimer = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        if (forceTimer) clearTimeout(forceTimer);
        if (outcome) resolve({ outcome, quota: answer ?? null });
        else if (failure) reject(failure);
        else if (answer !== undefined) resolve(answer);
        else reject(coded('Codex quota response is invalid', 'codex_response_invalid'));
      };
      const stop = (error) => {
        if (settled || stopping) return;
        stopping = true;
        clearTimeout(timeout);
        if (error) failure = error;
        try { child.stdin.end(); } catch {}
        try { child.kill('SIGTERM'); } catch {}
        killTimer = setTimeout(() => {
          try { child.kill('SIGKILL'); } catch {}
          forceTimer = setTimeout(finish, this.killGraceMs);
          forceTimer.unref?.();
        }, this.killGraceMs);
        killTimer.unref?.();
      };
      const send = value => {
        try { child.stdin.write(`${JSON.stringify(value)}\n`); }
        catch { stop(coded('Codex quota response is invalid', 'codex_response_invalid')); }
      };
      const onMessage = message => {
        if (stopping || !message || typeof message !== 'object') return;
        if (message.id === 1) {
          if (message.error || !Object.hasOwn(message, 'result')) {
            stop(coded('Codex quota response is invalid', 'codex_response_invalid'));
            return;
          }
          send({ method: 'initialized' });
          send({ id: 2, method: consume ? 'account/rateLimitResetCredit/consume' : 'account/rateLimits/read', params: consume });
          return;
        }
        if (consume && message.id === 2) {
          if (message.error) {
            stop(coded('Codex reset request rejected', 'codex_rejected'));
            return;
          }
          const value = message.result?.outcome;
          if (!['reset', 'nothingToReset', 'noCredit', 'alreadyRedeemed'].includes(value)) {
            stop(coded('Codex quota response is invalid', 'codex_response_invalid'));
            return;
          }
          outcome = value;
          send({ id: 3, method: 'account/rateLimits/read', params: null });
          return;
        }
        if (message.id !== (consume ? 3 : 2)) return;
        if (message.error) {
          stop(coded('Codex account is not logged in', 'codex_not_logged_in'));
          return;
        }
        if (!Object.hasOwn(message, 'result')) {
          stop(coded('Codex quota response is invalid', 'codex_response_invalid'));
          return;
        }
        answer = message.result;
        stop();
      };
      const timeout = setTimeout(() => {
        stop(coded('Codex quota request timed out', 'codex_timeout'));
      }, timeoutMs);
      timeout.unref?.();
      try {
        child = this.spawn(executable, ['-s', 'read-only', '-a', 'never', 'app-server'], {
          stdio: ['pipe', 'pipe', 'ignore'],
        });
      } catch {
        clearTimeout(timeout);
        reject(coded('Codex is not installed', 'codex_not_installed'));
        return;
      }
      child.stdin.on('error', () => {
        stop(coded('Codex quota response is invalid', 'codex_response_invalid'));
      });
      child.stdout.setEncoding?.('utf8');
      child.stdout.on('data', chunk => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          try { onMessage(JSON.parse(line)); }
          catch { stop(coded('Codex quota response is invalid', 'codex_response_invalid')); }
        }
      });
      child.once('error', (error) => {
        stop(error && error.code === 'ENOENT'
          ? coded('Codex is not installed', 'codex_not_installed')
          : coded('Codex quota response is invalid', 'codex_response_invalid'));
      });
      child.once('close', finish);
      send({
        id: 1,
        method: 'initialize',
        params: { clientInfo: { name: 'mousecrew', title: 'mousecrew', version: '1.0.0' } },
      });
    });
  }
}

function getCodexQuota(pi, billing, source) {
  const knownBilling = ['subscription', 'metered'].includes(billing) ? billing : classifyPiBilling(pi.provider, null);
  if (!['openai', 'openai-codex'].includes(pi.provider) || knownBilling !== 'subscription') return null;
  return source.get();
}

module.exports = { CodexQuota, codexQuota: new CodexQuota(), getCodexQuota };
