// shutdown-request.js — 「请后台收尾」：让起它的那一方叫后台自己把收尾跑完。
//
// Windows 上的 kill 是直接结束，对面一行都不跑：窗口、后台任务全成孤儿，库没关，
// server.json 留着，退出码也不是 0。所以 Windows 上停后台先走这条门（一条带后台
// 令牌的本地请求），后台自己把挂在 SIGINT/SIGTERM 上的那套收尾跑完再退 0；Mac /
// Linux 不装这条门，照旧只有信号。

const { readTokenFile, tokenMatches, parseBearer } = require('./require-token');

const SHUTDOWN_PATH = '/api/server/shutdown';
const REQUEST_TIMEOUT_MS = 2000;

// 门只认后台自己的令牌：scoped（副窗的 crew 令牌）、手机钥匙、设备钥匙都叫不动它。
// readToken 只给测试注入，和 createRequireToken 的 loadToken 同一个先例。
function installShutdownRoute(app, { config, logbook, shutdown, readToken }) {
  const loadToken = readToken || (() => readTokenFile(config.tokenFile));
  app.post(SHUTDOWN_PATH, (req, res) => {
    let expected;
    try { expected = loadToken(); } catch { expected = null; }
    if (!tokenMatches(parseBearer(req.headers && req.headers.authorization), expected)) {
      logbook?.append({ level: 'warn', kind: 'auth', text: '401 shutdown request refused' });
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    // 先答完再收：收尾那一下会把这根连接关掉，答得晚了叫人的一方只看到连接断了。
    res.status(202).json({ ok: true, shuttingDown: true });
    setImmediate(shutdown);
  });
}

async function requestShutdown({ baseUrl, token, timeoutMs = REQUEST_TIMEOUT_MS }) {
  try {
    const response = await fetch(`${baseUrl}${SHUTDOWN_PATH}`, {
      method: 'POST',
      // 别让这根连接挂在后台的 keep-alive 里：server.close() 要等它，收尾就慢一截。
      headers: { Authorization: `Bearer ${token}`, Connection: 'close' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    return response.ok;
  } catch {
    return false;
  }
}

// 「已经在收尾」只由后台自己记：进收尾那一下记上、不清，后来的直接返回 false。
function runOnce(fn) {
  let begun = false;
  return (...args) => {
    if (begun) return false;
    begun = true;
    return fn(...args);
  };
}

module.exports = { REQUEST_TIMEOUT_MS, SHUTDOWN_PATH, installShutdownRoute, requestShutdown, runOnce };