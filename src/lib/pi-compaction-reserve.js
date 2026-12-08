const path = require('node:path');
const { packageDirectoryForCommand } = require('./PiPackage');

function readReserveTokens(cfg, deps) {
  const piEnv = { ...process.env, ...(cfg.pi?.env || {}) };
  const directory = (deps.packageDirectoryForCommand || packageDirectoryForCommand)(
    cfg.pi?.command, piEnv.PATH, deps.fs, cfg.workDir,
  );
  const loadPiModule = deps.loadPiModule
    || (root => require(path.join(root, 'dist', 'index.js')));
  const reserveTokens = loadPiModule(directory)?.DEFAULT_COMPACTION_SETTINGS?.reserveTokens;
  if (!Number.isFinite(reserveTokens) || reserveTokens < 0) throw new Error('invalid reserveTokens');
  return reserveTokens;
}

module.exports = { readReserveTokens };