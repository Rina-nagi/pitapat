'use strict';

const path = require('node:path');
const createRunner = require('./runners');
const dmLivesAtHome = require('./dm-lives-at-home');
const { windowChildEnvironment, windowEnvironmentValue } = require('./window-env');
const { shellEnvironmentFor, buildShellEnvironment } = require('./runners/shell-environments');

function childEnvironment(env) {
  const child = windowChildEnvironment(this.cfg, env);
  if (!this._processAccess) return child;
  delete child.MOUSECREW_CONFIG;
  child.MOUSECREW_TOKEN = this._processAccess.token;
  const endpoint = this.cfg.crewMcp || this.cfg.todoMcp || this.cfg.browserMcp;
  if (endpoint && endpoint.url) child.MOUSECREW_URL = new URL(endpoint.url).origin;
  return child;
}

function spawnEnvironment(env) {
  const child = childEnvironment.call(this, env);
  this.scopedTokens?.bindProcessEnvironment(this._processAccess?.token, child);
  return child;
}

function shellEnvironment() {
  return buildShellEnvironment(this.cfg);
}

function recallEnvironment(nextClaudeSessionId) {
  const commandDirectory = path.resolve(__dirname, '../../bin');
  const script = path.join(commandDirectory, 'mousecrew-recall.js');
  const windowPath = windowEnvironmentValue(windowChildEnvironment(
    this.cfg, shellEnvironmentFor(this.cfg),
  ), 'PATH') || '';
  const ordered = [...this.sessions]
    .filter(entry => entry && createRunner.capabilitiesFor(entry.runner).sessionFile)
    .sort((left, right) => Date.parse(right.lastActiveAt) - Date.parse(left.lastActiveAt));
  const grouped = Map.groupBy(ordered, entry => entry.runner);
  if (createRunner.capabilitiesFor(this.cfg.runner).sessionFile && !grouped.has(this.cfg.runner)) {
    grouped.set(this.cfg.runner, []);
  }
  const records = createRunner.runnerNames()
    .filter(name => grouped.has(name))
    .map(name => createRunner.recallRecordFor(name, this.cfg, grouped.get(name), nextClaudeSessionId));

  const environment = {
    PATH: windowPath ? `${commandDirectory}${path.delimiter}${windowPath}` : commandDirectory,
    MOUSECREW_RECALL_RUNTIME: process.execPath,
    MOUSECREW_RECALL_SCRIPT: script,
    MOUSECREW_RECALL_RECORDS: JSON.stringify(records),
  };
  if (dmLivesAtHome(this.homeKind, this.cfg)) environment.MOUSECREW_RECALL_HOME = '1';
  return environment;
}

module.exports = { childEnvironment, spawnEnvironment, shellEnvironment, recallEnvironment };
