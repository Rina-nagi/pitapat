'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { atomicWrite } = require('../atomic-file');
const acpHome = require('./acp-home');
const { buildAcpSystemPrompt } = require('./system-prompt');

// Kiro drops an MCP tool whose name matches one of its own (todo_list), and its tool selection has no
// exclusion syntax, so the built-ins are listed by name; a name this Kiro does not have is skipped silently.
const BUILTIN_TOOLS = Object.freeze(['code', 'glob', 'goal', 'grep', 'introspect', 'knowledge', 'read', 'shell',
  'subagent', 'use_aws', 'web_fetch', 'web_search', 'write']);

const leases = new Set();
process.once('exit', () => {
  for (const cleanup of leases) cleanup();
});

function prepareAgent(cfg, hooks, servers, { handoffPrewrite = false } = {}) {
  const name = `mousecrew-${Buffer.from(cfg.id, 'utf16le').toString('hex')}${handoffPrewrite ? '-handoff' : ''}`;
  const directory = path.join(acpHome(cfg), '.kiro', 'agents');
  const prompt = buildAcpSystemPrompt(cfg);
  for (const part of [path.dirname(directory), directory]) {
    try {
      const stat = fs.lstatSync(part);
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Not an agent directory: ${part}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(part, { recursive: true, mode: 0o700 });
    }
  }
  const file = path.join(directory, `${name}.json`);
  atomicWrite(fs, file, `${JSON.stringify({ name, description: 'Mousecrew window', prompt,
    tools: [...BUILTIN_TOOLS, ...servers.map(server => `@${server.name}`)], allowedTools: [],
    ...(hooks && { hooks }) })}\n`);
  const identity = fs.lstatSync(file);
  function cleanup() {
    try {
      const current = fs.lstatSync(file);
      if (current.dev === identity.dev && current.ino === identity.ino) fs.unlinkSync(file);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    leases.delete(cleanup);
  }
  leases.add(cleanup);
  return { name, file, cleanup };
}

module.exports = { prepareAgent };
