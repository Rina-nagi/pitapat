'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('./atomic-file');
const judgeMousecrewWritePath = require('../../kit/core/mousecrew-write/judgeMousecrewWritePath');
const describeMousecrewWriteRefusal = require('../../kit/core/mousecrew-write/describeMousecrewWriteRefusal');
const validateManifest = require('../../kit/core/hooks/validateManifest');
const jsonErrorLine = require('./json-error-line');

function validateWindowId(windowId) {
  if (typeof windowId !== 'string' || !windowId || windowId === '.' || windowId === '..'
      || /[\\/\x00]/.test(windowId) || path.basename(windowId) !== windowId) {
    throw new Error('workspace hooks: window id must be a single file name');
  }
}

class WorkspaceHooks {
  constructor(workDir, windowId) {
    this.workDir = path.resolve(workDir);
    this.windowId = windowId;
  }

  paths() {
    validateWindowId(this.windowId);
    this.directory = path.join(this.workDir, '.mousecrew', 'hooks');
    this.snapshotPath = path.join(this.directory, `${this.windowId}.json`);
    this.journalPath = path.join(this.directory, `${this.windowId}.log.jsonl`);
  }

  read() {
    let text;
    try { text = fs.readFileSync(path.join(this.workDir, '.agents', 'hooks.json'), 'utf8'); } catch (error) {
      if (error.code === 'ENOENT') return { status: 'missing' };
      return { status: 'invalid', error: `hooks.json: cannot read (${error.code || 'read failed'})` };
    }
    return WorkspaceHooks.parse(text);
  }

  static parse(text) {
    let settings;
    try { settings = JSON.parse(text); } catch (error) {
      const line = jsonErrorLine(text, error);
      return { status: 'invalid', error: `hooks.json: invalid JSON${line === null ? '' : ` at line ${line}`}`,
        ...line !== null && { line } };
    }
    try { return { status: 'ready', ...validateManifest(settings) }; } catch (error) {
      return { status: 'invalid', error: `hooks.json: ${error.message}` };
    }
  }

  assertWritePath() {
    const verdict = judgeMousecrewWritePath(this.workDir, { levels: ['hooks'] });
    if (!verdict.ok) throw new Error(`workspace hooks: ${verdict.at} ${describeMousecrewWriteRefusal(verdict)}`);
  }

  prepare() {
    const result = this.read();
    if (result.status !== 'ready') return result;
    try {
      this.paths();
      this.assertWritePath();
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      atomicWrite(fs, this.snapshotPath, `${JSON.stringify(result.settings)}\n`);
      return { ...result, snapshotPath: this.snapshotPath, journalPath: this.journalPath,
        assertJournalWritePath: this.assertWritePath.bind(this) };
    } catch (error) {
      return { status: 'invalid', error: `workspace hooks: snapshot unavailable (${error.code || error.message})` };
    }
  }

  clear() {
    if (!this.snapshotPath) this.paths();
    this.assertWritePath();
    fs.rmSync(this.snapshotPath, { force: true });
  }
}

module.exports = WorkspaceHooks;
