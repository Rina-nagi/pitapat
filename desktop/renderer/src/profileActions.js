import { avatarFor, workspaceAvatarFor } from './avatars.js';

export function profileError(error, action = '保存') {
  if (action === '归档' && error?.code === 'session_save_failed') return '会话记录没有保存成功，窗口没有归档，请稍后重试。';
  if (action === '归档' && error?.status === 409) return '现在忙，等它空下来再归档';
  return [error?.message || `${action}没有成功，请再试一次。`, ...(Array.isArray(error?.details) ? error.details : [])].join('\n');
}
export const renameWindow = (client, id, displayName) => client.api(`/api/agents/${encodeURIComponent(id)}`, { method: 'PATCH', body: { displayName } });
export const saveWindowAvatar = (client, id, png) => client.api(`/api/agents/${encodeURIComponent(id)}/avatar`, { method: 'PUT', png });
export const archiveWindow = (client, id) => client.api(`/api/agents/${encodeURIComponent(id)}/archive`, { method: 'POST' });

const sha256 = async blob => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())), byte => byte.toString(16).padStart(2, '0')).join('');

// Shared across every view of a window, including while changing the active chat.
// Own a URL only after a current read; a removed window can never reacquire one.
export class WindowAvatarCache {
  constructor(onChange, read, urls = URL) {
    this.onChange = onChange; this.read = read; this.urls = urls; this.entries = new Map(); this.allowed = new Set(); this.defaults = {}; this.shared = new Map(); this.groups = new Map();
  }
  setDefaults(workspaces, agents, sides) {
    this.defaults = Object.fromEntries(workspaces.flatMap(workspace => {
      const avatar = workspaceAvatarFor(workspace, agents, sides);
      return workspace.windows.map(id => [id, avatar]);
    }));
    const owners = new Map(workspaces.flatMap(workspace => workspace.windows.map(id => [id, `workspace:${workspace.id}`])));
    const groups = new Map();
    for (const [id, agent] of Object.entries(agents)) {
      if (agent.transport !== 'local') continue;
      const key = owners.get(id) || `window:${id}`;
      if (!groups.has(key)) {
        const group = this.groups.get(key) || { pending: null };
        group.ids = []; groups.set(key, group);
      }
      groups.get(key).ids.push(id);
    }
    this.groups = groups;
    this.publish();
  }
  publish() { this.onChange({ ...Object.fromEntries(Object.entries(this.defaults).filter(([id]) => this.allowed.has(id))), ...Object.fromEntries([...this.entries].filter(([, e]) => e.url).map(([id, e]) => [id, e.url])) }); }
  sync(ids) {
    this.allowed = new Set(ids);
    for (const [id, entry] of this.entries) if (!this.allowed.has(id)) {
      if (entry.url) this.urls.revokeObjectURL(entry.url);
      this.entries.delete(id);
    }
    const used = new Set([...this.entries.values()].map(entry => entry.avatarRevision));
    for (const revision of this.shared.keys()) if (!used.has(revision)) this.shared.delete(revision);
    this.publish();
  }
  refresh(updates) {
    const versions = new Map(Object.entries(updates).filter(([, status]) => status.transport === 'local').map(([id, status]) => [id, status.avatarRevision]));
    const pending = [];
    for (const [key, group] of this.groups) {
      const ids = group.ids.filter(id => this.allowed.has(id) && (!Object.hasOwn(updates, id) || updates[id].transport === 'local'));
      const carrier = ids.find(id => versions.has(id) && versions.get(id) !== undefined);
      if (carrier) {
        const revision = versions.get(carrier);
        for (const id of ids) versions.set(id, revision);
      } else if (ids.length && ids.every(id => !Object.hasOwn(updates, id))) pending.push(this.loadGroup(key, group, ids));
    }
    return Promise.all([...pending, ...[...versions].map(([id, revision]) => this.load(id, false, revision))]);
  }
  loadGroup(key, group, ids) {
    if (group.pending) return group.pending;
    const sampled = ids.map(id => ({ id, entry: this.entries.get(id), revision: this.entries.get(id)?.revision }));
    group.pending = (async () => {
      const blob = await this.read(ids[0]), revision = blob ? await sha256(blob) : null;
      if (this.groups.get(key) !== group) return;
      const current = sampled.filter(({ id, entry, revision }) => this.allowed.has(id) && group.ids.includes(id) && this.entries.get(id) === entry && this.entries.get(id)?.revision === revision);
      if (!current.length) return;
      if (blob) this.shared.set(revision, Promise.resolve(blob));
      await Promise.all(current.map(({ id }) => this.load(id, false, revision)));
    })().finally(() => { group.pending = null; });
    return group.pending;
  }
  readRevision(id, revision, current) {
    if (typeof revision !== 'string') return this.read(id);
    const shared = this.shared.get(revision);
    if (shared) return shared.then(blob => blob || (current() ? this.read(id) : null));
    const own = Promise.resolve(this.read(id));
    const proven = own.then(async blob => blob && await sha256(blob) === revision ? blob : null);
    this.shared.set(revision, proven);
    const drop = () => { if (this.shared.get(revision) === proven) this.shared.delete(revision); };
    proven.then(blob => { if (!blob) drop(); }, drop);
    return own;
  }
  load(id, force = false, avatarRevision) {
    if (!this.allowed.has(id)) return Promise.resolve();
    let entry = this.entries.get(id);
    if (!entry) { entry = { revision: 0, loaded: false, url: null }; this.entries.set(id, entry); }
    if (force || entry.avatarRevision !== avatarRevision) {
      entry.revision++; entry.loaded = false; entry.avatarRevision = avatarRevision;
    }
    if (avatarRevision === null) {
      if (entry.loaded) return Promise.resolve();
      if (entry.url) this.urls.revokeObjectURL(entry.url);
      entry.url = null; entry.loaded = true; this.publish(); return Promise.resolve();
    }
    if (entry.pending) return entry.pending;
    if (entry.loaded) return Promise.resolve();
    entry.pending = (async () => {
      while (this.entries.get(id) === entry) {
        if (entry.loaded) return;
        const revision = entry.revision;
        const blob = await this.readRevision(id, entry.avatarRevision, () => this.entries.get(id) === entry && revision === entry.revision);
        if (this.entries.get(id) !== entry) return;
        if (revision !== entry.revision) continue;
        const url = blob ? this.urls.createObjectURL(blob) : null;
        if (entry.url) this.urls.revokeObjectURL(entry.url);
        entry.url = url; entry.loaded = Boolean(blob) || typeof entry.avatarRevision !== 'string'; this.publish(); return;
      }
    })().finally(() => { entry.pending = null; });
    return entry.pending;
  }
  invalidate() { this.shared.clear(); for (const entry of this.entries.values()) { entry.revision++; if (entry.avatarRevision === undefined) entry.loaded = false; } }
  dispose() { this.groups.clear(); this.sync([]); }
}

export function messageIdentity(message, { agents, avatars, profile, windowId }) {
  if (message.separator || message.role === 'system' || message.orderCard) return message;
  if (message.role === 'user') return { ...message, name: profile.name, avatar: profile.avatar || avatarFor(null, 'user') };
  const id = message.windowId || windowId, agent = agents[id];
  if (!agent) return message;
  return { ...message, name: agent.displayName || id, avatar: avatars[id] || avatarFor(id, undefined, agent.displayName) };
}
