const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { fetch: undiciFetch } = require('undici');
const linkCode = require('./device-link-code');
const tailnetDispatcher = require('./tailnetDispatcher');
const getTailnetResolver = require('../../kit/core/tailnet/getTailnetResolver');
const { REQUEST_TIMEOUT_MS } = require('../../kit/core/tailnet/deviceLinkDeadline');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const syncFile = require('../../kit/core/private-file/syncFile');

function failure(code, file) {
  return Object.assign(new Error(code), { code, ...(file ? { file } : {}) });
}

function fingerprint(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

class DeviceLink {
  constructor({ directory, deviceKeys, pairing, privateFiles, fetch: request, now = Date.now,
    tailnet = getTailnetResolver() }) {
    this.directory = directory;
    this.deviceKeys = deviceKeys;
    this.pairing = pairing;
    this.privateFiles = privateFiles;
    this.fetch = request;
    this.now = now;
    this.tailnet = tailnet;
    this.busy = false;
    this.connections = new Set();
    this.files = { key: path.join(directory, 'hub-device-key.json'),
      record: path.join(directory, 'device-link.json'), config: path.join(directory, 'home-bridge.json') };
  }

  read(file) {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.isSymbolicLink()) throw failure('files_changed');
      if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).assert(file);
      else if (stat.mode & 0o077) throw failure('files_changed');
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw failure('files_changed');
    }
  }

  exists(file) {
    try { fs.lstatSync(file); return true; }
    catch (error) {
      if (error.code === 'ENOENT') return false;
      throw failure('files_changed');
    }
  }

  state() {
    const config = this.read(this.files.config);
    const key = this.read(this.files.key);
    const text = this.read(this.files.record);
    let record = null;
    if (text !== null) {
      try {
        record = JSON.parse(text);
        if (!record || record.version !== 1 || typeof record.address !== 'string'
            || typeof record.name !== 'string' || typeof record.mainName !== 'string'
            || typeof record.deviceId !== 'string' || typeof record.viewKey !== 'string'
            || (record.memberViewKey !== undefined && (typeof record.memberViewKey !== 'string'
              || !/^[A-Za-z0-9_-]{43}$/.test(record.memberViewKey)))
            || typeof record.createdAt !== 'string' || !/^[a-f0-9]{64}$/.test(record.keyFingerprint)
            || !/^[a-f0-9]{64}$/.test(record.configFingerprint)) throw new Error();
        linkCode.origin(record.address);
      } catch { throw failure('files_changed'); }
    }
    return { config, key, record,
      configMatches: !!record && config !== null && fingerprint(config) === record.configFingerprint,
      keyMatches: !!record && key !== null && fingerprint(key) === record.keyFingerprint };
  }

  status() {
    if (this.read(this.files.record) === null) return { linked: false, address: null, name: null,
      mainName: null, deviceId: null, createdAt: null, filesMatch: false };
    const state = this.state();
    const record = state.record;
    return { linked: !!record && state.configMatches && state.keyMatches,
      address: record?.address ?? null, name: record?.name ?? null, mainName: record?.mainName ?? null,
      deviceId: record?.deviceId ?? null, createdAt: record?.createdAt ?? null,
      filesMatch: !!record && state.configMatches && state.keyMatches };
  }

  connection() {
    if (this.read(this.files.record) === null) throw failure('not_linked');
    const state = this.state();
    if (!state.record || !state.configMatches || !state.keyMatches) throw failure('not_linked');
    const { address, mainName, viewKey } = state.record;
    return { address, mainName, viewKey };
  }

  authenticateMember(key) {
    if (typeof key !== 'string' || !key) return false;
    try {
      const text = this.read(this.files.record);
      if (text === null) return false;
      const expected = JSON.parse(text).memberViewKey;
      if (typeof expected !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(expected)) return false;
      const a = Buffer.from(key), b = Buffer.from(expected);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    } catch { return false; }
  }

  trackConnection(response) {
    this.connections.add(response);
    const remove = () => this.connections.delete(response);
    response.once('close', remove);
    response.once('finish', remove);
  }

  // 主设备是 tailnet 名字时，先问本机 Tailscale 要它的 100.x：问不到就说清是哪一种，
  // 不退回按名字连（名字在 fake-IP 代理后面会被解析到假地址）。加入和递卡走同一条。
  async routeFor(address) {
    const hostname = new URL(address).hostname;
    const target = await this.tailnet.resolve(hostname);
    if (target.code) throw failure(target.code);
    return { hostname, dispatcher: target.address ? tailnetDispatcher(target.address, target.family) : null };
  }

  // dispatcher 是依赖里那份 undici 建的，就得用同一份的 fetch：全局 fetch 来自 Node 自带的
  // 那份，未必认这个 dispatcher（混用时地址换不换得掉说不清）。没给 dispatcher 就照旧用全局 fetch。
  sender(dispatcher) {
    if (this.fetch) return (url, init) => this.fetch(url, dispatcher ? { ...init, dispatcher } : init);
    return dispatcher ? (url, init) => undiciFetch(url, { ...init, dispatcher }) : (url, init) => fetch(url, init);
  }

  async offer(address) {
    let origin;
    try { origin = linkCode.origin(address); } catch { throw failure('invalid_address'); }
    const state = this.state();
    if (!state.record || !state.configMatches || !state.keyMatches) throw failure('not_linked');
    if (!state.record.memberViewKey) throw failure('rejoin_required');
    let key;
    try {
      key = JSON.parse(state.key).token;
      if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(key)) throw new Error();
    } catch { throw failure('files_changed'); }
    const { hostname, dispatcher } = await this.routeFor(state.record.address);
    const send = this.sender(dispatcher);
    let response;
    try {
      response = await send(`${state.record.address}/api/device-offers`, {
        method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ address: origin, name: state.record.name, viewKey: state.record.memberViewKey }),
        redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch {
      this.tailnet.forget(hostname);
      throw failure('unreachable');
    } finally {
      await dispatcher?.close();
    }
    if (response.status === 401) throw failure('revoked');
    if (!response.ok) throw failure('unreachable');
    return { offered: true };
  }

  async locked(action) {
    if (this.busy) throw failure('busy');
    this.busy = true;
    try { return await action(); }
    finally { this.busy = false; }
  }

  async join(value, name) {
    return this.locked(async () => {
      if (this.exists(this.files.config)) throw failure('already_configured');
      if (this.read(this.files.record) !== null) {
        const state = this.state();
        if (state.config !== null) throw failure('already_configured');
        if (state.record) throw failure('leave_incomplete');
      }
      if (this.exists(this.files.key)) throw failure('existing_key');
      let hasDevices;
      try { hasDevices = this.deviceKeys.list().length > 0; }
      catch { throw failure('local_unavailable'); }
      if (hasDevices) throw failure('main_device');
      const code = linkCode.decode(value);
      let ownCode;
      try { ownCode = this.pairing.isCurrent(code.code); }
      catch { throw failure('local_unavailable'); }
      if (ownCode) throw failure('own_code');
      const { hostname, dispatcher } = await this.routeFor(code.address);
      const send = this.sender(dispatcher);
      let response, result, group = '工单群';
      try {
        try {
          response = await send(`${code.address}/api/device-pair/pair`, {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ code: code.code, name }), redirect: 'error', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          });
          if (response.status === 401) throw failure('invalid_code');
          if (response.status === 400) throw failure('invalid_name');
          if (!response.ok) throw failure('unreachable');
          result = await response.json();
          if (typeof result?.device?.id !== 'string' || !result.device.id
              || typeof result.device.name !== 'string' || !result.device.name.trim()
              || result.device.name.length > 200 || /[\0\r\n]/.test(result.device.name)
              || typeof result.device.key !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.device.key)
              || typeof result.viewKey !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.viewKey)
              || result.viewKey === result.device.key) throw failure('unreachable');
        } catch (error) {
          if (['invalid_code', 'invalid_name'].includes(error.code)) throw error;
          this.tailnet.forget(hostname);
          throw failure('unreachable');
        }
        try {
          const res = await send(`${code.address}/api/group-names`, {
            headers: { Authorization: `Bearer ${result.viewKey}` }, redirect: 'error', signal: AbortSignal.timeout(5000),
          });
          if (res.ok) {
            const names = await res.json();
            if (typeof names.app === 'string' && names.app.trim() && names.app.length <= 200 && !/[\0\r\n]/.test(names.app)) group = names.app;
          }
        } catch {}
      } finally {
        await dispatcher?.close();
      }
      const key = JSON.stringify({ token: result.device.key }) + '\n';
      const config = JSON.stringify({ kind: 'mousecrew', privateUrl: code.address, publicUrl: code.address,
        tokenFile: 'hub-device-key.json', group: { room: 'group-dev', name: group, members: [] } }) + '\n';
      const record = JSON.stringify({ version: 1, address: code.address, name: result.device.name,
        mainName: code.name, deviceId: result.device.id, viewKey: result.viewKey,
        memberViewKey: crypto.randomBytes(32).toString('base64url'), keyFingerprint: fingerprint(key), configFingerprint: fingerprint(config), createdAt: new Date(this.now()).toISOString() }) + '\n';
      const written = [];
      let writing = 'key';
      try {
        if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).ensureDirectory(this.directory);
        for (const [kind, content] of [['key', key], ['record', record], ['config', config]]) {
          writing = kind;
          const fd = fs.openSync(this.files[kind], 'wx', 0o600);
          written.push(kind);
          try { fs.writeFileSync(fd, content); }
          finally { fs.closeSync(fd); }
          syncFile(this.files[kind]);
          if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).assert(this.files[kind]);
        }
      } catch {
        for (const kind of written.reverse()) {
          try { fs.unlinkSync(this.files[kind]); } catch {}
        }
        throw failure('write_failed', writing);
      }
      return { linked: true, needsRestart: true, address: code.address, name: result.device.name,
        mainName: code.name, deviceId: result.device.id };
    });
  }

  async leave() {
    return this.locked(async () => {
      if (this.read(this.files.record) === null) {
        if (this.exists(this.files.config)) throw failure('files_changed');
        return { linked: false, needsRestart: false };
      }
      const state = this.state();
      if ((state.config !== null && !state.configMatches) || (state.key !== null && !state.keyMatches)
          || (state.config !== null && state.key === null)) throw failure('files_changed');
      let deleting = 'config';
      try {
        for (const kind of ['config', 'key', 'record']) {
          deleting = kind;
          if ((kind === 'config' && state.config === null) || (kind === 'key' && state.key === null)) continue;
          fs.unlinkSync(this.files[kind]);
          if (kind === 'record') {
            for (const response of this.connections) response.destroy();
            this.connections.clear();
          }
        }
      } catch { throw failure('delete_failed', deleting); }
      return { linked: false, needsRestart: true };
    });
  }
}

module.exports = DeviceLink;
