#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { spawn } = require('node:child_process');
const { Server } = require('@modelcontextprotocol/sdk/server/index.js');
const { StdioServerTransport } = require('@modelcontextprotocol/sdk/server/stdio.js');
const { CallToolRequestSchema, ListToolsRequestSchema } = require('@modelcontextprotocol/sdk/types.js');

const log = process.env.EXTERNAL_MCP_LOG;
const key = process.env.EXTERNAL_MCP_KEY || '';
const control = process.env.EXTERNAL_MCP_CALL_CONTROL;
function record(value) {
  if (log) fs.appendFileSync(log, `${JSON.stringify(value)}\n`);
}
const reportNames = JSON.parse(process.env.EXTERNAL_MCP_REPORT_ENV || '[]');
record({ kind: 'start', cwd: process.cwd(), key, pid: process.pid,
  ...(reportNames.length ? {
    environment: Object.fromEntries(reportNames.map(name => [name, process.env[name] ?? null])),
    appVariables: Object.keys(process.env).filter(name => name.toUpperCase().startsWith('MOUSECREW_')),
  } : {}),
});
if (process.env.EXTERNAL_MCP_GRANDCHILD) {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.EXTERNAL_MCP_GRANDCHILD, String(child.pid));
}
const server = new Server({ name: 'fake-external', version: '1.0.0' }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => {
  record({ kind: 'list' });
  if (process.env.EXTERNAL_MCP_HANG_LIST) await new Promise(() => {});
  return { tools: [
    { name: 'echo', description: 'echo', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
    { name: 'picture', description: 'picture', inputSchema: { type: 'object', properties: {} } },
    { name: 'die', description: 'die', inputSchema: { type: 'object', properties: {} } },
    ...(control ? ['rpc-error', 'wait'].map(name => ({ name, inputSchema: { type: 'object', properties: {} } })) : []),
  ] };
});
server.setRequestHandler(CallToolRequestSchema, async (request, { signal }) => {
  record({ kind: 'call', name: request.params.name, args: request.params.arguments || {} });
  if (request.params.name === 'rpc-error') {
    const data = JSON.parse('{"__proto__":{"kept":"yes"}}');
    data.details = [{ secret: key, kept: 'unchanged' }];
    throw Object.assign(new Error(`ordinary:${key}`), { code: -32042, data });
  }
  if (request.params.name === 'wait') {
    return new Promise(resolve => {
      const timer = setInterval(() => {
        if (!fs.existsSync(control)) return;
        clearInterval(timer);
        resolve({ content: [{ type: 'text', text: 'wait-finished' }] });
      }, 5);
      signal.addEventListener('abort', () => {
        clearInterval(timer);
        record({ kind: 'cancelled', name: request.params.name });
        resolve({ content: [{ type: 'text', text: 'cancelled' }], isError: true });
      }, { once: true });
    });
  }
  if (request.params.name === 'picture') {
    return { content: [{ type: 'image', data: Buffer.from('fake-image').toString('base64'), mimeType: 'image/png' }] };
  }
  if (request.params.name === 'die') {
    record({ kind: 'die' });
    process.exit(2);
  }
  return { content: [{ type: 'text', text: `echo:${request.params.arguments?.text || ''}:${key}` }] };
});
process.on('SIGTERM', () => {
  record({ kind: 'term' });
  process.exit(0);
});
const delay = Number(process.env.EXTERNAL_MCP_DELAY_MS || 0);
if (delay > 0) setTimeout(() => server.connect(new StdioServerTransport()), delay);
else server.connect(new StdioServerTransport());