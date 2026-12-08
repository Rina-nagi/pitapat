'use strict';

const os = require('node:os');
const path = require('node:path');
const { mergeWindowEnvironment, windowEnvironmentValue } = require('../window-env');

function acpHome(cfg) {
  const env = mergeWindowEnvironment(process.env, cfg.env, cfg.acp.env);
  const home = windowEnvironmentValue(env, process.platform === 'win32' ? 'USERPROFILE' : 'HOME');
  return path.resolve(cfg.workDir, home ?? os.homedir());
}

module.exports = acpHome;
