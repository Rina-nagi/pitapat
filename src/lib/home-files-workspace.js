'use strict';

const fs = require('node:fs');
const path = require('node:path');
const docs = require('./workspace-docs');
const { atomicWrite } = require('./atomic-file');
const { MOUSE_LIMIT, MAX_FILES } = require('./mouse-files');
const HomeFilesLocal = require('./home-files-local');

function failure(code, message, statusCode = 409) {
  return Object.assign(new Error(message), { code, statusCode });
}

class HomeFilesWorkspace {
  constructor(workDir, validator, mouse) {
    const root = path.resolve(workDir);
    this.local = new HomeFilesLocal(root, validator);
    this.validator = validator;
    this.file = path.join(root, '.mousecrew', 'home-files-sync.json');
    this.state = this.load(mouse);
  }

  load(mouse) {
    try {
      if (fs.lstatSync(path.dirname(this.file)).isSymbolicLink() || fs.lstatSync(this.file).isSymbolicLink()) throw new Error();
      const state = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (state?.version !== 1 || typeof state.source !== 'string' || !state.base || !state.conflicts || !state.issues
        || [state.base, state.conflicts, state.issues].some(value => typeof value !== 'object' || Array.isArray(value))) throw new Error();
      this.validator.paths([...new Set([...Object.keys(state.base), ...Object.keys(state.conflicts), ...Object.keys(state.issues)])]);
      this.validator.changes(Object.entries(state.base).map(([file, value]) => ({ path: file, expectedSha256: value, content: null })));
      const source = state.source ? JSON.parse(state.source) : null;
      if (source !== null && (!Array.isArray(source) || source.length !== 2
        || source.some(value => typeof value !== 'string' || !value.trim()))) throw new Error();
      if (source?.[0] === mouse) return state;
    } catch (error) {
      if (error.code !== 'ENOENT') throw failure('sync_state_unavailable', '说明书同步记录读不了，本机文件没有改。');
    }
    return { version: 1, source: '', base: {}, conflicts: {}, issues: {}, lastSyncedAt: null };
  }

  update(patch, client) {
    client?.check();
    const next = { ...this.state, ...patch };
    this.local.directory(['.mousecrew']);
    atomicWrite(fs, this.file, JSON.stringify(next) + '\n');
    this.state = next;
  }

  bind(client, homeDevice) {
    const source = JSON.stringify([client.mouse, homeDevice]);
    if (this.state.source === source) return;
    this.update({ source, base: {}, conflicts: {}, issues: {}, lastSyncedAt: null }, client);
  }

  paths(heads, client) {
    return [...new Set([...Object.values(docs.DOC_FILES), ...heads.keys(), ...Object.keys(this.state.base),
      ...Object.keys(this.state.conflicts), ...this.local.skills(client.check)])].sort();
  }

  heads(reply) {
    if (!reply || typeof reply.homeDevice !== 'string' || !reply.homeDevice.trim()
      || !Array.isArray(reply.files) || reply.files.length > MAX_FILES
      || reply.files.reduce((total, entry) => total + entry.bytes, 0) > MOUSE_LIMIT) throw failure('invalid_home_files', '家里的文件清单不完整。', 502);
    this.validator.changes(reply.files.map(entry => ({ path: entry.path, expectedSha256: entry.sha256, content: null })));
    if (reply.files.some(entry => entry.sha256 === null || !Number.isSafeInteger(entry.bytes) || entry.bytes < 0
      || !Number.isFinite(Date.parse(entry.modifiedAt)) || (entry.device !== null && typeof entry.device !== 'string'))) {
      throw failure('invalid_home_files', '家里的文件清单不完整。', 502);
    }
    return new Map(reply.files.map(entry => [entry.path, entry]));
  }

  matched(file, value, client) {
    const base = { ...this.state.base }, conflicts = { ...this.state.conflicts }, issues = { ...this.state.issues };
    if ((base[file] ?? null) === value && !conflicts[file] && !issues[file]) return;
    if (value === null) delete base[file]; else base[file] = value;
    delete conflicts[file]; delete issues[file];
    this.update({ base, conflicts, issues }, client);
  }

  conflict(file, local, home, client) {
    if (local.state === 'symlink') return;
    const previous = this.state.conflicts[file], homeSha = home?.sha256 ?? null;
    const unchanged = previous?.localSha === local.sha256 && previous?.homeSha === homeSha;
    const value = { path: file, localSha: local.sha256, homeSha, localModifiedAt: local.modifiedAt,
      homeDevice: home?.device ?? null, homeModifiedAt: home?.modifiedAt ?? null, notified: unchanged && previous.notified === true };
    this.update({ conflicts: { ...this.state.conflicts, [file]: value } }, client);
  }

