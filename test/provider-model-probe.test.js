const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const ProviderModelProbe = require('../src/lib/ProviderModelProbe');

const KEY = 'model-probe-fixture-key';

async function server(t, handler) {
  const instance = http.createServer(handler);
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => instance.close(resolve)));
  return `http://127.0.0.1:${instance.address().port}`;
}

test('model probe speaks OpenAI and Anthropic list protocols and returns bounded ids', async t => {
  const requests = [];
  const base = await server(t, (req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization, apiKey: req.headers['x-api-key'], version: req.headers['anthropic-version'] });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-b' }] }));
  });
  const probe = new ProviderModelProbe();
  assert.deepEqual(await probe.probe({ baseUrl: `${base}/v1`, api: 'openai-completions', key: KEY }), ['model-a', 'model-b']);
  assert.deepEqual(await probe.probe({ baseUrl: base, api: 'anthropic-messages', key: KEY }), ['model-a', 'model-b']);
  assert.deepEqual(requests, [
    { url: '/v1/models', authorization: `Bearer ${KEY}`, apiKey: undefined, version: undefined },
    { url: '/v1/models', authorization: undefined, apiKey: KEY, version: '2023-06-01' },
  ]);
});

test('model probe classifies auth, timeout, unavailable, malformed and oversized responses without leaking bodies or keys', async t => {
  const badText = 'upstream echoed private material';
  const auth = await server(t, (_req, res) => { res.statusCode = 401; res.end(badText); });
  const unavailable = await server(t, (_req, res) => { res.statusCode = 404; res.end(badText); });
  const malformed = await server(t, (_req, res) => res.end('{not json'));
  const large = await server(t, (_req, res) => res.end(JSON.stringify({ data: [{ id: 'x'.repeat(300) }] })));
  const slow = await server(t, () => {});
  // the 'must answer now' cases get a deadline far past any load jitter; the
  // timeout case keeps its own short clock against a server that never replies
  const probe = new ProviderModelProbe({ timeoutMs: 5_000, maxBytes: 100 });
  const impatient = new ProviderModelProbe({ timeoutMs: 30, maxBytes: 100 });

  for (const [baseUrl, code, status] of [
    [auth, 'invalid_key', 401], [unavailable, 'model_list_unavailable', 404],
    [malformed, 'invalid_model_list', 200], [large, 'invalid_model_list', 200],
    [slow, 'timeout', undefined],
  ]) {
    const active = code === 'timeout' ? impatient : probe;
    await assert.rejects(
      active.probe({ baseUrl, api: 'openai-completions', key: KEY }),
      (error) => {
        assert.equal(error.code, code);
        assert.equal(error.upstreamStatus, status);
        assert.equal(JSON.stringify(error).includes(KEY), false);
        assert.equal(JSON.stringify(error).includes(badText), false);
        return true;
      },
    );
  }
});

test('model probe never follows redirects and rejects excessive model counts', async t => {
  let targetHits = 0;
  const target = await server(t, (_req, res) => { targetHits += 1; res.end('{"data":[]}'); });
  const redirect = await server(t, (_req, res) => {
    res.statusCode = 302;
    res.setHeader('Location', `${target}/models`);
    res.end();
  });
  const many = await server(t, (_req, res) => res.end(JSON.stringify({ data: [{ id: 'a' }, { id: 'b' }] })));
  const probe = new ProviderModelProbe({ maxModels: 1 });
  await assert.rejects(
    probe.probe({ baseUrl: redirect, api: 'openai-completions', key: KEY }),
    error => error.code === 'model_list_unavailable' && error.upstreamStatus === 302,
  );
  assert.equal(targetHits, 0);
  await assert.rejects(
    probe.probe({ baseUrl: many, api: 'openai-completions', key: KEY }),
    error => error.code === 'invalid_model_list',
  );
});

test('model probe closes every unconsumed error response immediately', async t => {
  for (const [status, headers, code] of [
    [401, {}, 'invalid_key'],
    [302, { Location: 'http://127.0.0.1:1/no-follow' }, 'model_list_unavailable'],
    [200, { 'Content-Length': '2000000' }, 'invalid_model_list'],
  ]) {
    let close;
    const closed = new Promise(resolve => { close = resolve; });
    const base = await server(t, (_req, res) => {
      res.writeHead(status, headers);
      res.flushHeaders();
      const timer = setInterval(() => res.write(Buffer.alloc(100, 32)), 10);
      res.on('close', () => { clearInterval(timer); close(); });
    });
    await assert.rejects(
      new ProviderModelProbe().probe({ baseUrl: base, api: 'openai-completions', key: KEY }),
      error => error.code === code,
    );
    await Promise.race([
      closed,
      new Promise((_, reject) => setTimeout(() => reject(new Error('response stayed open')), 1_000)),
    ]);
  }
});
