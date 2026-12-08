'use strict';

const MouseBodies = require('./mouse-bodies');
const WorkspaceCreate = require('./workspace-create');

class MouseCopyPlan {
  constructor({ bodies, bindings, rosterStore, config, validateConfig, adoption }) {
    Object.assign(this, { bodies, bindings, rosterStore, config, validateConfig, adoption });
  }

  static failure(code) {
    const reasons = { already_home: '这只鼠的原身已经在家，不用再拷。', other_origin: '这只鼠的原身或名册在另一台电脑，不能从这台拷。',
      already_body: '这台已经是这只鼠的身体，不能再拿它换原身。', no_identity: '这个工作区没有可拷的家里身份，或已锁定。',
      name_taken: '家里已有同名工作区或已经认领这只鼠，请选覆盖或保留两个。',
      bad_target: '覆盖目标不是家本机可用的工作区，或已是另一只鼠的原身。', no_workspace_root: '家本机没有设置工作区根文件夹，不能新建。',
      target_busy: '目标工作区有窗口正在工作，等它说完再拷。' };
    return Object.assign(new Error(reasons[code]), { code, statusCode: 409 });
  }

  sourceError(device, source) {
    const mouse = source.homeIdentity?.id;
    if (!MouseBodies.validMouse(mouse) || source.locked) return 'no_identity';
    const record = this.bodies.registration(mouse);
    if (record?.origin.device === null) return 'already_home';
    if (record?.devices.some(body => body.device === device)) return 'already_body';
    if ((record && record.origin.device !== device) || this.bindings().some(held => held.binding
      && held.binding.device !== device && held.binding.entries.some(entry => entry.mouse === mouse))) return 'other_origin';
    return null;
  }

  static shorten(name, limit) {
    let result = '';
    for (const character of name.trim()) {
      if (result.length + character.length > limit) break;
      result += character;
    }
    return result.trimEnd();
  }

  name(job, source) {
    if (job.mode === 'overwrite') return this.target(job, source).displayName;
    if (job.mode === 'new') return MouseCopyPlan.shorten(source.displayName, WorkspaceCreate.MAX_DISPLAY_NAME_LENGTH);
    return MouseCopyPlan.availableName(source.displayName, this.rosterStore.workspaces);
  }

  static availableName(displayName, workspaces) {
    for (let index = 1; ; index++) {
      const suffix = ` (${index})`;
      const name = MouseCopyPlan.shorten(displayName, WorkspaceCreate.MAX_DISPLAY_NAME_LENGTH - suffix.length) + suffix;
      if (!workspaces.some(space => MouseBodies.sameName(space.displayName, name))) return name;
    }
  }

  clashes(source) {
    return this.rosterStore.workspaces.filter(space => MouseBodies.sameName(space.displayName, source.displayName)
      || space.homeIdentity?.id === source.homeIdentity?.id);
  }

  candidate(device, source) {
    const code = this.sourceError(device, source), clashes = this.clashes({ ...source,
      displayName: MouseCopyPlan.shorten(source.displayName, WorkspaceCreate.MAX_DISPLAY_NAME_LENGTH) });
    return { mouse: source.homeIdentity?.id || source.workspaceId, displayName: source.displayName,
      companion: source.companion, state: code === 'already_home' ? 'home' : code ? 'blocked' : clashes.length ? 'clash' : 'new',
      clashes: clashes.map(space => ({ workspaceId: space.id, displayName: space.displayName })),
      reason: code ? MouseCopyPlan.failure(code).message : null };
  }

  target(job, source) {
    const target = this.rosterStore.workspaces.find(space => space.id === job.target);
    if (!target || target.mouse || target.bridged) throw MouseCopyPlan.failure('bad_target');
    const original = this.bodies.localOriginMouse(target.id);
    if (original && original !== job.mouse) throw MouseCopyPlan.failure('bad_target');
    const claim = this.adoption.propose(job.target, source.homeIdentity, source.homeIdentity.name || source.displayName);
    const previous = new Set(this.validateConfig(this.rosterStore.roster, this.rosterStore.workspaces).errors);
    if (this.validateConfig(claim.nextRoster, claim.nextWorkspaces).errors.some(error => !previous.has(error))) {
      throw MouseCopyPlan.failure('bad_target');
    }
    return target;
  }

  check(job, source) {
    const error = this.sourceError(job.device, source);
    if (error) throw MouseCopyPlan.failure(error);
    const displayName = this.name(job, source);
    if (job.mode === 'new' && this.clashes({ ...source, displayName }).length) throw MouseCopyPlan.failure('name_taken');
    if (job.mode !== 'overwrite' && !this.config.workspaceRoot) throw MouseCopyPlan.failure('no_workspace_root');
    return displayName;
  }
}

module.exports = MouseCopyPlan;
