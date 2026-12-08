const fs = require('node:fs');
const path = require('node:path');
const { hasManifest } = require('./claude-account-inherit');

class ClaudeAccountStore {
  constructor({ claudeAccountsDir, accountIdFactory, claude }) {
    this.claudeAccountsDir = claudeAccountsDir ? path.resolve(claudeAccountsDir) : null;
    this.accountIdFactory = accountIdFactory;
    this.claude = claude;
  }

  _ensureClaudeAccountsDir() {
    if (!this.claudeAccountsDir) throw new TypeError('Claude account storage is unavailable');
    fs.mkdirSync(this.claudeAccountsDir, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(this.claudeAccountsDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new TypeError('Claude account storage is unavailable');
    }
    fs.chmodSync(this.claudeAccountsDir, 0o700);
  }

  _accountDirectory(id) {
    if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(id)) {
      throw new TypeError('Unknown Claude account');
    }
    this._ensureClaudeAccountsDir();
    const directory = path.join(this.claudeAccountsDir, id);
    if (path.dirname(directory) !== this.claudeAccountsDir) throw new TypeError('Unknown Claude account');
    let stat;
    try { stat = fs.lstatSync(directory); } catch (error) {
      if (error.code === 'ENOENT') throw new TypeError('Unknown Claude account');
      throw error;
    }
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new TypeError('Unknown Claude account');
    fs.chmodSync(directory, 0o700);
    return directory;
  }

  _newClaudeAccount() {
    this._ensureClaudeAccountsDir();
    let id;
    let directory;
    do {
      id = `account-${this.accountIdFactory()}`;
      directory = path.join(this.claudeAccountsDir, id);
      try {
        fs.mkdirSync(directory, { mode: 0o700 });
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        directory = null;
      }
    } while (!directory);
    fs.chmodSync(directory, 0o700);
    return { id, directory };
  }

  resolve(accountId) {
    if (accountId === undefined || accountId === null) return null;
    if (accountId === 'new') return this._newClaudeAccount();
    return { id: accountId, directory: this._accountDirectory(accountId) };
  }

  async list() {
    if (!this.claudeAccountsDir) return [];
    let entries;
    try { entries = fs.readdirSync(this.claudeAccountsDir, { withFileTypes: true }); }
    catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const accounts = [];
    for (const entry of entries.filter(item => item.isDirectory() && !item.isSymbolicLink()).sort((a, b) => a.name.localeCompare(b.name))) {
      const directory = path.join(this.claudeAccountsDir, entry.name);
      fs.chmodSync(directory, 0o700);
      const status = await this.claude.provider(directory);
      accounts.push({
        id: entry.name,
        name: status.email || status.orgName || entry.name,
        loggedIn: Boolean(status.loggedIn),
        ...(['email', 'orgName', 'subscriptionType']
          .filter(key => status[key] !== undefined)
          .reduce((out, key) => ({ ...out, [key]: status[key] }), {})),
        ...(hasManifest(directory) ? { inherited: true } : {}),
      });
    }
    return accounts;
  }
}

module.exports = ClaudeAccountStore;
