const { readTokenFile } = require('../src/lib/require-token');
const outboundRequest = require('../src/lib/outbound-request');
const REQUEST_TIMEOUT_MS = 25_000;

function readToken(record) {
  try { return readTokenFile(record.tokenFile); }
  catch { throw Object.assign(new Error(), { cliCode: 'token_unavailable' }); }
}

async function request(record, route, body, timeoutMs = REQUEST_TIMEOUT_MS) {
  const token = readToken(record);
  const host = record.address.includes(':') ? `[${record.address}]` : record.address;
  let response;
  try {
    response = await outboundRequest({ url: `http://${host}:${record.port}${route}`,
      method: body === undefined ? 'GET' : 'POST', redirect: 'error',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), timeoutMs, maxBytes: 64 * 1024 });
    const value = JSON.parse(await response.text());
    if (!response.ok) throw Object.assign(new Error(), { code: value.error });
    return value;
  } catch (error) {
    if (response && !response.ok) throw error;
    throw Object.assign(new Error(), { cliCode: 'backend_unavailable' });
  } finally {
    await response?.close();
  }
}

module.exports = { request };
