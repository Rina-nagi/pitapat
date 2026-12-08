'use strict';

const fs = require('node:fs');
const path = require('node:path');

function strings(value, output = []) {
  if (typeof value === 'string') output.push(value);
  else if (Array.isArray(value)) for (const item of value) strings(item, output);
  else if (value && typeof value === 'object') for (const item of Object.values(value)) strings(item, output);
  return output;
}

function sessionRows(bytes) {
  return bytes.toString('utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

function hasPath(values, file) {
  const normalize = value => {
    const result = value.replaceAll('\\', '/');
    return process.platform === 'win32' ? result.toLowerCase() : result;
  };
  const target = normalize(file);
  return values.some(value => {
    const text = normalize(value);
    let at = text.indexOf(target);
    while (at !== -1) {
      const next = text[at + target.length];
      if (!next || !/[a-z0-9._/-]/i.test(next)) return true;
      at = text.indexOf(target, at + 1);
    }
    return false;
  });
}

function toolBlocks(row) {
  const content = row?.message?.content;
  return Array.isArray(content) ? content.filter(item => item && typeof item === 'object') : [];
}

function agentReferences(rows) {
  const names = new Map();
  const calls = new Map();
  const ids = new Set();
  for (const row of rows) {
    for (const block of toolBlocks(row)) {
      if (block.type === 'tool_use' && block.name === 'Agent') calls.set(block.id, block.input?.name);
      if (block.type !== 'tool_result') continue;
      const result = row.toolUseResult;
      if (typeof result?.agentId !== 'string') continue;
      ids.add(result.agentId);
      const name = calls.get(block.tool_use_id);
      if (typeof name === 'string' && name) names.set(name, result.agentId);
    }
  }
  return { ids, names };
}

function sendsToKeptAgent(rows, references) {
  const sends = new Map();
  for (const row of rows) {
    for (const block of toolBlocks(row)) {
      if (block.type === 'tool_use' && block.name === 'SendMessage') {
        const target = block.input?.to || block.input?.recipient;
        sends.set(block.id, target);
        if (references.ids.has(target) || references.ids.has(references.names.get(target))) return true;
      }
      if (block.type === 'tool_result' && sends.has(block.tool_use_id)) {
        const result = row.toolUseResult;
        const target = result?.pin?.id || result?.resumedAgentId;
        if (references.ids.has(target)) return true;
        if (!target && references.ids.size && !references.names.has(sends.get(block.tool_use_id))) return true;
      }
    }
  }
  return false;
}

class RetractClaudeFiles {
  constructor(sessionFile, session) {
    const root = sessionFile.slice(0, -'.jsonl'.length);
    const keptRows = sessionRows(session.original.subarray(0, session.cut));
    const removedRows = sessionRows(session.original.subarray(session.cut));
    const kept = keptRows.flatMap(row => strings(row));
    const references = agentReferences(keptRows);
    this.items = [];
    this.retained = [];
    for (const name of ['tool-results', 'subagents']) {
      const directory = path.join(root, name);
      const visit = dir => {
        let entries;
        try {
          if (fs.realpathSync(dir) !== dir) throw new Error('sidecar directory unavailable');
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch (error) { if (error.code === 'ENOENT') return; throw error; }
        for (const entry of entries) {
          const file = path.join(dir, entry.name);
          if (name === 'subagents' && entry.isDirectory()) { visit(file); continue; }
          const relative = path.relative(directory, file);
          if (!entry.isFile()) {
            if (name === 'subagents') { this.retained.push({ kind: name, name: relative }); continue; }
            throw new Error('sidecar unavailable');
          }
          let shouldDelete;
          if (name === 'tool-results') shouldDelete = !hasPath(kept, file);
          else {
            const match = /^agent-([a-z0-9-]+)\.(?:jsonl|meta\.json)$/i.exec(entry.name);
            if (!match) { this.retained.push({ kind: name, name: relative }); continue; }
            shouldDelete = !references.ids.has(match[1]);
            if (!shouldDelete && entry.name.endsWith('.meta.json')) {
              const metadata = JSON.parse(fs.readFileSync(file, 'utf8'));
              if (typeof metadata.name === 'string' && metadata.name) references.names.set(metadata.name, match[1]);
            }
          }
          if (!shouldDelete) continue;
          const stat = fs.lstatSync(file);
          if (!stat.isFile() || stat.isSymbolicLink() || fs.realpathSync(file) !== file) throw new Error('sidecar unavailable');
          this.items.push({ file, name: relative, kind: name, mode: stat.mode, bytes: fs.readFileSync(file) });
        }
      };
      visit(directory);
    }
    if (sendsToKeptAgent(removedRows, references)) {
      throw Object.assign(new Error('这几轮给更早起的子代理递过话，撤到起它的那一轮就行'), { code: 'retained_agent_continued' });
    }
  }

  remove() {
    for (const item of this.items) {
      if (fs.realpathSync(item.file) !== item.file || fs.lstatSync(item.file).isSymbolicLink()) throw new Error('sidecar unavailable');
      fs.unlinkSync(item.file);
    }
  }

  restore() {
    for (const item of this.items) {
      try { fs.lstatSync(item.file); }
      catch (error) {
        if (error.code !== 'ENOENT') throw error;
        if (fs.realpathSync(path.dirname(item.file)) !== path.dirname(item.file)) throw new Error('sidecar directory unavailable');
        fs.writeFileSync(item.file, item.bytes, { flag: 'wx', mode: item.mode });
      }
    }
  }

  manifest() { return this.items.map(({ kind, name }) => ({ kind, name })); }
  retainedManifest() { return this.retained; }
}

module.exports = RetractClaudeFiles;
