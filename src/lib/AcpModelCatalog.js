'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const { validEffort } = require('../../kit/launch-options.mjs');

const catalogs = new Map();

function programIdentity(command) {
  const file = fs.realpathSync(command), stat = fs.statSync(file);
  return JSON.stringify([file, stat.size, stat.mtimeMs, stat.ctimeMs, stat.ino]);
}

function validModel(model) {
  return typeof model?.id === 'string' && model.id.trim() && Array.isArray(model.thinkingLevels)
    && model.thinkingLevels.every(level => level !== '' && validEffort(level, 'acp'));
}

class AcpModelCatalog {
  static for({ dataDir, provider, probe, timeoutMs }) {
    const directory = path.resolve(dataDir || path.join(process.cwd(), 'data'), 'acp-models', provider);
    let owner = catalogs.get(directory);
    if (!owner || owner.closed) {
      owner = new AcpModelCatalog(directory, probe, timeoutMs);
      catalogs.set(directory, owner);
    }
    return owner;
  }

  constructor(directory, probe, timeoutMs) {
    this.directory = directory;
    this.file = path.join(directory, 'catalog.json');
    this.probe = probe;
    this.timeoutMs = timeoutMs;
    this.lifetime = new AbortController();
    this.flight = null;
    this.closed = false;
  }

  saved() {
    let saved;
    try { saved = JSON.parse(fs.readFileSync(this.file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return { catalog: [], records: {} };
      throw new Error('ACP model cache could not be read.');
    }
    if (!Array.isArray(saved?.catalog) || !saved.catalog.every(id => typeof id === 'string')
        || !saved.records || typeof saved.records !== 'object' || Array.isArray(saved.records)
        || Object.values(saved.records).some(row => typeof row?.program !== 'string' || !validModel(row.model))) {
      throw new Error('ACP model cache is invalid.');
    }
    return saved;
  }

  record(model) {
    return this.saved().records[model]?.model || null;
  }

  async read(command, models) {
    if (this.closed) throw new Error('ACP model catalog is closed.');
    const program = programIdentity(command), saved = this.saved();
    const ids = models ? models.map(model => model.id) : saved.catalog;
    if ((models || ids.length) && ids.every(id => saved.records[id]?.program === program)) {
      return models ? models.map(model => ({ ...model, thinkingLevels: [...saved.records[model.id].model.thinkingLevels] }))
        : ids.map(id => saved.records[id].model);
    }
    if (this.flight) { await this.flight; return this.read(command, models); }
    this.flight = this.refresh(command, models, program).finally(() => { this.flight = null; });
    return this.flight;
  }

  async refresh(command, models, program) {
    const result = await this.probe({ command, models, directory: this.directory, timeoutMs: this.timeoutMs, signal: this.lifetime.signal });
    if (this.closed) throw new Error('ACP model catalog is closed.');
    if (!Array.isArray(result) || !result.every(validModel) || new Set(result.map(model => model.id)).size !== result.length) {
      throw new Error('ACP model query returned invalid models.');
    }
    const saved = this.saved();
    const records = { ...saved.records, ...Object.fromEntries(result.map(model => [model.id, { program, model }])) };
    fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    atomicWrite(fs, this.file, `${JSON.stringify({ catalog: result.map(model => model.id), records })}\n`);
    return result;
  }

  destroy() {
    this.closed = true;
    this.lifetime.abort();
    return this.flight?.catch(() => {});
  }
}

module.exports = AcpModelCatalog;
