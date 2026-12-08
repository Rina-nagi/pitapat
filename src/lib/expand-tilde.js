'use strict';

const os = require('node:os');
const path = require('node:path');

function expandTilde(value, homeDir = os.homedir()) {
  if (typeof value !== 'string') return value;
  if (value === '~') return homeDir;
  if (value.startsWith('~/')) return path.join(homeDir, value.slice(2));
  return value;
}

module.exports = expandTilde;
