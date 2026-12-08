'use strict';

const fs = require('node:fs');
const path = require('node:path');

class RetractClaudeDirectory {
  constructor(sessionFile) {
    this.root = sessionFile.slice(0, -'.jsonl'.length);
    this.entries = [];
    const visit = file => {
      let stat;
      try { stat = fs.lstatSync(file); }
      catch (error) { if (error.code === 'ENOENT' && file === this.root) return; throw error; }
      if (stat.isSymbolicLink()) {
        if (file === this.root) throw new Error('session directory unavailable');
        this.entries.push({ file, type: 'link', target: fs.readlinkSync(file) });
      } else if (stat.isDirectory()) {
        if (fs.realpathSync(file) !== file) throw new Error('session directory unavailable');
        this.entries.push({ file, type: 'directory', mode: stat.mode });
        for (const name of fs.readdirSync(file)) visit(path.join(file, name));
      } else if (stat.isFile()) {
        this.entries.push({ file, type: 'file', mode: stat.mode, bytes: fs.readFileSync(file) });
      } else throw new Error('session directory unavailable');
    };
    visit(this.root);
    if (this.entries.length && this.entries[0].type !== 'directory') throw new Error('session directory unavailable');
  }

  manifest() {
    return this.entries.filter(item => item.type !== 'directory').map(item => {
      const parts = path.relative(this.root, item.file).split(path.sep);
      const kind = parts.shift();
      return { kind, name: parts.join(path.sep) };
    });
  }

  remove() {
    if (!this.entries.length) return;
    if (fs.lstatSync(this.root).isSymbolicLink() || fs.realpathSync(this.root) !== this.root) throw new Error('session directory unavailable');
    fs.rmSync(this.root, { recursive: true });
  }

  restore() {
    for (const item of this.entries) {
      if (item.file !== this.root && fs.realpathSync(path.dirname(item.file)) !== path.dirname(item.file)) throw new Error('session directory unavailable');
      try {
        const stat = fs.lstatSync(item.file);
        if (item.type === 'directory' && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error('session directory unavailable');
        continue;
      }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
      if (item.type === 'directory') fs.mkdirSync(item.file, { mode: item.mode });
      else if (item.type === 'link') fs.symlinkSync(item.target, item.file);
      else fs.writeFileSync(item.file, item.bytes, { flag: 'wx', mode: item.mode });
    }
  }
}

module.exports = RetractClaudeDirectory;
