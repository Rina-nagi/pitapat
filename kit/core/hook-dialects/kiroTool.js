'use strict';

const writeFields = { content: 'content', old: 'oldStr', next: 'newStr', all: 'replaceAll', insert: 'content' };
const fsWriteFields = { content: 'file_text', old: 'old_str', next: 'new_str', all: 'replace_all', insert: 'new_str' };
const TOOLS = Object.freeze({
  shell: { names: ['Bash'], translate: input => [{ name: 'Bash', input: shellInput(input) }] },
  execute_bash: { names: ['Bash'] },
  write: { names: ['Write', 'Edit'], translate: input => writeTools(input, writeFields) },
  fs_write: { names: ['Write', 'Edit'], translate: input => writeTools(input, fsWriteFields) },
  read: { names: ['Read', 'read'], translate: input => readTools('read', input) },
  fs_read: { names: ['Read', 'fs_read'], translate: input => readTools('fs_read', input) },
  glob: { names: ['glob'] },
  grep: { names: ['grep'] },
});

function shellInput(input) {
  const { __tool_use_purpose, ...rest } = input;
  return { ...rest, ...__tool_use_purpose !== undefined && { description: __tool_use_purpose } };
}

function writeTools(input, fields) {
  const { command, path, [fields.content]: content, [fields.old]: old, [fields.next]: next, [fields.all]: all, ...rest } = input;
  if (command === 'create') return [{ name: 'Write', input: { file_path: path, ...rest, content } }];
  const replace = command === 'strReplace' || command === 'str_replace';
  return [{ name: 'Edit', input: { file_path: path, ...rest, old_string: replace ? old : '',
    new_string: replace ? next : input[fields.insert], ...all !== undefined && { replace_all: all } } }];
}

function readTools(name, input) {
  return input.operations.flatMap(operation => {
    const { mode, path, image_paths, ...rest } = operation;
    if (mode === 'Line') return [{ name: 'Read', input: { file_path: path, ...rest } }];
    if (mode === 'Image') return image_paths.map(file_path => ({ name: 'Read', input: { file_path, ...rest } }));
    return [{ name, input: operation }];
  });
}

function kiroTool(name, input) {
  const tool = Object.hasOwn(TOOLS, name) ? TOOLS[name] : null;
  return { tools: tool?.translate ? tool.translate(input) : [{ name: tool?.names[0] ?? name, input }], known: Boolean(tool) };
}

kiroTool.tools = TOOLS;
module.exports = kiroTool;