  issue(file, error, client) {
    const code = ['file_too_large', 'history_unavailable', 'local_changed', 'invalid_doc_encoding'].includes(error.code) ? error.code : 'local_unavailable';
    if (this.state.issues[file]?.code === code) return;
    const reasons = { file_too_large: '超过单份大小上限，这份没有送回家', history_unavailable: '旧文件留底失败，这份没有换也没有删',
      local_changed: '本机刚改过，这份留到下回再对', invalid_doc_encoding: '不是完整 UTF-8 说明书，这份没有替换', local_unavailable: '本机读写不了，这份留到下回再对' };
    this.update({ issues: { ...this.state.issues, [file]: { code, text: `${JSON.stringify(file).slice(1, -1)} ${reasons[code]}`, notified: false } } }, client);
  }

  plan(file, heads, client) {
    const local = this.local.read(file);
    if (local.state === 'symlink') return null;
    const home = heads.get(file), value = home?.sha256 ?? null, base = this.state.base[file] ?? null;
    if (local.sha256 === value) { this.matched(file, value, client); return null; }
    if (this.state.conflicts[file]) { this.conflict(file, local, home, client); return null; }
    if (local.sha256 === base) return { kind: 'pull', file, local, home };
    if (value === base) return { kind: 'push', file, local, home, expectedSha256: base };
    this.conflict(file, local, home, client);
    return null;
  }

  async pull(plans, heads, client) {
    const contents = await client.read(plans.filter(plan => plan.home).map(plan => plan.file), heads);
    for (const plan of plans) {
      client.check();
      try {
        const data = plan.home ? this.validator.decode(plan.file, contents.get(plan.file)) : null;
        if (HomeFilesLocal.sha(data) !== (plan.home?.sha256 ?? null)) throw failure('local_changed', '家里这一份又改过。');
        this.local.replace(plan.file, plan.local, data, client.check);
        this.matched(plan.file, HomeFilesLocal.sha(data), client);
      } catch (error) { client.check(); this.issue(plan.file, error, client); }
    }
  }

  async push(plans, client) {
    const changes = plans.map(plan => ({ path: plan.file, expectedSha256: plan.expectedSha256,
      content: plan.local.data === null ? null : plan.local.data.toString('base64') }));
    const results = await client.write(changes);
    const retry = [];
    for (const plan of plans) {
      const result = results.get(plan.file);
      if (!result || typeof result.written !== 'boolean') throw failure('invalid_home_files', '家里的写入回执不完整。', 502);
      if (!result.written) { retry.push(plan.file); continue; }
      if (result.sha256 !== plan.local.sha256) throw failure('invalid_home_files', '家里的写入回执不一致。', 502);
      this.matched(plan.file, result.sha256, client);
    }
    return retry;
  }

  async reconcile(paths, heads, client, retry) {
    const plans = [];
    for (const file of paths) {
      client.check();
      try { const plan = this.plan(file, heads, client); if (plan) plans.push(plan); }
      catch (error) { client.check(); this.issue(file, error, client); }
    }
    await this.pull(plans.filter(plan => plan.kind === 'pull'), heads, client);
    const rejected = await this.push(plans.filter(plan => plan.kind === 'push'), client);
    if (!rejected.length) return;
    const next = this.heads(await client.list());
    if (retry) return this.reconcile(rejected, next, client, false);
    for (const file of rejected) {
      client.check();
      try { this.conflict(file, this.local.read(file), next.get(file), client); }
      catch (error) { client.check(); this.issue(file, error, client); }
    }
  }

  async sync(manifest, client) {
    const heads = this.heads(manifest);
    this.bind(client, manifest.homeDevice);
    await this.reconcile(this.paths(heads, client), heads, client, true);
    this.update({ lastSyncedAt: new Date().toISOString() }, client);
  }

  async copy(manifest, client) {
    const heads = this.heads(manifest);
    this.bind(client, manifest.homeDevice);
    const plans = [];
    for (const file of this.paths(heads, client)) {
      client.check();
      try {
        const local = this.local.read(file), home = heads.get(file);
        if (local.state === 'symlink') throw failure('local_unavailable', '本机这一份是软链，不能替换。');
        if (local.sha256 === (home?.sha256 ?? null)) this.matched(file, local.sha256, client);
        else plans.push({ file, local, home });
      } catch (error) { client.check(); this.issue(file, error, client); }
    }
    await this.pull(plans, heads, client);
    this.update({ lastSyncedAt: new Date().toISOString() }, client);
  }

  notifications() {
    return [...Object.values(this.state.conflicts).filter(value => !value.notified)
      .map(value => ({ kind: 'conflicts', path: value.path, text: `${JSON.stringify(value.path).slice(1, -1)} 两台都改过，先用的是这台的，到工作区设置里选留哪份` })),
    ...Object.entries(this.state.issues).filter(([, value]) => !value.notified)
      .map(([file, value]) => ({ kind: 'issues', path: file, text: value.text }))];
  }

