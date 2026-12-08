const fs = require('node:fs');
const path = require('node:path');
const withDeadline = require('./withDeadline');

function checkDeadline(deadline, now) {
  if (now() < deadline) return;
  const error = new Error('project discovery source timed out');
  error.code = 'source_timeout';
  throw error;
}

function *sessionFiles(codexHome, { deadline, now, onError }) {
  let directories = [path.join(codexHome, 'sessions')];
  for (let depth = 0; depth < 3; depth += 1) {
    const children = [];
    for (const directory of directories) {
      checkDeadline(deadline, now);
      const { entries, error } = yield directory;
      if (error) {
        if (error.code !== 'ENOENT') onError(error.code || 'UNKNOWN');
        continue;
      }
      for (const entry of entries) {
        checkDeadline(deadline, now);
        if (entry.isDirectory()) children.push(path.join(directory, entry.name));
      }
    }
    directories = children;
  }

  const files = [];
  for (const directory of directories) {
    checkDeadline(deadline, now);
    const { entries, error } = yield directory;
    if (error) {
      if (error.code !== 'ENOENT') onError(error.code || 'UNKNOWN');
      continue;
    }
    for (const entry of entries) {
      checkDeadline(deadline, now);
      if (entry.isFile() && /^rollout-.*\.jsonl$/.test(entry.name)) {
        files.push(path.join(directory, entry.name));
      }
    }
  }
  return files.sort();
}

function options(value = {}) {
  return {
    deadline: value.deadline ?? Infinity,
    now: value.now || Date.now,
    onError: value.onError || (() => {}),
  };
}

function listCodexSessionFiles(codexHome, value) {
  const iterator = sessionFiles(codexHome, options(value));
  let step = iterator.next();
  while (!step.done) {
    let result;
    try {
      result = { entries: fs.readdirSync(step.value, { withFileTypes: true }) };
    } catch (error) {
      result = { error };
    }
    step = iterator.next(result);
  }
  return step.value;
}

listCodexSessionFiles.async = async function listCodexSessionFilesAsync(codexHome, value) {
  const settings = options(value);
  const iterator = sessionFiles(codexHome, settings);
  let step = iterator.next();
  while (!step.done) {
    let result;
    try {
      result = {
        entries: await withDeadline(
          () => fs.promises.readdir(step.value, { withFileTypes: true }),
          settings,
        ),
      };
    } catch (error) {
      if (error.code === 'source_timeout') throw error;
      result = { error };
    }
    step = iterator.next(result);
  }
  return step.value;
};

module.exports = listCodexSessionFiles;
