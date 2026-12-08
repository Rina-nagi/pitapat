const { request } = require('undici');

const SEARCH_URL = 'https://api.kimi.com/coding/v1/search';

function safeMessage(error, token) {
  const message = error instanceof Error ? error.message : String(error);
  return token ? message.replaceAll(token, '[redacted]') : message;
}

module.exports = async function searchKimi(query, token, options = {}) {
  const timeoutSeconds = options.timeoutSeconds || 20;
  const timeout = AbortSignal.timeout(timeoutSeconds * 1000);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  try {
    const response = await (options.request || request)(SEARCH_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'user-agent': 'mousecrew',
      },
      body: JSON.stringify({
        text_query: query,
        limit: options.limit || 8,
        enable_page_crawling: true,
        timeout_seconds: timeoutSeconds,
      }),
      signal,
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      if (response.body && typeof response.body.dump === 'function') await response.body.dump();
      throw new Error(`Kimi search failed with status ${response.statusCode}`);
    }
    const payload = await response.body.json();
    if (!payload || !Array.isArray(payload.search_results)) {
      throw new Error('Kimi search returned an invalid response');
    }
    return payload.search_results.map(item => ({
      title: typeof item.title === 'string' ? item.title : '',
      url: typeof item.url === 'string' ? item.url : '',
      snippet: typeof item.snippet === 'string'
        ? item.snippet
        : (typeof item.content === 'string' ? item.content : ''),
      date: typeof item.date === 'string' ? item.date : '',
    }));
  } catch (error) {
    if (signal.aborted && !(options.signal && options.signal.aborted)) {
      throw new Error(`Kimi search timed out after ${timeoutSeconds} seconds`);
    }
    throw new Error(safeMessage(error, token));
  }
};
