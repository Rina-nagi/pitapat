const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const { ENTRY_MARKER, PROVIDER_NAME, isMarkedMagpie, isOwnAddress } = require('./LocalMagpie');

const MANAGED = 'mousecrewManaged';
const APIS = new Set(['openai-completions', 'anthropic-messages']);
const MAGPIE_API = 'openai-completions';
const INPUTS = new Set(['text', 'image']);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function parseModels(content) {
  const clean = content.replace(/^\uFEFF/u, '')
    .replace(/"(?:\\.|[^"\\])*"|\/\/[^\n]*/g, match => (match[0] === '"' ? match : ''))
    .replace(/"(?:\\.|[^"\\])*"|,(\s*[}\]])/g, (match, tail) => tail ?? match);
  return JSON.parse(clean);
}

function text(value, name, limit = 200) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit) {
    throw failure('invalid_custom_provider', `${name} must be a non-empty string`);
  }
  return value.trim();
}

function seesImages(model) {
  return Array.isArray(model?.input) && model.input.includes('image');
}

function imageInput(value) {
  if (!Array.isArray(value) || new Set(value).size !== value.length
      || !value.includes('text') || value.some(item => !INPUTS.has(item))) {
    throw failure('invalid_custom_provider', 'input must be ["text"] or ["text", "image"]');
  }
  return value.includes('image');
}

function providerInput(input, previousModels = []) {
  if (!object(input) || Object.keys(input).some(key => !['name', 'baseUrl', 'api', 'models'].includes(key))) {
    throw failure('invalid_custom_provider', 'provider settings are invalid');
  }
  const name = text(input.name, 'name', 120);
  const baseUrl = text(input.baseUrl, 'baseUrl', 2_000);
  let parsed;
  try { parsed = new URL(baseUrl); } catch { throw failure('invalid_custom_provider', 'baseUrl is invalid'); }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw failure('invalid_custom_provider', 'baseUrl must be an http(s) URL without credentials');
  }
  if (!APIS.has(input.api)) throw failure('invalid_custom_provider', 'api is not supported');
  if (!Array.isArray(input.models) || input.models.length < 1 || input.models.length > 500) {
    throw failure('invalid_custom_provider', 'models must contain 1 to 500 entries');
  }
  const seen = new Set();
  const declaredBefore = declared => new Set(previousModels.filter(declared).map(model => model.id));
  const keptReasoning = declaredBefore(model => model.reasoning === true), keptImages = declaredBefore(seesImages);
  const models = input.models.map((model) => {
    if (!object(model) || Object.keys(model).some(key => !['id', 'contextWindow', 'reasoning', 'input'].includes(key))) {
      throw failure('invalid_custom_provider', 'model settings are invalid');
    }
    const id = text(model.id, 'model id');
    if (seen.has(id)) throw failure('invalid_custom_provider', 'model ids must be unique');
    seen.add(id);
    if (model.contextWindow !== undefined
        && (!Number.isInteger(model.contextWindow) || model.contextWindow < 1)) {
      throw failure('invalid_custom_provider', 'contextWindow must be a positive integer');
    }
    if (model.reasoning !== undefined && typeof model.reasoning !== 'boolean') {
      throw failure('invalid_custom_provider', 'reasoning must be a boolean');
    }
    const reasoning = model.reasoning === undefined ? keptReasoning.has(id) : model.reasoning === true;
    const image = model.input === undefined ? keptImages.has(id) : imageInput(model.input);
    return {
      id,
      ...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
      ...(reasoning ? { reasoning: true } : {}),
      ...(image ? { input: ['text', 'image'] } : {}),
    };
  });
  return { name, baseUrl, api: input.api, [MANAGED]: true, models };
}

function currentModels(provider) {
  return Array.isArray(provider?.models) ? provider.models.filter(object) : [];
}

function magpieProvider(current, pulled, placeholderKey) {
  const existing = currentModels(current);
  const recorded = current?.[ENTRY_MARKER]?.kept;
  const reported = new Set(pulled.models.map(model => model.id));
  const kept = Array.isArray(recorded)
    ? recorded : existing.filter(model => !reported.has(model.id)).map(model => model.id);
  return {
    ...(current || {}),
    name: PROVIDER_NAME,
    baseUrl: current?.baseUrl || pulled?.baseUrl,
    api: MAGPIE_API,
    [MANAGED]: true,
    ...(current?.apiKey || !placeholderKey ? {} : { apiKey: placeholderKey }),
    models: [...existing.filter(model => kept.includes(model.id)),
      ...pulled.models.filter(model => !kept.includes(model.id))],
    [ENTRY_MARKER]: { kept },
  };
}

class CustomPiProviders {
  constructor({ modelsPath, idFactory = crypto.randomUUID, fsImpl = fs, say }) {
    if (typeof modelsPath !== 'string' || !path.isAbsolute(modelsPath)) {
      throw new TypeError('modelsPath must be absolute');
    }
    this.modelsPath = modelsPath;
    this.idFactory = idFactory;
    this.fs = fsImpl;
    this.say = say;
  }

