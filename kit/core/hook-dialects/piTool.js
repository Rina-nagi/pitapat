'use strict';

const passthrough = input => input;
const TOOLS = Object.freeze({
  bash: { name: 'Bash', input: input => ({ ...input, ...input.timeout !== undefined && { timeout: input.timeout * 1000 } }) },
  read: { name: 'Read', input: fileInput },
  write: { name: 'Write', input: fileInput },
  edit: { name: 'Edit', inputs: editInputs },
  grep: { name: 'grep', input: passthrough },
  find: { name: 'find', input: passthrough },
  ls: { name: 'ls', input: passthrough },
  powershell: { name: 'powershell', input: passthrough },
});

function fileInput(input) {
  const { path, ...rest } = input;
  return { file_path: path, ...rest };
}

// Claude's Edit carries exactly one old_string/new_string pair, so a Pi edit with several changes is
// several Claude Edits; hooks written for Claude never see an edits array.
function editInputs(input) {
  const { path, edits, oldText, newText, ...rest } = input;
  return (edits ?? [{ oldText, newText }])
    .map(change => ({ file_path: path, ...rest, old_string: change.oldText, new_string: change.newText }));
}

function mcpTool(input, serviceNames) {
  if (typeof input.tool !== 'string' || !input.tool) return null;
  const servers = [...serviceNames].sort((a, b) => b.length - a.length);
  const server = typeof input.server === 'string' ? input.server : servers.find(name => input.tool.startsWith(`${name}_`));
  if (!server) return null;
  const prefix = `${server}_`;
  const tool = input.tool.startsWith(prefix) ? input.tool.slice(prefix.length) : input.tool;
  let args = input.args ?? {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { throw new Error('workspace hook translation: invalid MCP args JSON'); }
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('workspace hook translation: MCP args must be an object');
  return { name: `mcp__${server}__${tool}`, inputs: [args], known: true };
}

function piTool(name, input, serviceNames = []) {
  if (Object.hasOwn(TOOLS, name)) {
    const tool = TOOLS[name];
    return { name: tool.name, inputs: tool.inputs ? tool.inputs(input) : [tool.input(input)], known: true };
  }
  if (name === 'mcp') return mcpTool(input, serviceNames) ?? { name, inputs: [input], known: false };
  const server = [...serviceNames].sort((a, b) => b.length - a.length).find(value => name.startsWith(`${value}_`));
  return server ? { name: `mcp__${server}__${name.slice(server.length + 1)}`, inputs: [input], known: true }
    : { name, inputs: [input], known: false };
}

piTool.tools = TOOLS;
module.exports = piTool;
