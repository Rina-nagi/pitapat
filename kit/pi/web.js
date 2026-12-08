const readWebPage = require('../core/web/reader');
const searchKimi = require('../core/web/kimi-search-client');

const object = properties => ({ type: 'object', additionalProperties: false, properties });
const string = description => ({ type: 'string', description });

function textResult(text, isError = false) {
  return {
    content: [{ type: 'text', text }],
    details: { text },
    ...(isError ? { isError: true } : {}),
  };
}

function searchText(results) {
  if (results.length === 0) return 'No search results were found.';
  return results.map((result, index) => {
    const metadata = [result.date, result.url].filter(Boolean).join(' — ');
    return `${index + 1}. ${result.title || 'Untitled'}\n${metadata}\n${result.snippet}`.trim();
  }).join('\n\n');
}

function subscriptionToken(value) {
  const auth = value && value.auth;
  if (auth && typeof auth.apiKey === 'string' && auth.apiKey) return auth.apiKey;
  const headers = auth && auth.headers;
  if (!headers || typeof headers !== 'object') return null;
  const authorization = Object.entries(headers)
    .find(([name]) => name.toLowerCase() === 'authorization');
  if (!authorization || typeof authorization[1] !== 'string') return null;
  const match = authorization[1].match(/^Bearer\s+(.+)$/i);
  return match ? match[1] : null;
}

function withNativeWebSearch(tools, nativeTool) {
  const filtered = tools.filter(tool => !(
    tool && tool.type === 'function'
    && (tool.name === 'search_web' || (tool.function && tool.function.name === 'search_web'))
  ));
  if (filtered.length === tools.length
      && filtered.some(tool => tool && tool.type === 'web_search')) return null;
  return filtered.some(tool => tool && tool.type === 'web_search')
    ? filtered
    : [...filtered, nativeTool];
}

module.exports = function web(pi, deps = {}) {
  const readPage = deps.readWebPage || readWebPage;
  const kimiSearch = deps.searchKimi || searchKimi;
  pi.registerTool({
    name: 'fetch_url',
    label: 'Read Web Page',
    description: 'Fetch a public HTTP(S) page without login state or page scripts, extract its readable body, and return Markdown. For login-only or client-rendered pages, use another available browser tool.',
    parameters: {
      ...object({ url: string('Public HTTP or HTTPS URL to read') }),
      required: ['url'],
    },
    async execute(_id, params, signal) {
      try {
        const page = await readPage(params.url, { signal });
        const heading = page.title ? `# ${page.title}\n\n` : '';
        return textResult(`${heading}Source: ${page.url}\n\n${page.content}`);
      } catch (error) {
        return textResult(`Could not read the page: ${error.message}`, true);
      }
    },
  });

  pi.registerTool({
    name: 'search_web',
    label: 'Search Web',
    description: 'Search the web using the current model subscription. Kimi exposes results here; OpenAI subscription models use their provider-side web search tool.',
    parameters: {
      ...object({ query: string('Search query') }),
      required: ['query'],
    },
    async execute(_id, params, signal, _onUpdate, ctx) {
      const provider = ctx.model && ctx.model.provider;
      if (provider === 'openai-codex') {
        return textResult('This Codex model uses its provider-side web search tool directly.');
      }
      if (provider === 'openai' && ctx.modelRegistry.isUsingOAuth(ctx.model)) {
        return textResult('This OpenAI model uses its provider-side web search tool directly.');
      }
      if (provider !== 'kimi-coding') {
        return textResult('The current model subscription does not include web search.');
      }
      let token;
      try {
        const auth = await ctx.modelRegistry.getProviderAuth(provider);
        token = subscriptionToken(auth);
        if (!token) return textResult('Kimi search is unavailable because the subscription is not signed in.', true);
        return textResult(searchText(await kimiSearch(params.query, token, { signal })));
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        const message = token ? raw.replaceAll(token, '[redacted]') : raw;
        return textResult(`Could not search the web: ${message}`, true);
      }
    },
  });

  pi.on('before_provider_request', (event, ctx) => {
    const provider = ctx.model && ctx.model.provider;
    const nativeTool = provider === 'openai-codex'
      ? { type: 'web_search', external_web_access: true }
      : provider === 'openai' ? { type: 'web_search' } : null;
    if (!nativeTool) return undefined;
    const transform = () => {
      const payload = event.payload;
      if (!payload || typeof payload !== 'object') return undefined;
      if (Array.isArray(payload.tools)) {
        const tools = withNativeWebSearch(payload.tools, nativeTool);
        return tools ? { ...payload, tools } : undefined;
      }
      if (!Array.isArray(payload.input)) return undefined;
      const index = payload.input.findIndex(item => (
        item && item.type === 'additional_tools' && Array.isArray(item.tools)
      ));
      if (index < 0) return undefined;
      const tools = withNativeWebSearch(payload.input[index].tools, nativeTool);
      if (!tools) return undefined;
      return {
        ...payload,
        input: payload.input.map((item, itemIndex) => (
          itemIndex === index ? { ...item, tools } : item
        )),
      };
    };
    if (provider === 'openai-codex') return transform();
    return ctx.modelRegistry.isUsingOAuth(ctx.model) ? transform() : undefined;
  });
};
