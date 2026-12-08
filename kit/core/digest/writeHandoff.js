const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const parseHandoffHeader = require('./parseHandoffHeader');

module.exports = function writeHandoff(directory, time, content) {
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new Error('Handoff writing requires a directory');
  }
  if (typeof time !== 'string') throw new Error('Handoff writing requires an RFC 3339 time');
  const timeParts = time.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/);
  if (!timeParts || Number.isNaN(Date.parse(time))) {
    throw new Error(`Invalid handoff time "${time}"`);
  }
  parseHandoffHeader(content);

  const filename = `handoff-${timeParts[1]}-${timeParts[2]}-${timeParts[3]}-${timeParts[4]}${timeParts[5]}.md`;
  const target = path.join(directory, filename);
  try {
    fs.mkdirSync(directory, { recursive: true });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to prepare handoff "${target}": ${reason}`);
  }

  const temporary = path.join(directory, `.${filename}.${crypto.randomUUID()}.tmp`);
  let operationError;
  let cleanupError;
  let linkAttempted = false;
  try {
    fs.writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    linkAttempted = true;
    fs.linkSync(temporary, target);
  } catch (error) {
    operationError = error;
  } finally {
    try {
      fs.unlinkSync(temporary);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') cleanupError = error;
    }
  }

  const cleanupReason = cleanupError
    ? `; temporary cleanup failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`
    : '';
  if (operationError) {
    if (linkAttempted && operationError.code === 'EEXIST') {
      throw new Error(`Handoff already exists: "${target}"${cleanupReason}`);
    }
    const reason = operationError instanceof Error ? operationError.message : String(operationError);
    throw new Error(`Unable to write handoff "${target}": ${reason}${cleanupReason}`);
  }
  if (cleanupError) {
    const reason = cleanupError instanceof Error ? cleanupError.message : String(cleanupError);
    throw new Error(`Handoff was published but temporary cleanup failed for "${target}": ${reason}`);
  }
  return target;
};
