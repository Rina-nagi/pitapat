const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const START_FAILURE_FILE = 'last-start-failure.json';
const START_FAILURE_MAX_BYTES = 8 * 1024;
const MESSAGE_LIMIT = 2_000;
const STACK_LIMIT = 6_000;

function failureFile(dataDir) {
  return path.join(dataDir, START_FAILURE_FILE);
}

function redactSecrets(value) {
  return String(value || '')
    .replace(/(Unexpected token [^,\r\n]+),[\s\S]*?(\bis not valid JSON\b)/gi,
      '$1, [configuration text redacted] $2')
    // A window token is 32 random bytes as base64url: 43 characters of [A-Za-z0-9_-],
    // standing alone. Requiring both cases keeps ordinary lowercase hyphen words out.
    // This runs before the shapes below: one of them matching part of a token would
    // leave the rest of it in the open.
    .replace(/(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]{43})(?![A-Za-z0-9_-])/g,
      (match, lead, candidate) => (/[A-Z]/.test(candidate) && /[a-z]/.test(candidate) ? `${lead}***` : match))
    .replace(/\bBearer\s+(?:\\?"[^"\r\n]*\\?"|\\?'[^'\r\n]*\\?'|\S+)/gi, 'Bearer ***')
    .replace(/(^|[^a-z0-9])sk-\S+/gi, '$1***')
    .replace(/([a-z0-9])sk-(?=[a-z0-9]{20,})[a-z0-9]+/gi, '$1***')
    .replace(/[0-9a-f]{32,}/gi, '***');
}

function clip(text, limit) {
  if (text.length <= limit) return text;
  let clipped = text.slice(0, limit);
  const last = clipped.charCodeAt(clipped.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) clipped = clipped.slice(0, -1);
  return clipped;
}

function packageVersion() {
  try {
    const file = path.join(__dirname, '..', '..', 'package.json');
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return typeof value.version === 'string' && value.version ? value.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

function serialized(record) {
  return `${JSON.stringify(record)}\n`;
}

function fitField(record, field) {
  let low = 0;
  let high = record[field].length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    const candidate = { ...record, [field]: clip(record[field], middle) };
    if (Buffer.byteLength(serialized(candidate)) <= START_FAILURE_MAX_BYTES) low = middle;
    else high = middle - 1;
  }
  record[field] = clip(record[field], low);
}

function failureRecord(error) {
  const message = redactSecrets(error?.message || error);
  const stack = redactSecrets(error?.stack || message);
  const record = {
    at: new Date().toISOString(),
    version: packageVersion(),
    code: redactSecrets(typeof error?.code === 'string' && error.code ? error.code : 'UNKNOWN'),
    message: clip(message, MESSAGE_LIMIT),
    stack: clip(stack, STACK_LIMIT),
  };
  if (Buffer.byteLength(serialized(record)) > START_FAILURE_MAX_BYTES) fitField(record, 'stack');
  if (Buffer.byteLength(serialized(record)) > START_FAILURE_MAX_BYTES) fitField(record, 'message');
  if (Buffer.byteLength(serialized(record)) > START_FAILURE_MAX_BYTES) fitField(record, 'code');
  return record;
}

function writeStartFailure(dataDir, error) {
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const file = failureFile(dataDir);
  const temporary = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temporary, serialized(failureRecord(error)), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
    fs.chmodSync(file, 0o600);
  } catch (writeError) {
    try { fs.unlinkSync(temporary); } catch {}
    throw writeError;
  }
  return file;
}

function removeStartFailure(dataDir) {
  try {
    fs.unlinkSync(failureFile(dataDir));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

module.exports = {
  START_FAILURE_FILE,
  START_FAILURE_MAX_BYTES,
  failureFile,
  redactSecrets,
  removeStartFailure,
  writeStartFailure,
};
