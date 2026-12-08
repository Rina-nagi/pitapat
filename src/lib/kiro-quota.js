// Kiro's monthly credit usage, asked through a short-lived v3 engine.
//
// One v3 process per question: initialize → session/new in a throwaway directory →
// `_kiro/account/getUsage` → try `session/delete` → stop and delete the directory.
// v3 accepts a bare ACP handshake without an account, so the question costs no credits;
// what it does cost is one local session record per question, which is why the interval
// is half an hour and not codex's minute.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const KiroExecutable = require('./KiroExecutable');
const { mergeWindowEnvironment } = require('./window-env');
const { createSay } = require('./logbook');

const CLIENT_CAPABILITIES = { fs: { readTextFile: false, writeTextFile: false }, terminal: false };
const RESET = /^(\d{4})-(\d{2})-(\d{2})$/;

function coded(message, code) {
  return Object.assign(new Error(message), { code });
}

// The reading is one window: credits used against the plan's limit, resetting on the
// billing cycle date. `percentage` in the reply is already rounded to whole numbers, so
// the share is computed here; a plan that went over its limit reads as 100, not as an
// invalid snapshot.
function windowFromUsage(result) {
  if (!result || result.success !== true) return null;
  const data = result.data;
  const breakdowns = data && Array.isArray(data.usageBreakdowns) ? data.usageBreakdowns : null;
  if (!breakdowns) return null;
  const credit = breakdowns.find(row => row && row.resourceType === 'CREDIT');
  if (!credit || credit.hasLimit === false) return null;
  const used = Number(credit.used);
  const limit = Number(credit.limit);
  if (!Number.isFinite(used) || used < 0 || !Number.isFinite(limit) || limit <= 0) return null;
  const reset = RESET.exec(String(data.billingCycleReset ?? ''));
  if (!reset) return null;
  const resetsAt = new Date(Date.UTC(Number(reset[1]), Number(reset[2]) - 1, Number(reset[3])));
  if (!Number.isFinite(resetsAt.getTime())) return null;
  const cycleStart = new Date(Date.UTC(resetsAt.getUTCFullYear(), resetsAt.getUTCMonth() - 1, resetsAt.getUTCDate()));
  const minutes = (resetsAt.getTime() - cycleStart.getTime()) / 60_000;
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  return { minutes, usedPercent: Math.min(100, used / limit * 100), resetsAt: resetsAt.toISOString() };
}

class KiroQuota {
  constructor({
    locator = new KiroExecutable(),
    spawnImpl = spawn,
    now = Date.now,
    logbook = null,
    intervalMs = 1_800_000,
    timeoutMs = 30_000,
    killGraceMs = 250,
  } = {}) {
    if (!locator || typeof locator.locate !== 'function') throw new TypeError('Kiro locator is required');
    this.locator = locator;
    this.spawn = spawnImpl;
    this.now = now;
    this.intervalMs = intervalMs;
    this.timeoutMs = timeoutMs;
    this.killGraceMs = killGraceMs;
    this.generation = 0;
    this.lastAttemptAt = -Infinity;
    this.cached = null;
    this.pending = null;
    this.missingReported = false;
    this.deleteFailures = new Set();
    this.say = createSay({ logbook, kind: 'kiro-quota' });
  }

  get({ command = null, env = null } = {}) {
    if (this.pending) {
      return this.pending.catch((error) => {
        if (error.code === 'kiro_not_installed') return this.cached;
        throw error;
      });
    }
    if (this.now() - this.lastAttemptAt < this.intervalMs) return Promise.resolve(this.cached);
    this.lastAttemptAt = this.now();
    const generation = this.generation;
    this.pending = this._load({ command, env })
      .then((quota) => {
        if (generation === this.generation) this.cached = quota;
        return this.cached;
      })
      .catch((error) => {
        if (error.code !== 'kiro_not_installed' || !this.missingReported) {
          if (error.code === 'kiro_not_installed') this.missingReported = true;
          throw error;
        }
        return this.cached;
      })
      .finally(() => { this.pending = null; });
    return this.pending;
  }

  async _load({ command, env }) {
    const executable = command || await this.locator.locate();
    if (!executable) throw coded('Kiro is not installed', 'kiro_not_installed');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-kiro-quota-'));
    return this._request(executable, { directory, env, timeoutMs: this.timeoutMs });
  }

  _noteDeleteFailure(code) {
    if (this.deleteFailures.has(code)) return;
    this.deleteFailures.add(code);
    this.say('warn', `kiro quota session was not deleted (${code ?? 'unknown'})`);
  }

