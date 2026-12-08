const ARGUMENT_CHARS = 200;
const OUTPUT_CHARS = 200;

const COMMAND_TOOLS = new Set(['Bash', 'bash', 'exec_command', 'shell', 'exec']);
const READ_TOOLS = new Set(['Read', 'read']);
const WRITE_TOOLS = new Set(['Write', 'write']);
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'edit']);
const SEARCH_TOOLS = new Set(['Grep', 'Glob', 'grep', 'find', 'ls']);
const PATCH_TOOLS = new Set(['apply_patch']);

const FILE_FIELDS = ['file_path', 'path', 'file'];

function asText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(asText).join('\n');
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    if (value.type === 'image') return '（这里有一张图）';
    if (typeof value.text === 'string') return value.text;
    return JSON.stringify(value);
  }
  return String(value);
}

function oneLine(value) {
  return asText(value).replace(/\s+/g, ' ').trim();
}

function clipped(value, limit) {
  const characters = Array.from(oneLine(value));
  return characters.length > limit ? `${characters.slice(0, limit - 1).join('')}…` : characters.join('');
}

function field(input, names) {
  if (!input || typeof input !== 'object') return '';
  for (const name of names) {
    const value = input[name];
    if (typeof value === 'string' && value) return value;
    if (Array.isArray(value) && value.length > 0) return value.map(asText).join(' ');
  }
  return '';
}

function argumentText(input, names) {
  return typeof input === 'string' ? input : field(input, names);
}

function patchPaths(input) {
  const source = argumentText(input, ['patch', 'input', 'content']);
  const paths = [];
  const marker = /^\*\*\* .*?File: (.+)$/;
  for (const line of source.split('\n')) {
    const matched = marker.exec(line.trim());
    if (matched) paths.push(matched[1].trim());
  }
  return paths;
}

function searchPhrase(input) {
  const pattern = oneLine(argumentText(input, ['pattern', 'query', 'regex']));
  const where = oneLine(argumentText(input, ['path', 'dir', 'cwd']));
  if (pattern && where) return clipped(`搜了「${pattern}」（在 ${where}）`, ARGUMENT_CHARS);
  if (pattern) return clipped(`搜了「${pattern}」`, ARGUMENT_CHARS);
  if (where) return clipped(`看了 ${where}`, ARGUMENT_CHARS);
  return '搜了';
}

function patchAction(input) {
  const paths = patchPaths(input);
  if (paths.length > 0) return clipped(`改了 ${paths.join('、')}`, ARGUMENT_CHARS);
  return `改了 ${clipped(argumentText(input, ['patch', 'input', 'content']), ARGUMENT_CHARS)}`;
}

function shortName(name) {
  const parts = name.split('__');
  return parts.length > 2 ? parts.slice(2).join('__') : name;
}

function describe(name, input) {
  if (COMMAND_TOOLS.has(name)) {
    const command = clipped(argumentText(input, ['command', 'cmd']), ARGUMENT_CHARS);
    return { named: true, action: `${name} 跑了 \`${command}\`` };
  }
  if (READ_TOOLS.has(name)) {
    return { named: true, action: `${name} 读了 ${clipped(argumentText(input, FILE_FIELDS), ARGUMENT_CHARS)}` };
  }
  if (WRITE_TOOLS.has(name)) {
    return { named: true, action: `${name} 写了 ${clipped(argumentText(input, FILE_FIELDS), ARGUMENT_CHARS)}` };
  }
  if (EDIT_TOOLS.has(name)) {
    return { named: true, action: `${name} 改了 ${clipped(argumentText(input, FILE_FIELDS), ARGUMENT_CHARS)}` };
  }
  if (PATCH_TOOLS.has(name)) return { named: true, action: `${name} ${patchAction(input)}` };
  if (SEARCH_TOOLS.has(name)) return { named: true, action: `${name} ${searchPhrase(input)}` };
  if (name.startsWith('mcp__')) return { named: false, action: shortName(name) };
  const argumentsText = clipped(typeof input === 'string' ? input : JSON.stringify(input), ARGUMENT_CHARS);
  return { named: false, action: `${name} ${argumentsText}` };
}

function result(output, isError) {
  const head = clipped(output, OUTPUT_CHARS);
  if (!head) return '没有输出';
  return isError ? `出错：${head}` : `输出开头：${head}`;
}

module.exports = function toolSentence({ name, input, output, isError, who } = {}) {
  const tool = typeof name === 'string' && name ? name : '未知工具';
  const subject = who === 'user' ? '她' : '';
  const described = input === undefined
    ? (tool.startsWith('mcp__') ? { named: false, action: shortName(tool) } : { named: true, action: tool })
    : describe(tool, input);
  const head = described.named ? `${subject}用 ${described.action}` : `${subject}调了 ${described.action}`;
  return `（${head}，${result(output, isError)}）`;
};
