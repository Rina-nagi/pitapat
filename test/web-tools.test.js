const test = require('node:test');
const assert = require('node:assert');
const readWebPage = require('../kit/core/web/reader');
const searchKimi = require('../kit/core/web/kimi-search-client');
const webExtension = require('../kit/pi/web');

const PUBLIC_DNS = async () => [{ address: '93.184.216.34', family: 4 }];

function response(statusCode, body, headers = { 'content-type': 'text/html' }) {
  return {
    statusCode,
    headers,
    body: {
      async *[Symbol.asyncIterator]() { yield Buffer.from(body); },
      async dump() {},
    },
  };
}

const dispatcher = () => ({ async close() {} });

test('the web reader extracts readable HTML as Markdown', async () => {
  const page = await readWebPage('https://example.com/article', {
    lookup: PUBLIC_DNS,
    createDispatcher: dispatcher,
    request: async () => response(200, `
      <html><head><title>Example Article</title></head><body>
      <nav>Navigation</nav><main><h1>Useful heading</h1>
      <p>This paragraph contains the useful article body for the reader.</p></main>
      </body></html>`),
  });
  assert.equal(page.title, 'Example Article');
  assert.match(page.content, /Useful heading/);
  assert.match(page.content, /useful article body/);
  assert.doesNotMatch(page.content, /Navigation/);
  assert.equal(page.url, 'https://example.com/article');
});

test('the web reader accepts the system proxy fake-IP range for public hostnames', async () => {
  const page = await readWebPage('https://example.com/', {
    lookup: async () => [{ address: '198.18.0.42', family: 4 }],
    createDispatcher: dispatcher,
    request: async () => response(200, '<html><body><main><p>Public page through the local proxy.</p></main></body></html>'),
  });
  assert.match(page.content, /Public page through the local proxy/);
  await assert.rejects(readWebPage('http://198.18.0.42/', {
    createDispatcher: dispatcher,
    request: async () => response(200, 'must not run'),
  }), /Private, local, and reserved/);
});

test('the web reader marks output truncation explicitly', async () => {
  const page = await readWebPage('https://example.com/long', {
    lookup: PUBLIC_DNS,
    createDispatcher: dispatcher,
    outputLimit: 120,
    request: async () => response(200, `<html><body><article><p>${'word '.repeat(100)}</p></article></body></html>`),
  });
  assert.equal(page.truncated, true);
  assert.equal(Array.from(page.content).length, 120);
  assert.match(page.content, /\[Content truncated at 120 characters\.\]$/);
});

test('the web reader rejects private addresses before a request and after redirects', async () => {
  let directRequests = 0;
  await assert.rejects(readWebPage('http://127.0.0.1/private', {
    request: async () => { directRequests += 1; },
    createDispatcher: dispatcher,
  }), /Private, local, and reserved/);
  assert.equal(directRequests, 0);

  let redirectRequests = 0;
  await assert.rejects(readWebPage('https://example.com/start', {
    lookup: PUBLIC_DNS,
    createDispatcher: dispatcher,
    request: async () => {
      redirectRequests += 1;
      return response(302, '', { location: 'http://127.0.0.1/private' });
    },
  }), /Private, local, and reserved/);
  assert.equal(redirectRequests, 1);
});

test('the web reader applies the same policy to mapped IPv4 and site-local IPv6', async () => {
  const forbidden = [
    'http://[::ffff:198.18.0.42]/',
    'http://[::ffff:c612:2a]/',
    'http://[fec0::1]/',
  ];
  for (const target of forbidden) {
    let directRequests = 0;
    await assert.rejects(readWebPage(target, {
      createDispatcher: dispatcher,
      request: async () => { directRequests += 1; return response(200, 'must not run'); },
    }), /Private, local, and reserved/);
    assert.equal(directRequests, 0);

    let redirectRequests = 0;
    await assert.rejects(readWebPage('https://example.com/start', {
      lookup: PUBLIC_DNS,
      createDispatcher: dispatcher,
      request: async () => {
        redirectRequests += 1;
        return redirectRequests === 1
          ? response(302, '', { location: target })
          : response(200, 'must not run');
      },
    }), /Private, local, and reserved/);
    assert.equal(redirectRequests, 1);
  }
});

test('the Kimi client sends the subscription search contract and maps sources', async () => {
  const token = 'fake-token-never-print';
  let call;
  const results = await searchKimi('latest package version', token, {
    timeoutSeconds: 7,
    limit: 3,
    request: async (url, options) => {
      call = { url, options };
      return {
        statusCode: 200,
        body: { json: async () => ({ search_results: [{
          title: 'Package', url: 'https://example.com/package',
          snippet: 'Version 9.1.0', date: '2026-09-27', ignored: true,
        }] }) },
      };
    },
  });
  assert.equal(call.url, 'https://api.kimi.com/coding/v1/search');
  assert.deepEqual(JSON.parse(call.options.body), {
    text_query: 'latest package version', limit: 3,
    enable_page_crawling: true, timeout_seconds: 7,
  });
  assert.equal(call.options.headers.authorization, `Bearer ${token}`);
  assert.equal(call.options.headers['user-agent'], 'mousecrew');
  assert.equal(Object.hasOwn(call.options.headers, 'x-msh-platform'), false);
  assert.equal(call.options.body.includes(token), false);
  assert.deepEqual(results, [{
    title: 'Package', url: 'https://example.com/package',
    snippet: 'Version 9.1.0', date: '2026-09-27',
  }]);
});

