'use strict';

const path = require('node:path');
const VoiceSettings = require('./voice-settings');
const VoiceModels = require('./voice-models');
const VoiceProcess = require('./voice-process');
const VoiceListener = require('./voice-listener');
const WorkspaceVoice = require('./workspace-voice');
const defaultVoiceProviders = require('./voice-providers');
const { scrubSecrets } = require('./memory-vector-key');

class VoiceService {
  constructor({ tokenFile, privateFiles, settings, models, worker, providers, rosterStore, manager, logbook = null } = {}) {
    this.modelDir = path.join(path.dirname(tokenFile), 'voice-models');
    this.settings = settings || new VoiceSettings({ file: VoiceSettings.voiceSettingsFileFor(tokenFile), privateFiles,
      providers: providers || defaultVoiceProviders() });
    this.models = models || new VoiceModels({ directory: this.modelDir });
    this.worker = worker || new VoiceProcess();
    this.logbook = logbook;
    this.voices = new WorkspaceVoice({ rosterStore, manager, settings: this.settings });
    this.listener = new VoiceListener({ settings: this.settings, models: this.models,
      worker: this.worker, modelDir: this.modelDir });
  }

  snapshot() {
    return this.clean({ ...this.settings.snapshot(), models: this.models.status() });
  }

  clean(value, secrets = []) {
    return scrubSecrets(value, [...secrets, ...this.settings.secrets()]);
  }

  async choose(body) {
    await this.settings.choose(body);
    return this.snapshot();
  }

  async storeKey(id, { apiKey, region }) {
    const provider = this.settings.provider(id);
    const place = this.settings.region(provider, region);
    const result = await provider.validate({ key: apiKey, region: place });
    if (!result.ok) {
      const messages = {
        unauthorized: 'key 不对，没有保存。', upstream: `${provider.name} 没调通，没有保存。`,
        timeout: `${provider.name} 超时了，没有保存。`, unreachable: `连不上 ${provider.name}，没有保存。`,
      };
      throw Object.assign(new Error(messages[result.kind]), {
        code: `key_${result.kind}`, status: 422, upstreamStatus: result.status,
      });
    }
    await this.settings.storeKey(provider, place, apiKey);
    return this.clean(this.snapshot(), [apiKey]);
  }

  async updateProvider(id, { region, sttModel, ttsModel }) {
    const provider = this.settings.provider(id);
    const models = Object.fromEntries(Object.entries({ stt: sttModel, tts: ttsModel }).filter(([, model]) => model !== undefined));
    await this.settings.update(provider, { region: region === undefined ? undefined : this.settings.region(provider, region), models });
    return this.snapshot();
  }

  async removeKey(id, { region }) {
    const provider = this.settings.provider(id);
    const place = this.settings.region(provider, region);
    const secrets = this.settings.secrets();
    const { changed } = await this.settings.removeKey(provider, place);
    return this.clean({ ...this.snapshot(), changed }, secrets);
  }

  open(options) { return this.listener.open(options); }

  async setVoice(agent, args) { return this.clean(await this.voices.set(agent, args)); }

  // 声音和型号在开的时候定下：之后工作区改了声音、改选了型号、念字换了服务商，已经开着的念字器都不换。
  async openSpeaker({ workspace, onEvent }) {
    const { provider, region, key, model } = this.settings.credentials(this.settings.read().settings.tts, 'tts');
    if (!key) throw Object.assign(new Error(`还没填 ${provider.name} key，念不了`), { code: 'tts_no_key' });
    const voice = this.voices.read(workspace, provider.id) || await provider.chooseVoice({ key, region });
    const scrubbed = event => (event.type === 'error' ? this.clean(event, [key]) : event);
    return provider.openSpeaker({ key, region, voice, model, onEvent: event => onEvent(scrubbed(event)), logbook: this.logbook });
  }
}

module.exports = VoiceService;