  _request(executable, { directory, env, timeoutMs }) {
    return new Promise((resolve, reject) => {
      let child;
      let buffer = '';
      let answer;
      let failure = null;
      let session = null;
      let step = 'initialize';
      let settled = false;
      let stopping = false;
      let killTimer = null;
      let forceTimer = null;
      const discard = () => {
        try { fs.rmSync(directory, { recursive: true, force: true }); }
        catch (error) { this.say('warn', `kiro quota session directory was not removed (${error.code ?? 'unknown'}): ${directory}`); }
      };
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        if (killTimer) clearTimeout(killTimer);
        if (forceTimer) clearTimeout(forceTimer);
        discard();
        if (answer !== undefined) resolve(answer);
        else if (failure) reject(failure);
        else reject(coded('Kiro quota response is invalid', 'kiro_response_invalid'));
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
      const send = (value) => {
        try { child.stdin.write(`${JSON.stringify(value)}\n`); }
        catch { stop(coded('Kiro quota response is invalid', 'kiro_response_invalid')); }
      };
      const onMessage = (message) => {
        if (stopping || !message || typeof message !== 'object') return;
        if (typeof message.method === 'string') {
          // v3 pushes notifications (no id) and sometimes asks the client something.
          // A notification is not an answer; a question gets "no such method" and the
          // handshake keeps going.
          if (message.id === undefined || message.id === null) return;
          send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
          return;
        }
        if (step === 'initialize' && message.id === 1) {
          if (message.error || !Object.hasOwn(message, 'result')) {
            stop(coded('Kiro quota response is invalid', 'kiro_response_invalid'));
            return;
          }
          step = 'session';
          send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: directory, mcpServers: [] } });
          return;
        }
        if (step === 'session' && message.id === 2) {
          if (message.error) {
            stop(message.error.code === -32000
              ? coded('Kiro account is not logged in', 'kiro_not_logged_in')
              : coded('Kiro quota response is invalid', 'kiro_response_invalid'));
            return;
          }
          session = message.result && message.result.sessionId;
          if (typeof session !== 'string' || !session) {
            stop(coded('Kiro quota response is invalid', 'kiro_response_invalid'));
            return;
          }
          step = 'usage';
          send({ jsonrpc: '2.0', id: 3, method: '_kiro/account/getUsage', params: { sessionId: session } });
          return;
        }
        if (step === 'usage' && message.id === 3) {
          step = 'delete';
          if (!message.error) {
            const window = windowFromUsage(message.result);
            if (window) {
              answer = { type: 'quota', provider: 'kiro',
                observedAt: new Date(this.now()).toISOString(), windows: [window] };
            }
          }
          // The reading is already in hand; deleting the session record is tidying up.
          send({ jsonrpc: '2.0', id: 4, method: 'session/delete', params: { sessionId: session } });
          return;
        }
        if (step === 'delete' && message.id === 4) {
          step = 'done';
          if (message.error) this._noteDeleteFailure(message.error.code);
          stop();
        }
      };
      const timeout = setTimeout(() => {
        stop(coded('Kiro quota request timed out', 'kiro_timeout'));
      }, timeoutMs);
      timeout.unref?.();
      try {
        // Windows cannot remove a directory that a live process uses as its working
        // directory, so the directory removed afterwards is never the child's cwd.
        child = this.spawn(executable, ['acp', '--agent-engine', 'v3'], {
          cwd: os.tmpdir(), env: env || process.env, stdio: ['pipe', 'pipe', 'ignore'],
        });
      } catch {
        clearTimeout(timeout);
        settled = true;
        discard();
        reject(coded('Kiro quota response is invalid', 'kiro_response_invalid'));
        return;
      }
      child.stdin.on('error', () => {
        stop(coded('Kiro quota response is invalid', 'kiro_response_invalid'));
      });
      child.stdout.setEncoding?.('utf8');
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let newline;
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (!line) continue;
          let message;
          try { message = JSON.parse(line); }
          catch { stop(coded('Kiro quota response is invalid', 'kiro_response_invalid')); return; }
          onMessage(message);
        }
      });
      child.once('error', (error) => {
        stop(error && error.code === 'ENOENT'
          ? coded('Kiro is not installed', 'kiro_not_installed')
          : coded('Kiro quota response is invalid', 'kiro_response_invalid'));
      });
      child.once('close', finish);
      send({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: 1, clientCapabilities: CLIENT_CAPABILITIES },
      });
    });
  }
}

function kiroWindowFromCfg(cfg) {
  const acp = cfg.acp || {};
  return { command: acp.command || null, env: mergeWindowEnvironment(process.env, cfg.env, acp.env) };
}

function getKiroQuota(cfg, source) {
  if (cfg.runner !== 'acp') return null;
  return source.get(kiroWindowFromCfg(cfg));
}

module.exports = { KiroQuota, kiroQuota: new KiroQuota(), getKiroQuota };