'use strict';

class WorkspaceVoice {
  constructor({ rosterStore, manager, settings }) {
    this.rosterStore = rosterStore;
    this.manager = manager;
    this.settings = settings;
  }

  read(workspace, provider) {
    return this.rosterStore.workspaces.find(item => item.id === workspace)?.voices?.[provider] || null;
  }

  async set(agent, { voice_id: value, provider: chosen }) {
    const workspace = this.manager.get(agent)?.workspace;
    if (!workspace || !this.rosterStore.workspaces.some(item => item.id === workspace)) {
      return { ok: false, data: { code: 'voice_workspace_unavailable', error: '找不到这扇窗口的工作区，没设' } };
    }
    if (typeof value !== 'string' || value.length > 200) {
      return { ok: false, data: { code: 'voice_invalid_id', error: '声音 id 要是文本，最多 200 个字符' } };
    }
    if (chosen !== undefined && (typeof chosen !== 'string' || !this.settings.providers.some(item => item.id === chosen && item.canSpeak))) {
      return { ok: false, data: { code: 'voice_provider_unknown', error: '没有这家会念字的服务商，没设' } };
    }
    const { provider, region, key } = this.settings.credentials(chosen ?? this.settings.read().settings.tts);
    const id = value.trim();
    let name;
    if (id) {
      if (!key) return { ok: false, data: { code: 'no_key', error: `还没填 ${provider.name} key，设不了` } };
      try { ({ name } = await provider.verifyVoice({ key, region, id })); }
      catch (error) { return { ok: false, data: { code: error.code, error: error.message } }; }
    }
    if (this.manager.get(agent)?.workspace !== workspace) {
      return { ok: false, data: { code: 'voice_workspace_changed', error: '这扇窗口的工作区变了，没设' } };
    }
    return this.commit(workspace, provider, id, name);
  }

  commit(workspace, provider, id, name) {
    if (!this.rosterStore.workspaces.some(item => item.id === workspace)) {
      return { ok: false, data: { code: 'voice_workspace_unavailable', error: '工作区已经不在了，没设' } };
    }
    const workspaces = this.rosterStore.workspaces.map(item => {
      if (item.id !== workspace) return item;
      const voices = { ...item.voices };
      if (id) voices[provider.id] = id;
      else delete voices[provider.id];
      const next = { ...item, voices };
      if (!Object.keys(voices).length) delete next.voices;
      return next;
    });
    try { this.rosterStore.commitRoster(this.rosterStore.roster, workspaces, () => {}); }
    catch { return { ok: false, data: { code: 'voice_write_failed', error: '工作区声音暂时写不进去，没设' } }; }
    return { ok: true, data: id ? { message: `设好了，${provider.name} 念字用这个声音`, name } : { message: `${provider.name} 念字以后用默认声音` } };
  }
}

module.exports = WorkspaceVoice;
