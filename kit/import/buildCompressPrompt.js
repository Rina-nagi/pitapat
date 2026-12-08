const fs = require('node:fs');
const path = require('node:path');

const skill = fs.readFileSync(path.join(__dirname, 'compress-skill.md'), 'utf8').trimEnd();

module.exports = function buildCompressPrompt(messages, { previousSummary } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new TypeError('messages must be a non-empty array');
  }
  if (previousSummary !== undefined
      && (typeof previousSummary !== 'string' || !previousSummary.trim())) {
    throw new TypeError('previousSummary must be a non-empty string when provided');
  }

  const transcript = messages.map((message) => (
    `[${message.timestamp}] ${message.role === 'user' ? 'User' : 'Assistant'}:\n${message.text}`
  )).join('\n\n');
  const memory = previousSummary === undefined
    ? ''
    : `\n\n## Previous compact memory\n\n${previousSummary}`;
  return `${skill}${memory}\n\n## Conversation chunk\n\n${transcript}\n`;
};
