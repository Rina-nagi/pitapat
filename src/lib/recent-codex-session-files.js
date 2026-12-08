const fs = require('node:fs');
const path = require('node:path');
const withDeadline = require('../../kit/import/withDeadline');

module.exports = async function recentCodexSessionFiles(home, { limit, deadline, now, onError }) {
  const files = [];
  async function visit(directory, depth) {
    let entries;
    try {
      entries = await withDeadline(
        () => fs.promises.readdir(directory, { withFileTypes: true }), { deadline, now },
      );
    } catch (error) {
      if (error.code === 'source_timeout') throw error;
      if (error.code !== 'ENOENT') onError(error.code || 'UNKNOWN');
      return;
    }
    entries.sort((left, right) => right.name.localeCompare(left.name));
    for (const entry of entries) {
      if (files.length >= limit) return;
      if (now() >= deadline) {
        const error = new Error('project discovery source timed out');
        error.code = 'source_timeout';
        throw error;
      }
      const file = path.join(directory, entry.name);
      if (depth < 3) {
        if (entry.isDirectory()) await visit(file, depth + 1);
      } else if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) files.push(file);
    }
  }
  await visit(path.join(home, 'sessions'), 0);
  return files;
};
