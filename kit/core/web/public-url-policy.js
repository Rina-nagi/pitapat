const dns = require('node:dns');
const net = require('node:net');

const blocked = new net.BlockList();
const proxyFake = new net.BlockList();

proxyFake.addSubnet('198.18.0.0', 15, 'ipv4');

for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
]) blocked.addSubnet(network, prefix, 'ipv4');

for (const [network, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['64:ff9b::', 96],
  ['100::', 64],
  ['2001:db8::', 32],
  ['fec0::', 10],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
]) blocked.addSubnet(network, prefix, 'ipv6');

function bareHostname(hostname) {
  return hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
}

function mappedIpv4(address) {
  let source = address.split('%', 1)[0].toLowerCase();
  if (source.includes('.')) {
    const separator = source.lastIndexOf(':');
    const bytes = source.slice(separator + 1).split('.').map(Number);
    const high = ((bytes[0] << 8) | bytes[1]).toString(16);
    const low = ((bytes[2] << 8) | bytes[3]).toString(16);
    source = `${source.slice(0, separator)}:${high}:${low}`;
  }
  const halves = source.split('::');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  const words = [...left, ...Array(fill).fill('0'), ...right].map(part => Number.parseInt(part, 16));
  if (words.length !== 8 || words.slice(0, 5).some(word => word !== 0) || words[5] !== 0xffff) {
    return null;
  }
  return `${words[6] >> 8}.${words[6] & 255}.${words[7] >> 8}.${words[7] & 255}`;
}

function isPublicAddress(address, family) {
  const type = family === 4 || family === 'IPv4' ? 'ipv4' : 'ipv6';
  if (type === 'ipv6') {
    const mapped = mappedIpv4(address);
    if (mapped) return !blocked.check(mapped, 'ipv4');
  }
  return !blocked.check(address, type);
}

async function resolvePublicUrl(value, lookup = dns.promises.lookup) {
  let url;
  try { url = new URL(value); }
  catch { throw new Error('URL must be an absolute HTTP or HTTPS address'); }
  if (!['http:', 'https:'].includes(url.protocol)) {
    throw new Error('URL must use HTTP or HTTPS');
  }
  if (url.username || url.password) throw new Error('URL credentials are not allowed');

  const hostname = bareHostname(url.hostname);
  const family = net.isIP(hostname);
  let addresses;
  if (family) {
    const mapped = family === 6 ? mappedIpv4(hostname) : null;
    if ((family === 4 && proxyFake.check(hostname, 'ipv4'))
        || (mapped && proxyFake.check(mapped, 'ipv4'))) {
      throw new Error('Private, local, and reserved network addresses are not allowed');
    }
    addresses = [{ address: hostname, family }];
  } else {
    try {
      addresses = await lookup(hostname, { all: true, verbatim: true });
    } catch {
      throw new Error('Could not resolve the URL host');
    }
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error('Could not resolve the URL host');
  }
  addresses = addresses.map(({ address }) => ({ address, family: net.isIP(address) }));
  if (addresses.some(({ address, family: addressFamily }) => (
    !net.isIP(address) || !isPublicAddress(address, addressFamily)
  ))) {
    throw new Error('Private, local, and reserved network addresses are not allowed');
  }
  return { url, addresses };
}

module.exports = resolvePublicUrl;
