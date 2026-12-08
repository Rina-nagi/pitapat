const fs = require('node:fs');
const path = require('node:path');
const BackgroundLedger = require('./ledger');

function unknownTask(logDirectory, id) {
  const head = `unknown background task ${id}: task ids are known only to the window process that started them, `
    + 'so after this window changed process (session switch, resume, restart) every earlier id is unknown here. '
    + 'That does not mean the command stopped, nor that it is still running.';
  if (!BackgroundLedger.isTaskId(id)) return new Error(head);
  const logPath = path.join(logDirectory, `${id}.log`);
  let stat;
  try {
    stat = fs.statSync(logPath);
  } catch {
    stat = null;
  }
  if (!stat?.isFile()) return new Error(`${head} The log directory has no log for this id.`);
  const seconds = Math.max(0, Math.round((Date.now() - stat.mtimeMs) / 1000));
  return new Error(`${head} Its log is ${logPath} (${stat.size} bytes, last modified `
    + `${stat.mtime.toISOString()}, ${seconds}s ago): read it, or check its process, before deciding.`);
}

module.exports = unknownTask;
