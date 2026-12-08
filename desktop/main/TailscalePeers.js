const { execFile: childExecFile } = require('node:child_process');
const { isIPv4 } = require('node:net');
const { findCommand, run } = require('../../kit/core/tailnet/TailscaleCommand');

class TailscalePeers {
  constructor({ commandPath = null, execFile = childExecFile, pathEnv = process.env.PATH, env = process.env } = {}) {
    this.commandPath = commandPath;
    this.execFile = execFile;
    this.pathEnv = pathEnv;
    this.env = env;
  }

  async list() {
    try {
      this.commandPathResolved = findCommand(this);
      if (!this.commandPathResolved) return { state: 'not-installed' };
      const status = JSON.parse(await run(this, ['status', '--json']));
      if (!status || typeof status !== 'object' || Array.isArray(status) || typeof status.BackendState !== 'string') return { state: 'error' };
      if (status.BackendState !== 'Running') return { state: 'not-running' };
      if (status.Peer != null && (typeof status.Peer !== 'object' || Array.isArray(status.Peer))) return { state: 'error' };
      const peers = Object.values(status.Peer || {}).flatMap(peer => {
        if (!peer || typeof peer !== 'object' || (peer.ID && peer.ID === status.Self?.ID)) return [];
        const dns = typeof peer.DNSName === 'string' ? peer.DNSName.replace(/\.+$/, '') : '';
        const ipv4 = Array.isArray(peer.TailscaleIPs) ? peer.TailscaleIPs.find(ip => typeof ip === 'string' && isIPv4(ip)) : '';
        const address = status.CurrentTailnet?.MagicDNSEnabled === true && /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(dns) ? dns : ipv4;
        if (!address) return [];
        return [{ name: typeof peer.HostName === 'string' && peer.HostName ? peer.HostName : address,
          os: typeof peer.OS === 'string' ? peer.OS : '', online: peer.Online === true, address }];
      });
      return { state: 'ok', peers };
    } catch {
      return { state: 'error' };
    }
  }
}

module.exports = TailscalePeers;
