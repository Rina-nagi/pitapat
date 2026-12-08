const path = require('node:path');
const scrubProxyArgs = require('../../../kit/core/mcp-display/scrubProxyArgs');

const ACTIONS = Object.freeze({
  Bash: 'run',
  bash: 'run',
  Read: 'read',
  read: 'read',
  Edit: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  edit: 'edit',
  Write: 'write',
  write: 'write',
  Grep: 'search',
  Glob: 'search',
  grep: 'search',
  find: 'search',
  ls: 'search',
  WebFetch: 'fetch',
  fetch_url: 'fetch',
  WebSearch: 'web',
  search_web: 'web',
});

function cleanText(value, limit) {
  if (typeof value !== 'string') return undefined;
  const clean = value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!clean) return undefined;
  const characters = Array.from(clean);
  return characters.length > limit ? `${characters.slice(0, limit).join('')}…` : clean;
}

function fileName(toolName, input, workDir) {
  let value;
  if (['Read', 'Edit', 'MultiEdit', 'Write'].includes(toolName)) value = input.file_path;
  else if (toolName === 'NotebookEdit') value = input.notebook_path;
  else if (['read', 'edit', 'write'].includes(toolName)) value = input.path;
  if (typeof value !== 'string' || !value) return undefined;
  return cleanText(path.basename(path.resolve(workDir, value)), 80);
}

function toolDisplay(toolName, rawInput, workDir) {
  const input = rawInput && typeof rawInput === 'object' ? rawInput : {};
  if (toolName === 'Bash' || toolName === 'bash') {
    const note = cleanText(input.description, 120);
    return note ? { note } : { action: 'run' };
  }
  if (toolName === 'Task' || toolName === 'Agent') {
    const note = cleanText(input.description, 120);
    return note ? { note } : undefined;
  }
  if (!Object.hasOwn(ACTIONS, toolName)) return undefined;
  const action = ACTIONS[toolName];
  if (!['read', 'edit', 'write'].includes(action)) return { action };
  const file = fileName(toolName, input, workDir);
  return file ? { action, file } : { action };
}

function proxyFields(args) {
  const { action, tool, server, connect, describe, search } = args || {};
  return Object.fromEntries(Object.entries({ action, tool, server, connect, describe, search })
    .filter(([, value]) => typeof value === 'string'));
}

function piToolDisplayInput(event) {
  if (event.toolName !== 'mcp' && !event.toolName.startsWith('mcp__')) return event.args;
  const input = proxyFields(event.args);
  if (input.tool && !input.action && !input.connect && !input.describe && !Object.hasOwn(input, 'search')) {
    return scrubProxyArgs(event.args.args) || {};
  }
  return input;
}

function piToolDisplayName(event) {
  const name = event.toolName;
  if (name !== 'mcp' && !name.startsWith('mcp__')) return name;
  const canonical = cleanText(event.result?.details?.canonicalTool, 160);
  if (canonical) return canonical;
  if (event.type === 'tool_execution_end' && !event.args) return undefined;
  const input = proxyFields(event.args);
  const action = cleanText(input.action, 40);
  if (action) return `MCP · ${action}`;
  const tool = cleanText(input.tool, 100);
  if (tool) {
    const server = cleanText(name.startsWith('mcp__') ? name.slice(5) : input.server, 60);
    return server && !tool.startsWith(`${server}_`) ? `${server}_${tool}` : tool;
  }
  if (Object.hasOwn(input, 'search')) return `MCP 搜索 · ${cleanText(input.search, 60) || '全部'}`;
  if (input.describe) return `MCP 说明 · ${cleanText(input.describe, 80)}`;
  if (input.connect) return `MCP 连接 · ${cleanText(input.connect, 80)}`;
  if (input.server) return `MCP 工具列表 · ${cleanText(input.server, 80)}`;
  return name;
}

module.exports = toolDisplay;
module.exports.piToolDisplayInput = piToolDisplayInput;
module.exports.piToolDisplayName = piToolDisplayName;
