const fs = require('node:fs');
const path = require('node:path');
const claudeProjectDirectory = require('./claudeProjectDirectory');
const withDeadline = require('./withDeadline');

module.exports = async function decodeClaudeProjectDirectory(name, {
  deadline = Infinity, now = Date.now, onError = () => {},
} = {}) {
  if (typeof name !== 'string' || !name) return null;
  const found = [];
  const windows = process.platform === 'win32';

  // A Windows name keeps the drive letter and every segment's case, and the same
  // directory can be written in either; POSIX compares byte for byte.
  const same = (encoded, requested) => (windows
    ? encoded.toLowerCase() === requested.toLowerCase() : encoded === requested);
  const under = (requested, encoded) => (windows
    ? requested.toLowerCase().startsWith(`${encoded.toLowerCase()}-`)
    : requested.startsWith(`${encoded}-`));

  async function walk(directory) {
    const encoded = claudeProjectDirectory(directory);
    if (same(encoded, name)) {
      found.push(directory);
      return;
    }
    let entries;
    try {
      entries = await withDeadline(() => fs.promises.readdir(directory), { deadline, now });
    } catch (error) {
      if (error.code === 'source_timeout') throw error;
      if (error.code !== 'ENOENT') onError(error.code || 'UNKNOWN');
      return;
    }
    for (const entry of entries) {
      const next = path.join(directory, entry);
      const encoded = claudeProjectDirectory(next);
      if (!same(encoded, name) && !under(name, encoded)) continue;
      try {
        const stat = await withDeadline(() => fs.promises.stat(next), { deadline, now });
        if (stat.isDirectory()) await walk(next);
      } catch (error) {
        if (error.code === 'source_timeout') throw error;
        if (error.code !== 'ENOENT') onError(error.code || 'UNKNOWN');
      }
    }
  }

  if (!windows) {
    await walk(path.parse(path.resolve('/')).root);
    return found;
  }
  // The name starts with the drive the project lives on, whatever drive the
  // backend itself runs from. A share (`--server-share-...`) names no local
  // drive and stays out of reach.
  const drive = /^([A-Za-z])--/.exec(name);
  if (!drive) return found;
  const root = `${drive[1].toUpperCase()}:${path.sep}`;
  // A name that is exactly a drive root matches the root before the walk reads
  // anything, so a drive that is not there has to be checked here.
  let stat;
  try {
    stat = await withDeadline(() => fs.promises.stat(root), { deadline, now });
  } catch (error) {
    if (error.code === 'source_timeout') throw error;
    if (error.code !== 'ENOENT') onError(error.code || 'UNKNOWN');
    return found;
  }
  if (stat.isDirectory()) await walk(root);
  return found;
};
