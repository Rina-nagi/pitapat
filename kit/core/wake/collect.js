const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { TextDecoder } = require('node:util');
const validateWakeItems = require('./validate');

function decodeResult(item, bytes, sourcePath) {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const text = decoder.decode(bytes);
  if (bytes.length <= item.maxBytes) {
    return { name: item.name, status: 'ok', ...(sourcePath ? { path: sourcePath } : {}), text };
  }

  let includedBytes = item.maxBytes;
  let truncatedText;
  while (includedBytes > 0) {
    try {
      truncatedText = decoder.decode(bytes.subarray(0, includedBytes));
      break;
    } catch {
      includedBytes -= 1;
    }
  }
  return {
    name: item.name,
    status: 'truncated',
    ...(sourcePath ? { path: sourcePath } : {}),
    text: truncatedText || '',
    originalBytes: bytes.length,
    includedBytes,
  };
}

function collectCommand(item) {
  const result = spawnSync(item.command[0], item.command.slice(1), {
    encoding: null,
    shell: false,
    timeout: item.timeoutMs,
    maxBuffer: item.maxBytes + 1,
  });
  if (result.error && result.error.code === 'ETIMEDOUT') {
    return { name: item.name, status: 'error', reason: `Command timed out after ${item.timeoutMs} ms` };
  }
  if (result.error && result.error.code !== 'ENOBUFS') {
    return { name: item.name, status: 'error', reason: `Command failed to start: ${result.error.message}` };
  }
  if (result.status !== 0 && result.error?.code !== 'ENOBUFS') {
    return { name: item.name, status: 'error', reason: `Command exited with code ${result.status}` };
  }
  const bytes = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.alloc(0);
  if (!bytes.length) {
    return { name: item.name, status: 'error', reason: 'Command produced no stdout' };
  }
  return decodeResult(item, bytes);
}

module.exports = function collect(items) {
  const errors = validateWakeItems(items, { allowEmpty: false, label: 'Wake collection' });
  if (errors.length) throw new Error(errors.join('; '));

  return items.map((item) => {
    let sourcePath = item.path;
    try {
      if (item.mode === 'command') return collectCommand(item);

      if (item.mode === 'latest') {
        const candidates = fs.readdirSync(item.path, { withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => {
            const candidatePath = path.join(item.path, entry.name);
            return { path: candidatePath, name: entry.name, mtimeMs: fs.statSync(candidatePath).mtimeMs };
          })
          .sort((left, right) => right.mtimeMs - left.mtimeMs || left.name.localeCompare(right.name));
        if (candidates.length === 0) {
          return {
            name: item.name,
            status: 'missing',
            reason: `No files found in directory "${item.path}"`,
          };
        }
        sourcePath = candidates[0].path;
      }

      const bytes = fs.readFileSync(sourcePath);
      return decodeResult(item, bytes, sourcePath);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        return {
          name: item.name,
          status: 'missing',
          reason: `Path does not exist: "${sourcePath}"`,
        };
      }
      const reason = error instanceof Error ? error.message : String(error);
      return {
        name: item.name,
        status: 'error',
        ...(sourcePath ? { path: sourcePath } : {}),
        reason,
      };
    }
  });
};
