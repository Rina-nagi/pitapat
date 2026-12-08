'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const ClaudeHookFiles = require('./claude-hook-files');
const ClaudeHookPlan = require('./claude-hook-plan');
const ClaudeHookBackup = require('./claude-hook-backup');
const ClaudeHookMoveError = require('./claude-hook-move-error');
const ClaudeHookMoveWindows = require('./claude-hook-move-windows');
const { workspaceHookBrands } = require('./runners');

const MOVING = new Map();
const encode = settings => Buffer.from(`${JSON.stringify(settings, null, 2)}\n`, 'utf8');

class ClaudeHookMove {
  constructor(manager) { this.windows = new ClaudeHookMoveWindows(manager); }

  async move(workspace, workDir, fingerprint) {
    const files = new ClaudeHookFiles(workDir);
    const root = process.platform === 'win32' ? files.root.toLowerCase() : files.root;
    if (MOVING.has(root) || [...MOVING.values()].some(move => move.owner === this && move.workspace === workspace)) {
      throw new ClaudeHookMoveError('move_in_progress');
    }
    MOVING.set(root, { owner: this, workspace });
    try { return await this.perform(files, fingerprint); }
    finally { MOVING.delete(root); }
  }

  async perform(files, fingerprint) {
    if (!files.safe()) throw new ClaudeHookMoveError('symlink_refused');
    const snapshot = await files.snapshot();
    if (!files.safe()) throw new ClaudeHookMoveError('symlink_refused');
    if (snapshot.fingerprint !== fingerprint) throw new ClaudeHookMoveError('changed_since_preview');
    if (snapshot.manifest.status === 'invalid') {
      throw new ClaudeHookMoveError('manifest_invalid', snapshot.manifest.line === undefined ? {} : { line: snapshot.manifest.line });
    }
    const plan = await new ClaudeHookPlan(snapshot, workspaceHookBrands(), files.root).build();
    if (!files.safe()) throw new ClaudeHookMoveError('symlink_refused');
    if (!files.unchanged(snapshot)) throw new ClaudeHookMoveError('changed_since_preview');
    if (!plan.movable.length && !plan.already.length) throw new ClaudeHookMoveError('nothing_to_move');
    if (plan.limits.some(({ limit }) => limit !== null && plan.manifestChars > limit)) {
      throw new ClaudeHookMoveError('manifest_too_long', { manifestChars: plan.manifestChars, limits: plan.limits });
    }
    const writes = plan.changes.map(change => ({ record: change.record, bytes: encode(change.settings) }));
    if (plan.movable.length) writes.unshift({ record: snapshot.manifest, bytes: encode(plan.manifest) });
    const windows = this.windows.prepare(files.root);
    const backup = new ClaudeHookBackup(files);
    try { backup.create(writes.map(change => change.record)); }
    catch (error) {
      if (error instanceof ClaudeHookMoveError) throw error;
      throw new ClaudeHookMoveError('backup_failed');
    }
    this.commit(writes, backup);
    this.windows.restart(windows);
    return { moved: plan.movable, staying: plan.staying, already: plan.already, backups: backup.backups,
      manifest: files.manifest, sources: plan.sources() };
  }

  write(record, bytes) {
    const mode = record.bytes === null ? 0o644 : record.mode;
    atomicWrite(fs, record.absolutePath, bytes, mode);
    fs.chmodSync(record.absolutePath, mode);
  }

  commit(writes, backup) {
    const attempted = [];
    try {
      for (const change of writes) {
        backup.assertWritePath();
        fs.mkdirSync(path.dirname(change.record.absolutePath), { recursive: true });
        backup.assertWritePath();
        attempted.push(change);
        this.write(change.record, change.bytes);
      }
    } catch {
      const restored = this.restore(attempted, backup);
      throw new ClaudeHookMoveError(restored ? 'rolled_back' : 'restore_failed', restored ? {} : { backups: backup.backups });
    }
  }

  restoreFile(change) {
    const { record, bytes } = change;
    let current;
    try { current = fs.readFileSync(record.absolutePath); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (record.bytes === null) return;
    }
    if (record.bytes === null) {
      if (!current.equals(bytes)) throw new Error('restoration target changed');
      fs.unlinkSync(record.absolutePath);
      return;
    }
    if (!current || !current.equals(record.bytes)) atomicWrite(fs, record.absolutePath, record.bytes, record.mode);
    fs.chmodSync(record.absolutePath, record.mode);
  }

  restore(attempted, backup) {
    let restored = true;
    for (const change of [...attempted].reverse()) {
      try {
        backup.assertWritePath();
        this.restoreFile(change);
      } catch { restored = false; }
    }
    return restored;
  }
}

module.exports = ClaudeHookMove;
