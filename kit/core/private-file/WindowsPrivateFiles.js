const fs = require('node:fs');
const path = require('node:path');
const isPrivateAcl = require('./isPrivateAcl');
const PrivateFileError = require('./PrivateFileError');
const privateFileSids = require('./privateFileSids');
const runWindowsAcl = require('./runWindowsAcl');

class WindowsPrivateFiles {
  constructor({ stat = fs.statSync, run = runWindowsAcl, environment = process.env } = {}) {
    this.stat = stat;
    this.run = run;
    this.environment = environment;
    this.cache = new Map();
  }

  identity(file) {
    try {
      const stat = this.stat(file, { bigint: true });
      return [file, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].map(String).join('\n');
    } catch (error) {
      if (error.code === 'ENOENT') throw error;
      throw new PrivateFileError(file, 'unknown');
    }
  }

  assert(file) {
    this.assertMany([file]);
  }

  assertMany(files) {
    const identities = new Map(files.map(file => {
      const absolute = path.resolve(file);
      return [absolute, this.identity(absolute)];
    }));
    const missing = [...identities.keys()].filter(file => this.cache.get(file)?.identity !== identities.get(file));
    if (missing.length) {
      let facts;
      try {
        facts = this.run('read', missing, this.environment);
      } catch {
        throw new PrivateFileError(missing[0], 'unknown');
      }
      if (missing.some(file => this.identity(file) !== identities.get(file))) throw new PrivateFileError(missing[0], 'unknown');
      missing.forEach((file, index) => this.cache.set(file, { identity: identities.get(file), safe: isPrivateAcl(facts[index]) }));
    }
    for (const file of identities.keys()) {
      if (!this.cache.get(file).safe) throw new PrivateFileError(file, 'unsafe');
    }
  }

  createDirectory(directory) {
    const absolute = path.resolve(directory);
    try {
      fs.mkdirSync(absolute);
    } catch (error) {
      if (error.code === 'ENOENT') {
        fs.mkdirSync(path.dirname(absolute), { recursive: true });
        try { fs.mkdirSync(absolute); }
        catch (createdError) {
          if (createdError.code === 'EEXIST' && fs.statSync(absolute).isDirectory()) return false;
          throw createdError;
        }
      } else if (error.code === 'EEXIST' && fs.statSync(absolute).isDirectory()) return false;
      else throw error;
    }
    let facts;
    try {
      [facts] = this.run('protect-directory', [absolute], this.environment);
    } catch {
      throw new PrivateFileError(absolute, 'unknown');
    }
    const trusted = privateFileSids(facts.currentSid);
    if (!isPrivateAcl(facts) || !facts.protected || facts.rules.length !== trusted.length
        || facts.rules.some(rule => rule.mask !== 2032127 || rule.inherited
          || rule.inheritance !== 'ContainerInherit, ObjectInherit' || rule.propagation !== 'None')) {
      throw new PrivateFileError(absolute, 'unsafe');
    }
    this.cache.set(absolute, { identity: this.identity(absolute), safe: true });
    return true;
  }

  protectFile(file) {
    const absolute = path.resolve(file);
    let facts;
    try { [facts] = this.run('protect-file', [absolute], this.environment); }
    catch { throw new PrivateFileError(absolute, 'unknown'); }
    const trusted = privateFileSids(facts.currentSid);
    if (!isPrivateAcl(facts) || !facts.protected || facts.rules.length !== trusted.length
        || trusted.some(sid => !facts.rules.some(rule => rule.sid === sid))
        || facts.rules.some(rule => rule.mask !== 2032127 || rule.inherited
          || rule.inheritance !== 'None' || rule.propagation !== 'None')) {
      throw new PrivateFileError(absolute, 'unsafe');
    }
    this.cache.delete(absolute);
    this.assert(absolute);
  }

  ensureDirectory(directory) {
    if (!this.createDirectory(directory)) this.assert(directory);
  }
}

module.exports = WindowsPrivateFiles;
