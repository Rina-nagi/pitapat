'use strict';

const path = require('node:path');

const handoffPath = process.argv[2];
let input = '';

process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  let event;
  try { event = JSON.parse(input); } catch {}
  const tool = event?.tool_name;
  const toolInput = event?.tool_input;
  const readable = ['Read', 'Grep', 'Glob', 'LS', 'mcp__mousecrew_memory__memory_search'].includes(tool);
  const writable = tool === 'Write'
    && typeof handoffPath === 'string'
    && path.isAbsolute(handoffPath)
    && typeof toolInput?.file_path === 'string'
    && path.resolve(toolInput.file_path) === handoffPath;
  if (readable || writable) process.exit(0);
  process.stderr.write('Blocked by handoff prewrite guard.');
  process.exit(2);
});
