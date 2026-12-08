const RemoteInstallTarget = require('./RemoteInstallTarget');
const remoteInstallProbe = require('./remoteInstallProbe');
const remoteExecStart = require('./remoteExecStart');
const remoteInstallState = require('./remoteInstallState');
const releaseVersion = require('./releaseVersion');
const SshInstallSession = require('./SshInstallSession');
const verifyRemoteInstall = require('./verifyRemoteInstall');
const startFailure = require('./startFailure');

const INSTALL_RESERVE = 64 * 1024 * 1024;

function checkSpace(freeBytes, manifest) {
  const shortage = BigInt(manifest.size) + BigInt(manifest.unpackedSize) + BigInt(INSTALL_RESERVE) - BigInt(freeBytes);
  if (shortage > 0n) throw new Error(`远处磁盘空间不够，还差 ${(shortage + 1048575n) / 1048576n} MiB。`);
}

async function failureDetail(target, version, signal) {
  try {
    const failure = await target.failure();
    const recorded = startFailure(failure.start);
    if (!recorded.unavailable && recorded.version === version && recorded.message) return ` ${recorded.message.slice(0, 200)}`;
    const result = /(?:^|\n)Result=([a-z-]+)(?:\n|$)/.exec(failure.service);
    return result && result[1] !== 'success' ? ` 服务状态：${result[1]}。` : '';
  } catch {
    signal.throwIfAborted();
    return '';
  }
}

class RemoteInstallRun {
  constructor({ connection, transport, cache, appVersion, action, controller, step, readBack, bytes, verify = verifyRemoteInstall }) {
    Object.assign(this, { connection, transport, cache, appVersion, action, controller, step, readBack, bytes, verify });
    this.signal = controller.signal;
    this.session = new SshInstallSession(transport, this.signal);
  }

  async run() {
    this.step('inspect');
    const data = await remoteInstallProbe(this.session);
    this.readBack(data);
    const state = remoteInstallState(data, this.appVersion, this.connection.device().state);
    if (state.offer !== this.action) throw new Error(state.reason || '这台设备的状态已变，不能继续这次操作。');
    if (!releaseVersion(this.appVersion)) throw new Error('认不出 App 的版本号。');
    const goal = this.appVersion;
    const bundle = data.version === goal ? null : await this._fetch(data);
    this.signal.throwIfAborted();
    if (!this.transport.isCurrent()) throw new Error('SSH 连接已经断开，没有继续安装。');
    const target = new RemoteInstallTarget(this.session, data, this.signal);
    this.step(bundle ? 'send' : 'start');
    const hold = await target.lock(() => this.controller.abort(new Error('远处安装锁已断开。')));
    if (!hold) throw new Error('另一台电脑正在给这台装。');
    try {
      return await this._underLock(target, goal, data, bundle);
    } finally {
      await hold.release();
    }
  }

  async _fetch(data) {
    this.step('fetch');
    const bundle = await this.cache.get(this.appVersion, this.signal, (bytes, total) => this.bytes('fetch', bytes, total));
    checkSpace(data.freeBytes, bundle.manifest);
    return bundle;
  }

  async _underLock(target, goal, data, bundle) {
    await target.assertOwner();
    if (data.kind === 'none' && this.connection.device().state === 'ready') {
      throw new Error('这台设备已经有后台在跑，App 没有动它。');
    }
    const previous = await target.previousVersion(goal);
    if (bundle) {
      await target.send(bundle, bytes => this.bytes('send', bytes, bundle.manifest.size));
      this.step('unpack');
      await target.unpack(bundle);
    }
    this.step('start');
    const linger = await target.enableLinger();
    this.readBack({ ...data, linger, lingerCommand: linger === true ? null : data.lingerCommand });
    const started = await this._tryService(target, 'install', goal, data.ownerStamp);
    if (started.ownerChanged) throw new Error(`${remoteExecStart.refusal} 没有动原来的后台。`);
    this.step('verify');
    if (!await this._verified(target, goal) || !started.written) return this._rollback(target, goal, previous, started.written);
    this.step('cleanup');
    let ownerChanged;
    try {
      ownerChanged = await target.cleanup(goal, previous, started.written);
    } catch {
      this.signal.throwIfAborted();
    }
    if (ownerChanged) return { ok: false, step: 'cleanup', text: `${remoteExecStart.refusal} 没有删除任何版本。` };
    return { ok: true, step: 'verify', text: `后台 ${goal} 已启动。` };
  }

  async _tryService(target, action, version, expectedOwner) {
    try { return await target.service(action, version, expectedOwner); }
    catch { this.signal.throwIfAborted(); return { ok: false, written: null }; }
  }

  async _verified(target, version) {
    try { return await this.verify(target, this.connection, version, this.signal); }
    catch { this.signal.throwIfAborted(); return false; }
  }

  async _rollback(target, goal, previous, written) {
    const detail = await failureDetail(target, goal, this.signal);
    this.step('rollback');
    if (!written) return { ok: false, step: 'rollback', text: `不能确认服务是这次写入的。${detail} 没有换回或卸载，保留版本文件。` };
    const problem = `新版 ${goal} 未通过启动核对。${detail}`;
    const stopped = { ok: false, step: 'rollback', text: `${problem} ${remoteExecStart.refusal} 没有换回或卸载，保留版本文件。` };
    if (!previous) {
      const removed = await this._tryService(target, 'uninstall', goal, written);
      if (removed.ownerChanged) return stopped;
      return { ok: false, step: 'verify', text: problem + (removed.ok ? ' 已卸掉新服务，保留版本文件。' : ' 新服务未能卸掉，保留版本文件。') };
    }
    const restored = await this._tryService(target, 'install', previous, written);
    if (restored.ownerChanged) return stopped;
    if (await this._verified(target, previous) && restored.written) {
      return { ok: false, step: 'verify', text: `${problem} 已换回 ${previous} 并核对通过。` };
    }
    const oldFailure = await failureDetail(target, previous, this.signal);
    return { ok: false, step: 'rollback', text: `${problem} 换回 ${previous} 后也未通过启动核对。${oldFailure} 没有删除任何版本。` };
  }
}

module.exports = RemoteInstallRun;
