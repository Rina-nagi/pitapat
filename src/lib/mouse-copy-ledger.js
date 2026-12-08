'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { atomicWrite } = require('./atomic-file');
const MouseBodies = require('./mouse-bodies');
const DeviceCommands = require('./device-commands');
const WorkspaceCreate = require('./workspace-create');

class MouseCopyLedger {
  constructor(directory, say) {
    this.file = path.join(directory, 'mouse-copy.json');
    this.jobs = [];
    this.unavailable = false;
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (data?.version !== 1 || !Array.isArray(data.jobs) || !data.jobs.every(MouseCopyLedger.valid)
        || new Set(data.jobs.map(job => job.id)).size !== data.jobs.length) throw new Error();
      this.jobs = data.jobs.map(job => job.direction === undefined ? { ...job, direction: 'to_home', workspace: null } : job);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.unavailable = true;
        say('warn', '拷工作区的记录读不了，原文件保留，请修复后重启后台。');
      }
    }
  }

  static valid(job) {
    const direction = job?.direction === undefined ? 'to_home' : job.direction;
    return job && ['to_home', 'to_member'].includes(direction) && DeviceCommands.validId(job.id) && MouseBodies.validDevice(job.device)
      && (direction === 'to_member' ? typeof job.workspace === 'string' && !!job.workspace.trim()
        && (job.step === 'check' && job.mouse === null || MouseBodies.validMouse(job.mouse))
        : MouseBodies.validMouse(job.mouse) && (job.direction === undefined || job.workspace === null))
      && ['new', 'overwrite', 'keep_both'].includes(job.mode) && ['running', 'done', 'failed'].includes(job.state)
      && (direction === 'to_member' ? ['check', 'claim', 'register', 'sync', 'member', 'done']
        : ['check', 'register', 'push', 'create', 'adopt', 'sync', 'done']).includes(job.step)
      && (job.mode === 'overwrite' ? typeof job.target === 'string' && !!job.target.trim() : job.target === null)
      && (job.workspaceId === null || typeof job.workspaceId === 'string')
      && /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}\.\d{3}Z$/.test(job.retiredAt)
      && (job.commandId === null || DeviceCommands.validId(job.commandId))
      && (job.step === 'check' || (job.source?.homeIdentity?.id === job.mouse && typeof job.source.displayName === 'string'
        && (job.mode === 'overwrite' || WorkspaceCreate.validDisplayName(job.displayName))
        && Array.isArray(job.sessions) && job.sessions.every(row => typeof row.id === 'string' && (row.localSessionId === null || typeof row.localSessionId === 'string'))))
      && (job.error === null || (typeof job.error?.code === 'string' && typeof job.error?.message === 'string'));
  }

  assertAvailable() {
    if (this.unavailable) throw Object.assign(new Error('拷工作区的记录读不了，请修复后重启后台。'), { statusCode: 503 });
  }

  all() { this.assertAvailable(); return structuredClone(this.jobs); }
  read(id) { this.assertAvailable(); return structuredClone(this.jobs.find(job => job.id === id) || null); }

  save(jobs) {
    this.assertAvailable();
    atomicWrite(fs, this.file, JSON.stringify({ version: 1, jobs }) + '\n');
    this.jobs = jobs;
  }

  create(request) {
    const job = { ...request, id: randomUUID(), state: 'running', step: 'check', error: null, workspaceId: null,
      source: null, commandId: null, sessions: null, displayName: null, retiredAt: new Date().toISOString().replaceAll(':', '-') };
    this.save([...this.jobs, job]);
    return structuredClone(job);
  }

  update(id, patch) {
    const job = { ...this.read(id), ...patch };
    this.save(this.jobs.map(held => held.id === id ? job : held));
    return structuredClone(job);
  }

  static visible(job) {
    const { id, direction, workspace, device, mouse, mode, target, state, step, error, workspaceId } = job;
    return { id, direction, workspace, device, mouse, mode, target, state, step, error, workspaceId };
  }
}

module.exports = MouseCopyLedger;
