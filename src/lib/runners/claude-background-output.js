function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.filter(block => block && block.type === 'text' && typeof block.text === 'string')
    .map(block => block.text).join('\n');
}

function parseClaudeBackgroundOutput(content) {
  const steps = [];
  for (const line of content.split('\n')) {
    if (!line) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const timestamp = typeof row.timestamp === 'string' ? new Date(row.timestamp) : null;
    const at = timestamp && Number.isFinite(timestamp.getTime()) ? timestamp.toISOString() : null;
    if (row.type === 'user' && !row.isMeta && !row.toolUseResult) {
      const text = textOf(row.message?.content);
      if (text) steps.push({ at, type: 'prompt', text, tool: null });
    } else if (row.type === 'assistant' && Array.isArray(row.message?.content)) {
      for (const block of row.message.content) {
        if (block?.type === 'text' && typeof block.text === 'string') {
          steps.push({ at, type: 'text', text: block.text, tool: null });
        } else if (block?.type === 'tool_use' && typeof block.name === 'string') {
          const input = block.input || {};
          const summary = input.description || input.command || input.pattern || '';
          steps.push({ at, type: 'tool', text: String(summary).replace(/\s+/g, ' ').slice(0, 240), tool: block.name });
        }
      }
    }
  }
  return { steps: steps.slice(-500), truncated: steps.length > 500 };
}

module.exports = parseClaudeBackgroundOutput;
