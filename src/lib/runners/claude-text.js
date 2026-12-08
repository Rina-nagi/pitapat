'use strict';

const { stringValue } = require('./clip');

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return stringValue(content || '');
  return content.map((block) => (
    block && block.type === 'text' && typeof block.text === 'string'
      ? block.text
      : stringValue(block)
  )).join('');
}

function userMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('');
}

module.exports = { contentText, userMessageText };
