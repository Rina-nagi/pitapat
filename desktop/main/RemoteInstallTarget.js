const { randomUUID } = require('node:crypto');
const releaseVersion = require('./releaseVersion');
const remoteInstallService = require('./remoteInstallService');
const remoteInstallCommand = require('./remoteInstallCommand');
const remoteExecStart = require('./remoteExecStart');
const remoteInstallStorage = require('./remoteInstallStorage');
const validateServerBundle = require('./validateServerBundle');

function lowerVersion(a, b) {
  const left = releaseVersion(a);
  const right = releaseVersion(b);
  if (!left || !right) return false;
  const index = left.findIndex((part, i) => part !== right[i]);
  return index >= 0 && left[index] < right[index];
}

function requireOk(result, text) {
  if (result.code === remoteExecStart.refused) throw new Error(`${remoteExecStart.refusal} 没有动原来的后台。`);
  if (result.code !== 0) throw new Error(text);
  return result.stdout;
}

class RemoteInstallTarget {
  constructor(session, target, signal) {
    this.session = session;
    this.target = target;
    this.signal = signal;
  }

  lock(onLost) {
    this.lockToken = randomUUID();
    return this.session.lock(remoteInstallStorage.lock(this.target, this.lockToken), onLost);
  }

  async _storage(action, timeout, ...args) {
    return this.session.run(remoteInstallStorage(this.target, action, ...args), timeout);
  }

  async assertOwner() {
    const script = `${remoteExecStart.script}\nrequire_owner "$1" "$2"`;
    requireOk(await this.session.run(remoteInstallCommand(script, this.target.realRoot, this.target.ownerStamp)), '核不出这台设备的服务归属。');
  }

  async previousVersion(goal) {
    const current = this.target.version;
    if (current !== goal) return releaseVersion(current) ? current : null;
    const listed = requireOk(await this._storage('list'), '读不到这台设备的旧版本。');
    let previous = null;
    for (const candidate of listed.split('\n')) {
      if (lowerVersion(candidate, goal) && (!previous || lowerVersion(previous, candidate))) previous = candidate;
    }
    return previous;
  }

  async send(bundle, onBytes) {
    requireOk(await this.session.run(remoteInstallStorage.prepareIncoming(this.target)), '清不了远处的传包目录。');
    const tag = randomUUID();
    const archive = bundle.names.archive;
    const sent = await this.session.send(remoteInstallStorage.receive(this.target, archive, tag, this.lockToken), bundle.file, onBytes);
    if (sent.code === remoteInstallStorage.notLockSide) throw new Error('送包那条连接核不出连到的是拿着安装锁的那台机器，什么都没写，安装停下了。');
    requireOk(sent, '后台包没有送完整。');
    const result = await this._storage('finalize', 120_000, archive, tag, bundle.manifest.sha256.toLowerCase());
    if (result.code === 74) throw new Error('那台机器核出的包指纹不同，没有安装。');
    requireOk(result, '没能核对那台机器收到的后台包。');
  }

  async unpack(bundle) {
    const tag = randomUUID();
    const { version, archive, stem } = bundle.names;
    try {
      const result = await this._storage('unpack', 180_000, archive, version, tag, stem);
      const text = requireOk(result, '远处解包失败或包里的文件夹不对。');
      if (Buffer.byteLength(text) > 65536) throw new Error('包内清单太大。');
      validateServerBundle(text, bundle.manifest, true);
      requireOk(await this._storage('promote', 120_000, version, tag, stem, this.target.version ?? '', this.target.ownerStamp), '没能落下完整的后台版本。');
    } catch (error) {
      if (!this.signal.aborted) await this._storage('discard', 120_000, version, tag).catch(() => {});
      throw error;
    }
  }

  async enableLinger() {
    if (this.target.linger !== false) return this.target.linger;
    let result;
    try {
      result = await this.session.run(remoteInstallService('linger', this.target));
    } catch {
      this.signal.throwIfAborted();
      return null;
    }
    if (result.code === remoteExecStart.refused) requireOk(result);
    if (result.code !== 0) return null;
    if (result.stdout.trim() === 'Linger=yes') return true;
    return result.stdout.trim() === 'Linger=no' ? false : null;
  }

  async service(action, version, expectedOwner) {
    const { code, stdout } = await this.session.run(remoteInstallService(action, this.target, version, expectedOwner), 60_000);
    const written = action === 'install' && /^app:[^\r\n\0]+\n$/.test(stdout) ? stdout.trimEnd() : null;
    return { ok: code === 0, ownerChanged: code === remoteExecStart.refused, written };
  }

  async pidMatches(timeoutMs) {
    const { code, stdout } = await this.session.run(remoteInstallService('pid'), timeoutMs);
    if (code !== 0) return false;
    const [pid, record] = stdout.split('\0');
    if (!/^[1-9]\d*$/.test(pid)) return false;
    try { return JSON.parse(record).pid === Number(pid); }
    catch { return false; }
  }

  async failure() {
    const result = await this.session.run(remoteInstallService('failure'));
    const [service, start, journal] = result.stdout.split('\0');
    return { service, start, journal };
  }

  async cleanup(keep, previous, written) {
    const { code } = await this._storage('cleanup', 120_000, keep, previous ?? '', written);
    return code === remoteExecStart.refused;
  }
}

module.exports = RemoteInstallTarget;
