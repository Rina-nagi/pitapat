const MAX_BYTES = 8 * 1024;
const LOG_LINES = 60;

function redact(value) {
  return String(value || '')
    .replace(/(Unexpected token [^,\r\n]+),[\s\S]*?(\bis not valid JSON\b)/gi,
      '$1, [configuration text redacted] $2')
    .replace(/\bBearer\s+(?:\\?"[^"\r\n]*\\?"|\\?'[^'\r\n]*\\?'|\S+)/gi, 'Bearer ***')
    .replace(/(^|[^a-z0-9])sk-\S+/gi, '$1***')
    .replace(/([a-z0-9])sk-(?=[a-z0-9]{20,})[a-z0-9]+/gi, '$1***')
    .replace(/[0-9a-f]{32,}/gi, '***');
}

function classify(text) {
  const source = String(text || '');
  // A damaged database says 「库坏了」 first: its sentence carries the backup path,
  // and a path can hold .config / JSON / EACCES without meaning anything else.
  if (/库坏了/.test(source)) return 'db_corrupt';
  // 后台自己拒起的那两种：这台已经有后台在跑（别的后台版、或者另一个桌面 App 的后台）。
  if (/这台电脑上已经有后台在跑/.test(source)) return 'server_active';
  if (/EADDRINUSE/i.test(source)) return 'port_in_use';
  if (/project config is invalid/i.test(source)
      || (/SyntaxError/i.test(source) && /\.json|\bJSON\b/i.test(source))
      || /startup refused:[\s\S]*(?:\bconfig\b|agents\.json|home-bridge\.json|\bJSON\b)/i.test(source)) return 'config_invalid';
  if (/SQLITE_BUSY|SQLITE_LOCKED|database (?:table )?is locked/i.test(source)) return 'db_locked';
  if (/SQLITE_CORRUPT|SQLITE_NOTADB|malformed|file is not a database/i.test(source)) return 'db_corrupt';
  if (/NODE_MODULE_VERSION|ERR_DLOPEN_FAILED/i.test(source)) return 'native_module_mismatch';
  if (/MODULE_NOT_FOUND|Cannot find module/i.test(source)) return 'missing_dependency';
  if (/EACCES|EPERM/i.test(source)) return 'permission_denied';
  if (/ENOSPC/i.test(source)) return 'disk_full';
  return 'unknown';
}

// 这一类对着干没用：牌子上的那个后台还在跑，再起几回也是同一下降。
const PERMANENT = new Set(['server_active']);

function isPermanent(kind) {
  return PERMANENT.has(kind);
}

function unavailable() {
  return { unavailable: true };
}

function startFailure(source) {
  if (Buffer.byteLength(String(source || '')) > MAX_BYTES) return unavailable();
  let value;
  try {
    value = JSON.parse(source);
  } catch {
    return unavailable();
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || typeof value.at !== 'string' || !value.at
      || typeof value.version !== 'string' || !value.version
      || typeof value.code !== 'string' || !value.code
      || typeof value.message !== 'string'
      || typeof value.stack !== 'string') return unavailable();
  return {
    at: value.at,
    version: value.version,
    kind: classify(`${value.code}\n${value.stack}\nstartup refused: ${value.message}`),
    code: redact(value.code),
    message: redact(value.message),
  };
}

startFailure.classify = classify;
startFailure.isPermanent = isPermanent;
startFailure.redact = redact;
startFailure.MAX_BYTES = MAX_BYTES;
startFailure.LOG_LINES = LOG_LINES;

module.exports = startFailure;