test('Kimi status and timeout failures are readable and never expose the token', async t => {
  // 产品那支超时是 unref 的：Node 22 见事件循环空了就把这条取消（Node 25 不会），这里自己占一个 ref 的计时器
  const keepAlive = setInterval(() => {}, 50);
  t.after(() => clearInterval(keepAlive));
  const token = 'fake-token-never-print';
  await assert.rejects(searchKimi('query', token, {
    request: async () => ({ statusCode: 401, body: {} }),
  }), error => error.message === 'Kimi search failed with status 401' && !error.message.includes(token));

  await assert.rejects(searchKimi('query', token, {
    timeoutSeconds: 0.01,
    request: async (_url, options) => new Promise((_resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new Error(`request used ${token}`)), { once: true });
    }),
  }), error => /timed out/.test(error.message) && !error.message.includes(token));
});

test('the Pi web adapter routes Kimi, Codex, and unsupported providers', async () => {
  const tools = new Map();
  const handlers = new Map();
  const token = 'fake-token-never-print';
  let searchCalls = 0;
  let kimiAuthReads = 0;
  let openAIAuthReads = 0;
  let openAIProviderAuthReads = 0;
  const pi = {
    registerTool(tool) { tools.set(tool.name, tool); },
    on(event, handler) { handlers.set(event, handler); },
  };
  webExtension(pi, {
    readWebPage: async () => ({
      title: 'Page', url: 'https://example.com/', content: 'Body', truncated: false,
    }),
    searchKimi: async (query, suppliedToken) => {
      searchCalls += 1;
      assert.equal(query, 'query');
      assert.equal(suppliedToken, token);
      return [{ title: 'Result', url: 'https://example.com/result', snippet: 'Summary', date: '' }];
    },
  });

  const kimi = await tools.get('search_web').execute('', { query: 'query' }, undefined, undefined, {
    model: { provider: 'kimi-coding' },
    modelRegistry: { getProviderAuth: async () => {
      kimiAuthReads += 1;
      return { auth: { headers: { Authorization: `Bearer ${token}` } } };
    } },
  });
  assert.match(kimi.content[0].text, /https:\/\/example\.com\/result/);
  assert.equal(kimi.content[0].text.includes(token), false);

  await tools.get('search_web').execute('', { query: 'query' }, undefined, undefined, {
    model: { provider: 'kimi-coding' },
    modelRegistry: { getProviderAuth: async () => {
      kimiAuthReads += 1;
      return { auth: { apiKey: token } };
    } },
  });
  assert.equal(searchCalls, 2);
  assert.equal(kimiAuthReads, 2, 'each Kimi search resolves request auth once');

  const openAISearch = await tools.get('search_web').execute('', { query: 'query' }, undefined, undefined, {
    model: { provider: 'openai' },
    modelRegistry: {
      isUsingOAuth() { openAIAuthReads += 1; return true; },
      getProviderAuth() { openAIProviderAuthReads += 1; throw new Error('must not resolve OpenAI auth'); },
    },
  });
  assert.match(openAISearch.content[0].text, /provider-side web search/);
  assert.equal(openAIProviderAuthReads, 0);

  const unsupported = await tools.get('search_web').execute('', { query: 'query' }, undefined, undefined, {
    model: { provider: 'anthropic' }, modelRegistry: {},
  });
  assert.match(unsupported.content[0].text, /does not include web search/);

  const hook = handlers.get('before_provider_request');
  const first = hook({ payload: { tools: [
    { type: 'function', name: 'read' },
    { type: 'function', name: 'search_web' },
  ] } }, {
    model: { provider: 'openai-codex' },
  });
  assert.equal(first.tools.some(tool => tool.name === 'search_web'), false);
  assert.deepEqual(first.tools.at(-1), { type: 'web_search', external_web_access: true });
  const second = hook({ payload: first }, { model: { provider: 'openai-codex' } });
  assert.equal(second, undefined);
  assert.equal(first.tools.filter(tool => tool.type === 'web_search').length, 1);

  const additional = hook({ payload: { input: [
    { role: 'user', content: 'hello' },
    { type: 'additional_tools', role: 'developer', tools: [
      { type: 'function', function: { name: 'fetch_url' } },
      { type: 'function', function: { name: 'search_web' } },
    ] },
  ] } }, { model: { provider: 'openai-codex' } });
  assert.equal(Object.hasOwn(additional, 'tools'), false);
  assert.deepEqual(additional.input[0], { role: 'user', content: 'hello' });
  assert.deepEqual(additional.input[1].tools, [
    { type: 'function', function: { name: 'fetch_url' } },
    { type: 'web_search', external_web_access: true },
  ]);
  assert.equal(hook({ payload: additional }, { model: { provider: 'openai-codex' } }), undefined);

  const openaiPayload = { tools: [
    { type: 'function', name: 'read' },
    { type: 'function', name: 'search_web' },
  ] };
  const oauthOpenAI = await hook({ payload: openaiPayload }, {
    model: { provider: 'openai' },
    modelRegistry: {
      isUsingOAuth() { openAIAuthReads += 1; return true; },
      getProviderAuth() { openAIProviderAuthReads += 1; throw new Error('must not resolve OpenAI auth'); },
    },
  });
  assert.deepEqual(oauthOpenAI.tools, [
    { type: 'function', name: 'read' },
    { type: 'web_search' },
  ]);
  const keyedOpenAI = await hook({ payload: openaiPayload }, {
    model: { provider: 'openai' },
    modelRegistry: {
      isUsingOAuth() { openAIAuthReads += 1; return false; },
      getProviderAuth() { openAIProviderAuthReads += 1; throw new Error('must not resolve OpenAI auth'); },
    },
  });
  assert.equal(keyedOpenAI, undefined, 'an OpenAI API-key window keeps the extension search tool');
  assert.equal(openAIAuthReads, 3);
  assert.equal(openAIProviderAuthReads, 0, 'OpenAI routing never resolves or refreshes OAuth');
});
