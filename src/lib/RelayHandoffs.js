'use strict';

const fs = require('node:fs');
const RelayHandoffFiles = require('./RelayHandoffFiles');
const { MouseRelay, HANDOFF_LIMIT, HANDOFF_UNREADABLE } = require('./mouse-relay');
const { stripHeader } = require('./handoff-file');
const readHomeOriginals = require('./companion-home-originals');

class RelayHandoffs {
  constructor({ manager, localCoverage, say }) {
    this.manager = manager;
    this.localCoverage = localCoverage;
    this.say = say;
    this.files = new RelayHandoffFiles(say);
  }

  state(config) {
    if (!config?.workspaceIdentity || config.side || config.bridged) return null;
    const mouse = config.workspaceIdentity.id;
    const bridge = this.manager.deps.getHomeBridge?.();
    const relay = this.manager.deps.identity.relayFor(mouse, this.manager);
    if (!relay) return null;
    if (bridge?.config?.kind === 'mousecrew') {
      if (!relay.handoffEpoch || !relay.handoffScope) return null;
      return { mouse, epoch: relay.handoffEpoch, scope: relay.handoffScope, bridge,
        source: { device: bridge.rosterDevice(), windowId: config.homeIdentity.id } };
    }
    return { mouse, ...this.manager.deps.identity.relay.handoffState(mouse),
      source: { device: null, windowId: config.id } };
  }

  capture(config) {
    const state = this.state(config);
    if (!state) return null;
    const boundary = state.bridge ? state.bridge.delivery.coverage(config.id, state.scope) : this.localCoverage(config.id);
    return { version: 1, mouse: state.mouse, epoch: state.epoch, scope: state.scope,
      source: state.source, boundary, sent: false };
  }

  remember(file, snapshot) { this.files.remember(file, snapshot); }

  forget(file) { this.files.forget(file); }

  written(config, file) {
    void this.publish(config, file).catch(() => {
      this.say('warn', '交接暂未送到家，本机文件保留，下次接力前补送。', { agent: config.id });
    });
  }

  async resolve(file, snapshot, state, signal) {
    if (!snapshot.boundary.homeDmId) return snapshot.boundary.sinceId;
    const readPage = (_window, before) => {
      const query = new URLSearchParams({ limit: '200' });
      if (before !== null) query.set('before', before);
      return state.bridge.requestData('get', `/api/agent/${encodeURIComponent(snapshot.boundary.windowId)}/history?${query}`,
        undefined, undefined, { signal });
    };
    let sinceId = snapshot.boundary.sinceId;
    for await (const row of readHomeOriginals.history(readPage, null, signal)) {
      let metadata;
      try { metadata = JSON.parse(row.metadata); } catch { continue; }
      if (row.role === 'user' && metadata?.dmId === snapshot.boundary.homeDmId) {
        sinceId = Math.max(sinceId, row.id);
        break;
      }
    }
    snapshot.boundary = { sinceId };
    this.files.remember(file, snapshot);
    return sinceId;
  }

  async publish(config, file, signal) {
    const state = this.state(config), snapshot = this.files.read(file);
    if (!state || !snapshot || snapshot.sent || snapshot.mouse !== state.mouse
      || snapshot.scope !== state.scope || snapshot.epoch !== state.epoch) return;
    const text = stripHeader(fs.readFileSync(file, 'utf8'));
    if (Buffer.byteLength(text) > HANDOFF_LIMIT) {
      this.say('warn', '交接超过512KiB，未送到家，这次接力用本机那份。', { agent: config.id });
      return;
    }
    const sinceId = await this.resolve(file, snapshot, state, signal);
    const body = { epoch: snapshot.epoch, sinceId, text };
    const result = state.bridge ? await state.bridge.requestData('post',
      `/api/agent/${encodeURIComponent(snapshot.source.windowId)}/relay-handoff`, body, undefined, { signal })
      : this.manager.deps.identity.relay.saveHandoff(state.mouse, { ...body, ...snapshot.source });
    if (result?.stored === true || result?.stored === false && result.reason === 'newer_at_home') {
      snapshot.sent = true;
      this.files.remember(file, snapshot);
    }
  }

  async local(config, handoff, signal) {
    const state = this.state(config), snapshot = this.files.read(handoff?.file);
    if (!state || !snapshot || snapshot.mouse !== state.mouse || snapshot.scope !== state.scope) return handoff;
    return { ...handoff, sinceId: await this.resolve(handoff.file, snapshot, state, signal) };
  }

  async pick(config, handoff, signal) {
    const start = this.state(config);
    if (!start) return { closed: true };
    if (handoff && Buffer.byteLength(handoff.text) > HANDOFF_LIMIT) {
      this.say('warn', '交接超过512KiB，未送到家，这次接力用本机那份。', { agent: config.id });
      return { handoff: await this.local(config, handoff, signal) };
    }
    let saved, failure;
    try {
      if (handoff?.file) {
        try { await this.publish(config, handoff.file, signal); }
        catch (error) { if ((error.upstreamError || error.code) !== HANDOFF_UNREADABLE) throw error; }
      }
      saved = start.bridge ? await start.bridge.requestData('get',
        `/api/agent/${encodeURIComponent(config.homeIdentity.id)}/relay-handoff`, undefined, undefined, { signal })
        : { ...this.manager.deps.identity.relay.handoffState(start.mouse),
          handoff: this.manager.deps.identity.relay.latestHandoff(start.mouse) };
    } catch (error) {
      if (!start.bridge || signal?.aborted) throw error;
      failure = error;
    }
    if (start.bridge && !await start.bridge.rosterPush.refresh()) throw failure || new Error('home_relay_unavailable');
    const current = this.state(config);
    if (!current) return { closed: true };
    if (failure) throw failure;
    if (current.epoch !== saved?.epoch || current.scope !== saved?.scope) return { closed: true };
    if (saved.handoff && MouseRelay.validHandoff(saved.handoff)) return { handoff: saved.handoff };
    if (saved.handoff) this.say('warn', '家里的交接读不了，这次退回本机交接。', { agent: config.id });
    return { handoff: await this.local(config, handoff, signal) };
  }
}

module.exports = RelayHandoffs;
