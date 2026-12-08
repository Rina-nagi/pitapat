const MODES = new Set(['file', 'latest', 'command']);
const COMMON_KEYS = new Set(['name', 'mode', 'maxBytes']);
const FILE_KEYS = new Set([...COMMON_KEYS, 'path']);
const COMMAND_KEYS = new Set([...COMMON_KEYS, 'command', 'timeoutMs']);

module.exports = function validateWakeItems(items, { allowEmpty = true, label = 'wakeItems' } = {}) {
  if (!Array.isArray(items)) return [`${label} must be an array`];
  if (!items.length && !allowEmpty) return [`${label} requires at least one item`];

  const errors = [];
  for (const [index, item] of items.entries()) {
    const at = `${label}[${index}]`;
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      errors.push(`${at} must be an object`);
      continue;
    }
    if (typeof item.name !== 'string' || !item.name.trim()) {
      errors.push(`${at}.name must be a non-empty string`);
    }
    if (!MODES.has(item.mode)) {
      errors.push(`${at}.mode must be "file", "latest", or "command"`);
    }
    if (!Number.isInteger(item.maxBytes) || item.maxBytes <= 0) {
      errors.push(`${at}.maxBytes must be a positive integer`);
    }

    const allowed = item.mode === 'command' ? COMMAND_KEYS : FILE_KEYS;
    for (const key of Object.keys(item)) {
      if (!allowed.has(key)) errors.push(`${at}.${key} is not supported for mode "${item.mode}"`);
    }
    if (item.mode === 'file' || item.mode === 'latest') {
      if (typeof item.path !== 'string' || !item.path.trim()) {
        errors.push(`${at}.path must be a non-empty string`);
      }
    } else if (item.mode === 'command') {
      if (!Array.isArray(item.command) || !item.command.length
          || typeof item.command[0] !== 'string' || !item.command[0].trim()
          || item.command.some(value => typeof value !== 'string' || value.includes('\0'))) {
        errors.push(`${at}.command must start with a non-empty executable and contain only strings without NUL bytes`);
      }
      if (!Number.isInteger(item.timeoutMs) || item.timeoutMs <= 0) {
        errors.push(`${at}.timeoutMs must be a positive integer`);
      }
    }
  }
  return errors;
};
