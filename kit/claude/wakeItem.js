'use strict';

const path = require('node:path');
const collect = require('../core/wake/collect');
const once = require('../core/wake/once');
const render = require('../core/wake/render');

const MAX_ITEM_BYTES = 9000;
const MAX_STDOUT_CHARACTERS = 9999;

function readInput(input) {
  return new Promise((resolve, reject) => {
    let raw = '';
    input.setEncoding('utf8');
    input.on('data', chunk => { raw += chunk; });
    input.once('error', reject);
    input.once('end', () => resolve(raw));
  });
}

function displayName(name, limit = 256) {
  const characters = Array.from(name);
  return characters.length <= limit ? name : `${characters.slice(0, Math.max(0, limit - 1)).join('')}…`;
}

function truncateUtf16(value, limit) {
  let length = 0;
  let output = '';
  for (const character of value) {
    if (length + character.length > limit) break;
    output += character;
    length += character.length;
  }
  return output;
}

function withSourcePath(text, result) {
  if (result.status !== 'truncated' || !result.path) return text;
  const marker = `[TRUNCATED: original ${result.originalBytes} bytes; included ${result.includedBytes} bytes]`;
  return text.replace(marker, `[TRUNCATED: original ${result.originalBytes} bytes; included ${result.includedBytes} bytes; full text: ${result.path}]`);
}

function outputFor(name, index, result) {
  return `第 ${index + 1} 项 · ${name}\n${withSourcePath(render([{ ...result, name }]), result)}`;
}

function fitOutput(item, index, result) {
  let fitted = { ...result };
  let nameLimit = 256;
  let name = displayName(item.name, nameLimit);
  let output = outputFor(name, index, fitted);
  while (output.length > MAX_STDOUT_CHARACTERS && nameLimit > 1) {
    nameLimit -= 1;
    name = displayName(item.name, nameLimit);
    output = outputFor(name, index, fitted);
  }
  if (output.length > MAX_STDOUT_CHARACTERS && fitted.status === 'ok') {
    fitted = {
      ...fitted,
      status: 'truncated',
      originalBytes: Buffer.byteLength(fitted.text),
      includedBytes: Buffer.byteLength(fitted.text),
    };
    output = outputFor(name, index, fitted);
  }
  while (output.length > MAX_STDOUT_CHARACTERS
      && fitted.status === 'truncated' && fitted.text.length) {
    const limit = Math.max(0, fitted.text.length - (output.length - MAX_STDOUT_CHARACTERS));
    fitted.text = truncateUtf16(fitted.text, limit);
    fitted.includedBytes = Buffer.byteLength(fitted.text);
    output = outputFor(name, index, fitted);
  }
  while (output.length > MAX_STDOUT_CHARACTERS
      && ['missing', 'error'].includes(fitted.status) && fitted.reason.length) {
    const limit = Math.max(0, fitted.reason.length - (output.length - MAX_STDOUT_CHARACTERS));
    fitted.reason = truncateUtf16(fitted.reason, limit);
    output = outputFor(name, index, fitted);
  }
  if (output.length > MAX_STDOUT_CHARACTERS) throw new Error('Wake item metadata exceeds Claude hook output limit');
  return output;
}

function itemState(sessionId, stateDirectory, index) {
  return once(sessionId, path.join(stateDirectory, `claude-item-${index}`));
}

function completeIfReady(sessionId, stateDirectory, total) {
  const complete = once(sessionId, path.join(stateDirectory, 'claude-complete'));
  if (!complete.injected && Array.from({ length: total }, (_, index) => (
    itemState(sessionId, stateDirectory, index).injected
  )).every(Boolean)) complete.mark();
}

function write(output, text) {
  return new Promise((resolve, reject) => {
    output.write(text, error => error ? reject(error) : resolve());
  });
}

async function wakeItem({
  args = process.argv.slice(2), input = process.stdin, output = process.stdout, error = process.stderr,
} = {}) {
  const [itemJson, stateDirectory, indexText, totalText, tag] = args;
  error.write(`${tag}\n`);
  const index = Number(indexText);
  const total = Number(totalText);
  if (!Number.isInteger(index) || index < 0 || !Number.isInteger(total) || total <= index) {
    throw new Error('Claude wake hook requires a valid item index and total');
  }
  const event = JSON.parse(await readInput(input));
  const sessionId = event.session_id;
  const complete = once(sessionId, path.join(stateDirectory, 'claude-complete'));
  if (complete.injected) return;
  const state = itemState(sessionId, stateDirectory, index);
  if (state.injected) {
    completeIfReady(sessionId, stateDirectory, total);
    return;
  }
  const configured = JSON.parse(itemJson);
  const item = { ...configured, maxBytes: Math.min(configured.maxBytes, MAX_ITEM_BYTES) };
  const result = collect([item])[0];
  await write(output, fitOutput(item, index, result));
  state.mark();
  completeIfReady(sessionId, stateDirectory, total);
}

if (require.main === module) {
  wakeItem().catch((failure) => {
    process.stderr.write(`${failure.stack || failure.message}\n`);
    process.exitCode = 1;
  });
}

module.exports = wakeItem;
