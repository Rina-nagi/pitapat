const fs = require('node:fs');
const path = require('node:path');

function disabled(reason) {
  return { enabled: false, ids: [], reason };
}

function invalid(reason) {
  return disabled(`home-wake.json ${reason}`);
}

function loadHomeWake(dataDir) {
  const file = path.join(dataDir, 'home-wake.json');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    return invalid('is unreadable or invalid JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return invalid('must be an object');
  }
  if (Object.keys(raw).some(key => !['dir', 'ids'].includes(key))) {
    return invalid('accepts only dir and ids');
  }
  if (typeof raw.dir !== 'string' || !raw.dir.trim() || raw.dir !== raw.dir.trim()
      || raw.dir.includes('\0') || raw.dir.startsWith('~')) {
    return invalid('dir must be an absolute path or relative to the data directory');
  }
  if (!Array.isArray(raw.ids) || !raw.ids.length
      || raw.ids.some(id => typeof id !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(id))
      || new Set(raw.ids).size !== raw.ids.length) {
    return invalid('ids must contain distinct English identity ids');
  }
  return {
    enabled: true,
    dir: path.resolve(dataDir, raw.dir),
    ids: [...raw.ids],
    stateFile: path.join(dataDir, 'home-wake-state.json'),
  };
}

module.exports = { loadHomeWake };
