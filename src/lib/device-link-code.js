const PREFIX = 'mc-link-v1.';

function origin(value) {
  try {
    const url = new URL(value);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || url.search || url.hash || url.pathname !== '/') throw new Error();
    return url.origin;
  } catch { throw new TypeError('invalid device address'); }
}

function encode(address, code, name) {
  return PREFIX + Buffer.from(JSON.stringify({ address: origin(address), code, name })).toString('base64url');
}

function decode(value) {
  try {
    if (typeof value !== 'string' || !value.startsWith(PREFIX) || !/^[A-Za-z0-9_-]+$/.test(value.slice(PREFIX.length))) throw new Error();
    const payload = value.slice(PREFIX.length);
    const bytes = Buffer.from(payload, 'base64url');
    if (bytes.toString('base64url') !== payload) throw new Error();
    const result = JSON.parse(bytes.toString('utf8'));
    if (!result || typeof result !== 'object' || Array.isArray(result)
        || Object.keys(result).sort().join(',') !== 'address,code,name'
        || typeof result.code !== 'string' || !/^[A-Za-z0-9_-]{24}$/.test(result.code)
        || typeof result.name !== 'string' || !result.name.trim() || result.name.length > 200
        || /[\0\r\n]/.test(result.name)) throw new Error();
    return { address: origin(result.address), code: result.code, name: result.name };
  } catch { throw Object.assign(new Error('invalid device link code'), { code: 'invalid_code' }); }
}

module.exports = { origin, encode, decode };
