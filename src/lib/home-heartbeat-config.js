const fs = require('node:fs');
const path = require('node:path');
const HomeHeartbeat = require('./HomeHeartbeat');

const CONDITIONS = new Set(['周日', '深夜', '清晨']);

function disabled(reason) {
  return { enabled: false, schedule: {}, reason };
}

function invalid(reason) {
  return disabled(`home-heartbeat.json ${reason}`);
}

function templateError(reason) {
  const error = new Error(reason);
  error.code = 'home_heartbeat_template_invalid';
  return error;
}

function validateTemplate(text) {
  const normalized = text.replace(/\r\n?/g, '\n');
  for (const [index, line] of normalized.split('\n').entries()) {
    const lineNumber = index + 1;
    const condition = line.match(/^\[([^\]]+)\]/);
    if (condition && !CONDITIONS.has(condition[1])) {
      throw templateError(`template line ${lineNumber} has an invalid condition`);
    }
    for (const match of line.matchAll(/\{([^{}]+)\}/g)) {
      try { HomeHeartbeat.parsePlaceholder(match[1]); }
      catch { throw templateError(`template line ${lineNumber} has an invalid placeholder`); }
    }
    const withoutPlaceholders = line.replace(/\{[^{}]+\}/g, '');
    if (/[{}]/.test(withoutPlaceholders)) {
      throw templateError(`template line ${lineNumber} has a malformed placeholder`);
    }
  }
  return normalized;
}

function loadHomeHeartbeat(dataDir) {
  const file = path.join(dataDir, 'home-heartbeat.json');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') return null;
    return invalid('is unreadable or invalid JSON');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)
      || Object.keys(raw).some(key => !['schedule', 'template'].includes(key))) {
    return invalid('accepts only schedule and template');
  }
  if (!raw.schedule || typeof raw.schedule !== 'object' || Array.isArray(raw.schedule)) {
    return invalid('schedule must map identity ids to hour arrays');
  }
  const schedule = {};
  for (const [id, hours] of Object.entries(raw.schedule)) {
    if (!/^[a-z][a-z0-9_-]{0,63}$/.test(id)
        || !Array.isArray(hours)
        || hours.some(hour => !Number.isInteger(hour) || hour < 0 || hour > 23)
        || new Set(hours).size !== hours.length) {
      return invalid('schedule must map English ids to distinct integer hours from 0 to 23');
    }
    schedule[id] = [...hours].sort((a, b) => a - b);
  }
  if (typeof raw.template !== 'string' || !raw.template.trim() || /[\0\r\n]/.test(raw.template)) {
    return invalid('template must be a non-empty file path');
  }
  const templatePath = path.resolve(dataDir, raw.template);
  let template;
  try { template = validateTemplate(fs.readFileSync(templatePath, 'utf8')); }
  catch (error) {
    if (error.code === 'home_heartbeat_template_invalid') return invalid(error.message);
    return invalid('template file is unreadable or invalid');
  }
  return {
    enabled: true,
    schedule,
    template,
    templatePath,
    stateFile: path.join(dataDir, 'home-heartbeat-state.json'),
  };
}

module.exports = { loadHomeHeartbeat, validateTemplate };
