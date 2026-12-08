const { redactSecrets } = require('./start-failure');

const MESSAGE = {
  bad_request: '这个请求后台读不了。',
  internal_error: '后台这一下没做成，详细原因记在日志里。',
};

function statusOf(error) {
  for (const value of [error?.status, error?.statusCode]) {
    if (typeof value === 'number' && value >= 400 && value < 600) return value;
  }
  return 500;
}

function routeName(req) {
  const pattern = req.route && typeof req.route.path === 'string' ? req.route.path : null;
  return redactSecrets(pattern ? `${req.baseUrl || ''}${pattern}` : String(req.path || ''));
}

function createErrorFallback({ logbook, tooLargeMessage }) {
  return function errorFallback(err, req, res, next) {
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'invalid JSON' });
    if (err && err.type === 'entity.too.large') return res.status(400).json({ error: tooLargeMessage });
    const status = statusOf(err);
    const code = status < 500 ? 'bad_request' : 'internal_error';
    const stack = redactSecrets(err && err.stack ? err.stack : String(err)).replace(/\r?\n/g, ' · ');
    const text = `${req.method} ${routeName(req)} · ${code} · ${stack}`;
    try {
      logbook.append({ level: 'error', kind: 'request-error', text });
    } catch { /* a log write that fails must not hand the response back to the default HTML handler */ }
    if (res.headersSent) {
      req.socket?.destroy();
      return undefined;
    }
    return res.status(status).json({ error: MESSAGE[code], code });
  };
}

module.exports = createErrorFallback;