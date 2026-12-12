'use strict';

const { scrubSecrets } = require('./memory-vector-key');

function failureReason({ error, transport, timedOut = false, secrets = [] } = {}) {
  let reason;
  if (timedOut) reason = '10 秒没回';
  else if (error?.code === 'ENOENT' || transport?.spawnError?.code === 'ENOENT'
    || transport?.exitCode === 127 || /command not found|not recognized as an internal|找不到/.test(transport?.stderr || '')) {
    reason = '启动命令找不到';
  } else if (/\b401\b/.test(error?.message || '')) reason = '对方回 401';
  else if (/\b403\b/.test(error?.message || '')) reason = '对方回 403';
  else if (/\b404\b/.test(error?.message || '')) reason = '对方回 404';
  else if (/ECONNREFUSED/.test(error?.message || '')) reason = '连不上：对方拒绝连接';
  else if (/certificate|self[- ]signed/i.test(error?.message || '')) reason = '连不上：证书不受信';
  else if (transport?.stderr?.trim()) reason = `起不来：${transport.stderr.trim().split(/\r?\n/).at(-1)}`;
  else reason = `起不来：${error?.message || '连不上'}`;
  return scrubSecrets(reason, secrets).slice(0, 300);
}

function rpcError(error, secrets) {
  const clean = scrubSecrets({ message: error.message, data: error.data }, secrets);
  return Object.assign(new Error(clean.message), { code: error.code, data: clean.data });
}

module.exports = failureReason;
module.exports.rpcError = rpcError;