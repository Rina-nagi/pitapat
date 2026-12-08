'use strict';

// 出厂的三份说明（接入提示词 + 窗口那一节 + 格式说明）在这里拼。三个占位里少一个、
// 或模板读不到，就直接报错——⛔ 拼一份缺一节的提示词出去。
const fs = require('node:fs');
const path = require('node:path');

const DIRECTORY = path.resolve(__dirname, '../../kit/seat/external-memory');
const TEMPLATE = 'connect.md';
const FORMAT = 'file-format.md';
const PLACEHOLDERS = ['{{工作区根目录}}', '{{格式说明的路径}}', '{{窗口那一节}}'];
const WINDOWS = {
  claude: 'window-claude-windows.md',
  pi: 'window-pi.md',
  other: 'window-other.md',
};
const POSIX = {
  claude: 'window-claude-posix.md',
  pi: 'window-pi.md',
  other: 'window-other.md',
};
const KINDS = Object.keys(POSIX);
const FORMAT_PATH = path.join(DIRECTORY, FORMAT);

function read(file) {
  return fs.readFileSync(path.join(DIRECTORY, file), 'utf8');
}

const escapeForRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const PLACEHOLDER_PATTERN = new RegExp(PLACEHOLDERS.map(escapeForRegExp).join('|'), 'g');

// 换占位：三个占位里少一个就抛——⛔ 拼一份缺一节的提示词出去。
// 一趟换完：填进去的字（路径、工作区名）里就算带着 `{{窗口那一节}}` 这种字样也原样留着，
// ⛔ 被再换一遍；$&、$1 这类也一样（替换走函数，不经过替换串的转义）。
function renderPrompt({ template, section, workDir, formatPath = FORMAT_PATH }) {
  if (!PLACEHOLDERS.every((placeholder) => template.includes(placeholder))) throw new Error('template');
  const values = { '{{工作区根目录}}': workDir, '{{格式说明的路径}}': formatPath, '{{窗口那一节}}': section.trim() };
  return template.replace(PLACEHOLDER_PATTERN, (placeholder) => values[placeholder]);
}

function buildPrompt({ kind, platform, workDir }) {
  const template = read(TEMPLATE);
  const section = read((platform === 'windows' ? WINDOWS : POSIX)[kind]);
  // 格式说明在提示词里只是一条路径，可它读不到就等于缺一节：⛔ 拼一份指空的提示词出去。
  read(FORMAT);
  return renderPrompt({ template, section, workDir });
}

module.exports = { buildPrompt, renderPrompt, KINDS };