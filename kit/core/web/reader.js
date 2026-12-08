const { Agent, request } = require('undici');
const documentToMarkdown = require('./document-to-markdown');
const resolvePublicUrl = require('./public-url-policy');

const BODY_LIMIT = 2 * 1024 * 1024;
const OUTPUT_LIMIT = 50_000;
const REDIRECT_LIMIT = 5;

function pinnedLookup(addresses) {
  return (_hostname, options, callback) => {
    const family = typeof options === 'number' ? options : options.family;
    const candidates = family
      ? addresses.filter(address => address.family === family)
      : addresses;
    const selected = candidates.length ? candidates : addresses;
    if (options && options.all) callback(null, selected);
    else callback(null, selected[0].address, selected[0].family);
  };
}

async function discard(body) {
  if (!body) return;
  if (typeof body.dump === 'function') await body.dump();
  else for await (const _chunk of body) { /* drain redirect response */ }
}

async function readBody(body, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of body) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > limit) {
      if (typeof body.destroy === 'function') body.destroy();
      throw new Error(`Page response exceeds ${limit} bytes`);
    }
    chunks.push(buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function truncate(content, limit) {
  const characters = Array.from(content);
  if (characters.length <= limit) return { content, truncated: false };
  const marker = `\n\n[Content truncated at ${limit} characters.]`;
  return {
    content: `${characters.slice(0, limit - Array.from(marker).length).join('')}${marker}`,
    truncated: true,
  };
}

module.exports = async function readWebPage(value, options = {}) {
  const requestPage = options.request || request;
  const createDispatcher = options.createDispatcher || (addresses => new Agent({
    connect: { lookup: pinnedLookup(addresses) },
  }));
  const bodyLimit = options.bodyLimit || BODY_LIMIT;
  const outputLimit = options.outputLimit || OUTPUT_LIMIT;
  let current = value;

  for (let redirects = 0; redirects <= REDIRECT_LIMIT; redirects += 1) {
    const { url, addresses } = await resolvePublicUrl(current, options.lookup);
    const dispatcher = createDispatcher(addresses);
    let response;
    try {
      response = await requestPage(url, {
        method: 'GET',
        headers: {
          accept: 'text/html, text/plain;q=0.9',
          'user-agent': 'mousecrew/0.2 webpage reader',
        },
        maxRedirections: 0,
        signal: options.signal,
        dispatcher,
      });
      const status = response.statusCode;
      if ([301, 302, 303, 307, 308].includes(status)) {
        const location = response.headers && response.headers.location;
        await discard(response.body);
        if (!location) throw new Error(`Page redirect (${status}) did not include a location`);
        if (redirects === REDIRECT_LIMIT) throw new Error('Page redirected too many times');
        current = new URL(location, url).href;
        continue;
      }
      if (status < 200 || status >= 300) {
        await discard(response.body);
        throw new Error(`Page request failed with status ${status}`);
      }
      const raw = await readBody(response.body, bodyLimit);
      const contentType = String((response.headers && response.headers['content-type']) || '').toLowerCase();
      const page = contentType.includes('text/plain')
        ? { title: '', markdown: raw.trim() }
        : documentToMarkdown(raw);
      const output = truncate(page.markdown, outputLimit);
      return { url: url.href, title: page.title, ...output };
    } finally {
      if (dispatcher && typeof dispatcher.close === 'function') await dispatcher.close();
    }
  }
  throw new Error('Page redirected too many times');
};