  notified(messages) {
    if (!messages.length) return;
    const conflicts = { ...this.state.conflicts }, issues = { ...this.state.issues };
    for (const message of messages) {
      const list = message.kind === 'conflicts' ? conflicts : issues;
      if (list[message.path]) list[message.path] = { ...list[message.path], notified: true };
    }
    this.update({ conflicts, issues });
  }

  async publish(client) {
    const heads = this.heads(await client.list());
    const results = await client.write(this.snapshot(heads, client));
    if ([...results.values()].some(value => value.written !== true)) {
      throw failure('files_conflict', '家里这一份同时被改过，没有继续拷贝。', 409);
    }
  }

  snapshot(heads, client) {
    const changes = [];
    for (const file of this.paths(heads, client)) {
      client.check();
      const local = this.local.read(file);
      if (local.state === 'symlink') throw failure('files_unavailable', '来源说明书或 skill 是软链，没有拷贝。');
      if (local.sha256 !== (heads.get(file)?.sha256 ?? null)) changes.push({ path: file,
        expectedSha256: heads.get(file)?.sha256 ?? null, content: local.data?.toString('base64') ?? null });
    }
    return changes;
  }

  preparedFor(mouse, homeDevice) {
    return this.state.source === JSON.stringify([mouse, homeDevice]);
  }

  hasBaseline() {
    return Boolean(this.state.lastSyncedAt) || Object.keys(this.state.base).length > 0;
  }

  prepareOverwrite(mouse, homeDevice) {
    const base = {};
    const client = { check: () => {} };
    for (const file of this.paths(new Map(), client)) {
      const value = this.local.read(file);
      if (value.state === 'symlink') throw failure('local_unavailable', '本机说明书或 skill 是软链，不能覆盖。');
      if (value.sha256 !== null) base[file] = value.sha256;
    }
    this.update({ source: JSON.stringify([mouse, homeDevice]), base, conflicts: {}, issues: {}, lastSyncedAt: null });
  }

  status() {
    const conflicts = Object.values(this.state.conflicts).map(({ notified, ...value }) => value);
    const issues = Object.entries(this.state.issues).map(([file, { notified, ...value }]) => ({ path: file, ...value }));
    return { lastSyncedAt: this.state.lastSyncedAt, conflicts: conflicts.slice(0, MAX_FILES), issues: issues.slice(0, MAX_FILES),
      total: conflicts.length, truncated: conflicts.length > MAX_FILES };
  }

  async inspect(file, client) {
    this.validator.paths([file]);
    const manifest = await client.list(), heads = this.heads(manifest);
    this.bind(client, manifest.homeDevice);
    const conflict = this.state.conflicts[file];
    if (!conflict) throw failure('conflict_missing', '这一份没有待选择的冲突。', 404);
    const local = this.local.read(file);
    if (local.state === 'symlink') throw failure('local_unavailable', '本机这一份是软链，不能拿它处理冲突。', 422);
    if (local.sha256 === null && conflict.localSha !== null) throw failure('conflict_changed', '本机这一份已消失，请先重新对一次。');
    const home = heads.get(file);
    const contents = await client.read(home ? [file] : [], heads);
    const data = home ? this.validator.decode(file, contents.get(file)) : null;
    if (HomeFilesLocal.sha(data) !== (home?.sha256 ?? null)) throw failure('conflict_changed', '家里这一份又改过，请刷新后再选。');
    return { path: file, encoding: 'base64', local: { sha256: local.sha256, content: local.data?.toString('base64') ?? null },
      home: { sha256: HomeFilesLocal.sha(data), content: data?.toString('base64') ?? null, device: home?.device ?? null, modifiedAt: home?.modifiedAt ?? null } };
  }

  async resolve(file, keep, client) {
    const value = await this.inspect(file, client), conflict = this.state.conflicts[file];
    if (keep === 'home') {
      if (value.home.sha256 !== conflict.homeSha) return this.changed(file, client);
      this.local.replace(file, { sha256: value.local.sha256 }, value.home.content === null ? null : this.validator.decode(file, value.home.content), client.check);
      this.matched(file, value.home.sha256, client);
    } else {
      const result = (await client.write([{ path: file, expectedSha256: conflict.homeSha, content: value.local.content }])).get(file);
      if (!result?.written) return this.changed(file, client);
      if (result.sha256 !== value.local.sha256) throw failure('invalid_home_files', '家里的写入回执不一致。', 502);
      this.matched(file, result.sha256, client);
    }
    return { resolved: true, path: file };
  }

  async changed(file, client) {
    const heads = this.heads(await client.list());
    this.conflict(file, this.local.read(file), heads.get(file), client);
    throw failure('conflict_changed', '这一份两边又有改动，请刷新后再选。');
  }
}

module.exports = HomeFilesWorkspace;
