'use strict';

const fs = require('node:fs');
const path = require('node:path');
const atomicWrite = require('../../kit/core/private-file/atomicWrite');
const getWindowsPrivateFiles = require('../../kit/core/private-file/getWindowsPrivateFiles');
const syncDirectory = require('../../kit/core/private-file/syncDirectory');
const syncFile = require('../../kit/core/private-file/syncFile');

const UNSAFE = 'voice_settings_unsafe';
const VERSION = 2;
const KINDS = { stt: '转文字', tts: '念字' };

function voiceSettingsFileFor(tokenFile) {
  return path.join(path.dirname(path.resolve(tokenFile)), 'voice-settings.json');
}

function failure(code, message, status) {
  return Object.assign(new Error(message), { code, status });
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function slotOf(provider, region) {
  return provider.regions ? `${provider.id}/${region}` : provider.id;
}

function regionOf(settings, provider) {
  return provider.regions ? settings.regions[provider.id] || provider.regions[0].id : null;
}

function keyOf(settings, provider, region = regionOf(settings, provider)) {
  return settings.keys[slotOf(provider, region)] || null;
}

function modelOf(settings, provider, kind) {
  return settings.picks[provider.id]?.[kind] || provider.catalog[kind].default;
}

function offers(provider, kind, id) {
  return Boolean(provider.catalog[kind]?.options.some(option => option.id === id));
}

// 型号这一栏读得宽：哪一家哪一样存的型号不在这一版的表里（删掉了、撤回到老版本），只那一样回到默认，别的照读。
function readPicks(value, providers) {
  const picks = {};
  if (!isRecord(value)) return picks;
  for (const provider of providers) {
    const stored = value[provider.id];
    if (!isRecord(stored)) continue;
    for (const kind of Object.keys(KINDS)) {
      if (offers(provider, kind, stored[kind])) picks[provider.id] = { ...picks[provider.id], [kind]: stored[kind] };
    }
  }
  return picks;
}

class VoiceSettings {
  constructor({ file, privateFiles = null, providers } = {}) {
    if (!file) throw new TypeError('file is required');
    if (!Array.isArray(providers) || !providers.some(provider => provider.canSpeak)) {
      throw new TypeError('providers must list at least one that can speak');
    }
    this.file = file;
    this.privateFiles = privateFiles;
    this.providers = providers;
    this.queue = Promise.resolve();
  }

  provider(id) {
    const found = this.providers.find(item => item.id === id);
    if (!found) throw failure('voice_provider_unknown', '没有这家服务商。', 404);
    return found;
  }

  region(provider, id) {
    if (!provider.regions) {
      if (id !== undefined) throw failure('voice_region_unknown', `${provider.name} 不分地区。`, 404);
      return null;
    }
    if (id === undefined) throw failure('invalid_request', `${provider.name} 要说清是哪个地区。`, 400);
    if (!provider.regions.some(region => region.id === id)) throw failure('voice_region_unknown', `${provider.name} 没有这个地区。`, 404);
    return id;
  }

  read() {
    let stat;
    try { stat = fs.statSync(this.file); }
    catch (error) {
      return { settings: this.defaults(), error: error.code === 'ENOENT' ? null : UNSAFE };
    }
    try {
      this.assertSafe(stat);
      return { settings: this.parse(JSON.parse(fs.readFileSync(this.file, 'utf8'))), error: null };
    } catch {
      return { settings: this.defaults(), error: UNSAFE };
    }
  }

  parse(value) {
    if (value?.version !== VERSION || !isRecord(value.keys) || !isRecord(value.regions)
        || typeof value.savedAt !== 'string' || Number.isNaN(Date.parse(value.savedAt))) throw new Error();
    const find = id => this.providers.find(provider => provider.id === id);
    if (value.stt !== 'local' && !find(value.stt)?.canTranscribe) throw new Error();
    if (!find(value.tts)?.canSpeak) throw new Error();
    const settings = { stt: value.stt, tts: value.tts, keys: {}, regions: {}, picks: readPicks(value.picks, this.providers),
      savedAt: value.savedAt };
    for (const provider of this.providers) {
      const region = value.regions[provider.id];
      if (region !== undefined) {
        if (!provider.regions?.some(item => item.id === region)) throw new Error();
        settings.regions[provider.id] = region;
      }
      for (const id of provider.regions ? provider.regions.map(item => item.id) : [null]) {
        const key = value.keys[slotOf(provider, id)];
        if (key === undefined) continue;
        if (typeof key !== 'string' || !key) throw new Error();
        settings.keys[slotOf(provider, id)] = key;
      }
    }
    return settings;
  }

  defaults() {
    return { stt: 'local', tts: this.providers.find(provider => provider.canSpeak).id, keys: {}, regions: {}, picks: {}, savedAt: null };
  }

  assertSafe(stat) {
    if (process.platform === 'win32') {
      if (!stat.isFile()) throw new Error();
      (this.privateFiles || getWindowsPrivateFiles()).assert(this.file);
      return;
    }
    if (!stat.isFile() || (stat.mode & 0o077) || (fs.statSync(path.dirname(this.file)).mode & 0o077)) throw new Error();
  }

  snapshot() {
    const { settings, error } = this.read();
    return {
      stt: settings.stt,
      tts: settings.tts,
      providers: this.providers.map(provider => {
        const entry = {
          id: provider.id, name: provider.name,
          canTranscribe: Boolean(provider.canTranscribe), canSpeak: Boolean(provider.canSpeak),
          hasKey: Boolean(keyOf(settings, provider)),
          catalog: Object.fromEntries(Object.keys(KINDS).filter(kind => provider.catalog[kind]).map(kind => [kind, {
            options: provider.catalog[kind].options.map(({ id, name }) => ({ id, name })),
            current: modelOf(settings, provider, kind),
          }])),
        };
        if (!provider.regions) return entry;
        return {
          ...entry,
          region: regionOf(settings, provider),
          regions: provider.regions.map(region => ({
            id: region.id, name: region.name, hasKey: Boolean(keyOf(settings, provider, region.id)),
          })),
        };
      }),
      error: error ? '语音设置文件读不了或权限不对，已按没配置处理。' : null,
    };
  }

  secrets() {
    return Object.values(this.read().settings.keys);
  }

  credentials(id, kind = null) {
    const { settings } = this.read();
    const provider = this.provider(id);
    const region = regionOf(settings, provider);
    const found = { provider, region, key: keyOf(settings, provider, region) };
    return kind ? { ...found, model: modelOf(settings, provider, kind) } : found;
  }

  async choose({ stt, tts }) {
    return this.mutate(() => {
      const current = this.read().settings;
      const next = { ...current };
      if (stt !== undefined) next.stt = stt === 'local' ? 'local' : this.usable(current, stt, 'canTranscribe', '转文字');
      if (tts !== undefined) next.tts = this.usable(current, tts, 'canSpeak', '念字');
      this.write(next);
      return this.snapshot();
    });
  }

  usable(settings, id, capability, what) {
    const provider = this.provider(id);
    if (!provider[capability]) throw failure('voice_provider_cannot', `${provider.name} 不能${what}。`, 400);
    if (!keyOf(settings, provider)) throw failure('no_key', `用 ${provider.name} ${what}要先填 key。`, 400);
    return id;
  }

  async storeKey(provider, region, key) {
    return this.mutate(() => {
      const current = this.read().settings;
      const regions = provider.regions ? { ...current.regions, [provider.id]: region } : current.regions;
      this.write({ ...current, keys: { ...current.keys, [slotOf(provider, region)]: key }, regions });
      return this.snapshot();
    });
  }

  async update(provider, { region, models = {} }) {
    return this.mutate(() => {
      const { settings: current, error } = this.read();
      if (error) throw failure(UNSAFE, '语音设置文件读不了或权限不对，没有保存。', 409);
      let { regions, picks } = current;
      if (region !== undefined) {
        if (!keyOf(current, provider, region)) throw failure('no_key', `${provider.name} 这个地区还没填 key。`, 400);
        regions = { ...regions, [provider.id]: region };
      }
      for (const [kind, id] of Object.entries(models)) {
        if (!provider.catalog[kind]) throw failure('voice_provider_cannot', `${provider.name} 不能${KINDS[kind]}。`, 400);
        if (!offers(provider, kind, id)) throw failure('voice_model_unknown', `${provider.name} 没有这个${KINDS[kind]}模型。`, 400);
        picks = { ...picks, [provider.id]: { ...picks[provider.id], [kind]: id } };
      }
      this.write({ ...current, regions, picks });
      return this.snapshot();
    });
  }

  async removeKey(provider, region) {
    return this.mutate(() => {
      const current = this.read().settings;
      const keys = { ...current.keys };
      delete keys[slotOf(provider, region)];
      const inUse = !provider.regions || regionOf(current, provider) === region;
      const changed = inUse && current.stt === provider.id ? ['stt'] : [];
      this.write({ ...current, keys, stt: changed.length ? 'local' : current.stt });
      return { ...this.snapshot(), changed };
    });
  }

  mutate(action) {
    const run = this.queue.then(action, action);
    this.queue = run.catch(() => {});
    return run;
  }

  write(settings) {
    const directory = path.dirname(this.file);
    if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).ensureDirectory(directory);
    else {
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      fs.chmodSync(directory, 0o700);
    }
    try {
      atomicWrite(fs, this.file, `${JSON.stringify({
        version: VERSION, stt: settings.stt, tts: settings.tts,
        keys: settings.keys, regions: settings.regions, picks: settings.picks, savedAt: new Date().toISOString(),
      })}\n`, 0o600);
      syncFile(this.file);
      if (process.platform === 'win32') (this.privateFiles || getWindowsPrivateFiles()).assert(this.file);
      syncDirectory(directory, process.platform);
    } catch (error) {
      throw Object.assign(new Error('语音设置没有存下来。'), { code: 'voice_settings_write_failed', cause: error });
    }
  }
}

module.exports = VoiceSettings;
module.exports.voiceSettingsFileFor = voiceSettingsFileFor;
module.exports.UNSAFE = UNSAFE;
