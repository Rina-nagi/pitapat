'use strict';

// Shared text helpers for the runners and the raw-event line. There used to be
// one copy of each inside every runner file; the raw row needed the same two.

function stringValue(value) {
  if (typeof value === 'string') return value;
  const json = JSON.stringify(value);
  return json === undefined ? String(value) : json;
}

function clipped(value, limit) {
  const characters = Array.from(stringValue(value));
  if (characters.length <= limit) return characters.join('');
  return `${characters.slice(0, limit).join('')}…(truncated)`;
}

// Text content of a tool result ({ content: [...] } or the array itself)
// joined to one string. Only blocks whose type and text are both known count;
// anything that is not an array-ish result yields ''. Same semantics the old
// per-runner resultText/contentText had.
function textBlocks(result) {
  const content = Array.isArray(result) ? result : (result && result.content);
  return (Array.isArray(content) ? content : [])
    .filter((block) => block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

module.exports = { stringValue, clipped, textBlocks };
