'use strict';

const path = require('node:path');
const WorkspaceHooks = require('./workspace-hooks');
const WorkspaceHookJournal = require('./workspace-hook-journal');
const workspaceHookMatch = require('./workspace-hook-match');
const { workspaceHookBrands } = require('./runners');

async function workspaceHookView(workDir, windows) {
  const read = new WorkspaceHooks(workDir).read();
  const brands = workspaceHookBrands();
  const manifest = { path: '.agents/hooks.json', absolutePath: path.resolve(workDir, '.agents', 'hooks.json'),
    status: read.status, ...read.error && { error: read.error }, ...read.line !== undefined && { line: read.line } };
  const entries = (read.supported || []).map(entry => ({ event: entry.event, matcher: entry.matcher ?? '',
    command: entry.hook.command, timeout: entry.hook.timeout ?? null,
    onFailure: entry.hook.onFailure === 'block' ? 'block' : 'allow',
    brands: Object.fromEntries(brands.map(brand => [brand.key, workspaceHookMatch(entry, brand, process.platform)])) }));
  const unsupported = (read.unsupported || []).map(entry => ({ event: entry.event, matcher: entry.matcher ?? '',
    type: entry.hook.type, ...typeof entry.hook.command === 'string' && { command: entry.hook.command },
    why: entry.hook.type === 'command' ? 'event' : 'not_command' }));
  const journal = await new WorkspaceHookJournal(windows, brands).read(workDir, entries);
  return { manifest, brands: brands.map(({ key, label }) => ({ key, label })), entries, unsupported, ...journal };
}

module.exports = workspaceHookView;