  /** models.json carries user-written keys, so it is read only when nobody else can.
   *  POSIX: group/other bits are tightened to 0600 first; a link is judged by its
   *  target and never chmodded. Windows: the shared ACL reader decides. */
  _ensurePrivate() {
    let link;
    try { link = this.fs.lstatSync(this.modelsPath); }
    catch (error) {
      if (error.code === 'ENOENT') return;
      throw failure('models_file_not_private', 'models.json permissions cannot be checked');
    }
    if (process.platform === 'win32') {
      try { getWindowsPrivateFiles().assert(this.modelsPath); }
      catch (error) {
        if (error.code === 'ENOENT') return;
        if (error.code !== 'PRIVATE_FILE_UNSAFE' && error.code !== 'PRIVATE_FILE_UNKNOWN') throw error;
        this.say('warn', 'models.json 别的普通用户也读得到，读之前先拒了');
        throw failure('models_file_not_private', 'models.json is readable by other users');
      }
      return;
    }
    let judged = link;
    if (link.isSymbolicLink()) {
      try { judged = this.fs.statSync(this.modelsPath); }
      catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
    }
    if (!(judged.mode & 0o077)) return;
    if (link.isSymbolicLink()) {
      throw failure('models_file_not_private', 'models.json is readable by other users');
    }
    try { this.fs.chmodSync(this.modelsPath, 0o600); }
    catch { throw failure('models_file_not_private', 'models.json permissions cannot be tightened'); }
    this.say('warn', 'models.json 原来别的普通用户也读得到，已收成只有本人能读写');
  }

  _read() {
    this._ensurePrivate();
    let content;
    try { content = this.fs.readFileSync(this.modelsPath, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return { document: { providers: {} }, content: null };
      throw failure('invalid_models_file', 'models.json cannot be read');
    }
    let document;
    try { document = parseModels(content); }
    catch { throw failure('invalid_models_file', 'models.json is invalid'); }
    if (!object(document) || !object(document.providers)) {
      throw failure('invalid_models_file', 'models.json is invalid');
    }
    return { document, content };
  }

  _writeContent(content) {
    const directory = path.dirname(this.modelsPath);
    this.fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const temporary = path.join(directory, `.${path.basename(this.modelsPath)}.${process.pid}.${crypto.randomUUID()}.tmp`);
    let descriptor;
    try {
      descriptor = this.fs.openSync(temporary, 'wx', 0o600);
      this.fs.writeFileSync(descriptor, content, 'utf8');
      this.fs.fsyncSync(descriptor);
      this.fs.closeSync(descriptor);
      descriptor = undefined;
      this.fs.renameSync(temporary, this.modelsPath);
      this.fs.chmodSync(this.modelsPath, 0o600);
    } catch (error) {
      if (descriptor !== undefined) try { this.fs.closeSync(descriptor); } catch { /* closing */ }
      try { this.fs.unlinkSync(temporary); } catch { /* absent */ }
      throw error;
    }
  }

  _write(document) {
    this._writeContent(`${JSON.stringify(document, null, 2)}\n`);
  }

  managedIds() {
    const { document } = this._read();
    return new Set(Object.entries(document.providers)
      .filter(([, provider]) => object(provider) && provider[MANAGED] === true)
      .map(([id]) => id));
  }

  magpieTarget() {
    return this._magpieEntry(isMarkedMagpie);
  }

  magpieCandidate() {
    return this._magpieEntry(isOwnAddress);
  }

  magpieManaged() {
    return this.magpieTarget() || this.magpieCandidate();
  }

  _magpieEntry(matches) {
    const entry = Object.entries(this._read().document.providers).find(([, provider]) => matches(provider));
    return entry ? { id: entry[0], provider: entry[1] } : null;
  }

  syncMagpie(pulled, { placeholderKey = null } = {}) {
    const { document, content } = this._read();
    const marked = Object.entries(document.providers).find(([, provider]) => isMarkedMagpie(provider));
    const target = marked || Object.entries(document.providers).find(([, provider]) => isOwnAddress(provider));
    let id = target?.[0];
    if (!id) {
      const reserved = new Set([...Object.keys(document.providers), 'claude']);
      do { id = `mousecrew-${this.idFactory()}`; } while (reserved.has(id));
    }
    const next = magpieProvider(target?.[1], pulled, placeholderKey);
    if (target && JSON.stringify(target[1]) === JSON.stringify(next)) {
      return { id, previous: null, changed: false };
    }
    this._write({ ...document, providers: { ...document.providers, [id]: next } });
    return { id, previous: content, changed: true };
  }

  add(input, reservedIds) {
    const { document, content } = this._read();
    const reserved = new Set([...reservedIds, ...Object.keys(document.providers), 'claude']);
    let id;
    do { id = `mousecrew-${this.idFactory()}`; } while (reserved.has(id));
    const next = { ...document, providers: { ...document.providers, [id]: providerInput(input) } };
    this._write(next);
    return { id, previous: content };
  }

  update(id, input) {
    const { document, content } = this._read();
    const current = document.providers[id];
    if (!object(current) || current[MANAGED] !== true) {
      throw failure('unknown_custom_provider', 'custom provider was not found');
    }
    if (isMarkedMagpie(current)) {
      throw failure('magpie_provider_auto', 'this provider is synced from the local magpie');
    }
    const next = { ...document, providers: { ...document.providers, [id]: providerInput(input, currentModels(current)) } };
    this._write(next);
    return { id, previous: content };
  }

  remove(id) {
    const { document, content } = this._read();
    if (!object(document.providers[id]) || document.providers[id][MANAGED] !== true) return null;
    const providers = { ...document.providers };
    delete providers[id];
    this._write({ ...document, providers });
    return { id, previous: content };
  }

  restore(snapshot) {
    if (!snapshot || !Object.hasOwn(snapshot, 'previous')) return;
    if (snapshot.previous === null) {
      try { this.fs.unlinkSync(this.modelsPath); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      return;
    }
    this._writeContent(snapshot.previous);
  }
}

module.exports = CustomPiProviders;
