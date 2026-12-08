const { isIP, isIPv4 } = require('node:net');
const isTailnetName = require('./isTailnetName');

function normalize(value) {
  return typeof value === 'string' ? value.replace(/\.+$/, '').toLowerCase() : '';
}

function addressOf(device) {
  if (!Array.isArray(device.TailscaleIPs)) return null;
  const addresses = device.TailscaleIPs.filter(value => typeof value === 'string' && isIP(value));
  const address = addresses.find(isIPv4) || addresses[0];
  return address ? { address, family: isIPv4(address) ? 4 : 6 } : null;
}

// Reads one `tailscale status --json` body. null means "this name is not a
// tailnet name, connect as usual"; { code } means the name is one but no
// address can be given, and the caller must not fall back to the system
// resolver, since that is exactly what returns the wrong thing behind a
// fake-IP proxy.
//
// Online is required for every device including this machine itself: Tailscale
// writes Self.Online next to Peer.Online, and "this one is offline" has to read
// as tailnet_offline here too, not as an address that is fine to connect to.
function tailnetAddress(status, hostname) {
  const name = normalize(hostname);
  if (!isTailnetName(name)) return null;
  if (!status || typeof status !== 'object' || Array.isArray(status)
      || typeof status.BackendState !== 'string') return { code: 'tailnet_error' };
  if (status.BackendState !== 'Running') return { code: 'tailnet_not_running' };
  const peers = status.Peer ?? {};
  if (typeof peers !== 'object' || Array.isArray(peers)) return { code: 'tailnet_error' };
  const self = status.Self && typeof status.Self === 'object' && !Array.isArray(status.Self) ? status.Self : null;
  const devices = [...(self ? [self] : []), ...Object.values(peers)];
  const device = devices.find(candidate => candidate && typeof candidate === 'object'
    && !Array.isArray(candidate) && normalize(candidate.DNSName) === name);
  if (!device) return { code: 'tailnet_not_found' };
  if (device.Online !== true) return { code: 'tailnet_offline' };
  return addressOf(device) || { code: 'tailnet_error' };
}

module.exports = tailnetAddress;