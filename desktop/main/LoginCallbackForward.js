const POLL_MS = 2_000;
const MAX_LIFETIME_MS = 15 * 60_000;

class LoginCallbackForward {
  constructor({ fetchImpl, timeoutMs }) {
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.records = new Map();
    this.operations = new Map();
  }

  _queue(deviceId, operation) {
    const previous = this.operations.get(deviceId) || Promise.resolve();
    let current;
    current = previous.catch(() => {}).then(operation).finally(() => {
      if (this.operations.get(deviceId) === current) this.operations.delete(deviceId);
    });
    this.operations.set(deviceId, current);
    return current;
  }

  _clear(deviceId, record) {
    if (this.records.get(deviceId) !== record) return false;
    this.records.delete(deviceId);
    clearTimeout(record.pollTimer);
    clearTimeout(record.expiryTimer);
    record.forward.master.removeListener('close', record.onClose);
    return true;
  }

  async _close(deviceId, record, final = false) {
    if (this.records.get(deviceId) !== record) return;
    clearTimeout(record.pollTimer);
    record.pendingClose = true;
    try {
      await record.ssh.closeLocalForward(record.forward);
      this._clear(deviceId, record);
    } catch (error) {
      if (this.records.get(deviceId) !== record) return;
      if (final) {
        console.warn(`无法撤销登录回跳端口 ${record.port}`);
        this._clear(deviceId, record);
      } else {
        record.pollTimer = setTimeout(() => this._poll(deviceId, record), POLL_MS);
        record.pollTimer.unref?.();
        throw error;
      }
    }
  }

  async _poll(deviceId, record) {
    if (this.records.get(deviceId) !== record) return;
    if (record.pendingClose) {
      await this._queue(deviceId, () => this._close(deviceId, record)).catch(() => {});
      return;
    }
    try {
      const connection = record.ssh.connection();
      const response = await this.fetch(`${connection.baseUrl}/api/login/state`, {
        headers: { Authorization: `Bearer ${connection.token}` },
        signal: AbortSignal.timeout(Math.min(this.timeoutMs, 1_000)),
      });
      if (response.ok) {
        const state = await response.json();
        if (state && Object.hasOwn(state, 'active')
            && (state.active === null || typeof state.active?.loginId === 'string')
            && state.active?.loginId !== record.loginId) {
          await this._queue(deviceId, () => this._close(deviceId, record));
          return;
        }
      }
    } catch {}
    if (this.records.get(deviceId) === record && !record.pendingClose) {
      record.pollTimer = setTimeout(() => this._poll(deviceId, record), POLL_MS);
      record.pollTimer.unref?.();
    }
  }

  open(deviceId, ssh, loginId, port) {
    return this._queue(deviceId, async () => {
      const existing = this.records.get(deviceId);
      if (existing && !existing.pendingClose && existing.ssh === ssh && existing.loginId === loginId
          && existing.port === port && ssh.master === existing.forward.master && ssh.forwardActive(existing.forward)) return;
      if (existing) await this._close(deviceId, existing);
      let forward;
      let openError;
      try {
        forward = await ssh.openLocalForward(port);
      } catch (error) {
        if (!error.forward) throw error;
        forward = error.forward;
        openError = error;
      }
      const record = { ssh, loginId, port, forward };
      record.onClose = () => this._clear(deviceId, record);
      forward.master.once('close', record.onClose);
      this.records.set(deviceId, record);
      if (ssh.master !== forward.master) {
        this._clear(deviceId, record);
        throw new Error('SSH connection changed');
      }
      record.expiryTimer = setTimeout(() => {
        this._queue(deviceId, () => this._close(deviceId, record, true)).catch(() => {});
      }, MAX_LIFETIME_MS);
      record.expiryTimer.unref?.();
      if (openError) {
        record.pendingClose = true;
        record.pollTimer = setTimeout(() => this._poll(deviceId, record), POLL_MS);
        record.pollTimer.unref?.();
        throw openError;
      }
      try {
        const connection = ssh.connection();
        const response = await this.fetch(`${connection.baseUrl}/api/login/state`, {
          headers: { Authorization: `Bearer ${connection.token}` },
          signal: AbortSignal.timeout(Math.min(this.timeoutMs, 1_000)),
        });
        if (response.ok) {
          const state = await response.json();
          if (state && Object.hasOwn(state, 'active')
              && (state.active === null || typeof state.active?.loginId === 'string')
              && state.active?.loginId !== loginId) {
            await this._close(deviceId, record);
            throw new Error('Login ended');
          }
        }
      } catch (error) {
        if (this.records.get(deviceId) !== record || record.pendingClose) throw error;
      }
      if (this.records.get(deviceId) !== record) throw new Error('SSH connection changed');
      record.pollTimer = setTimeout(() => this._poll(deviceId, record), POLL_MS);
      record.pollTimer.unref?.();
    });
  }
}

module.exports = LoginCallbackForward;
