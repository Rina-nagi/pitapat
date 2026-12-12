const joinTurns = require('./joinTurns');

const USER_WORDS = ['user', 'human', 'you', 'me', 'prompt', '用户', '我', '问', '提问'];
const ASSISTANT_WORDS = [
  'assistant', 'ai', 'bot', 'response', 'chatgpt', 'gpt', 'claude', 'gemini', 'deepseek', 'grok', '助手', '答', '回答',
];
const WORD = `(${[...USER_WORDS, ...ASSISTANT_WORDS].join('|')})(?:\\s+said)?`;
const EMPHASIS = '(?:\\*\\*|__)?';
const COLON_LABEL = new RegExp(`^\\s{0,3}(?:#{1,6}\\s*)?${EMPHASIS}\\s*${WORD}\\s*${EMPHASIS}\\s*[:：]\\s*${EMPHASIS}\\s?(.*)$`, 'i');
const HEADING_LABEL = new RegExp(`^\\s{0,3}#{1,6}\\s*${EMPHASIS}\\s*${WORD}\\s*${EMPHASIS}\\s*$`, 'i');
const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const RULE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;

function labelOf(line) {
  const found = COLON_LABEL.exec(line) || HEADING_LABEL.exec(line);
  if (!found) return null;
  const role = USER_WORDS.includes(found[1].toLowerCase()) ? 'user' : 'assistant';
  return { role, rest: found[2] ?? '' };
}

function turnText(lines) {
  const kept = [...lines];
  while (kept.length > 0 && (!kept.at(-1).trim() || RULE.test(kept.at(-1)))) kept.pop();
  return kept.join('\n').trim();
}

module.exports = function messagesFromMarkdown(text, fallbackTimestamp) {
  const turns = [];
  let fence = null;
  for (const line of text.split(/\r?\n/)) {
    const marker = FENCE.exec(line)?.[1];
    const label = fence === null ? labelOf(line) : null;
    if (label) turns.push({ role: label.role, lines: [label.rest] });
    else if (turns.length > 0) turns.at(-1).lines.push(line);
    if (marker && fence === null) fence = marker[0];
    else if (marker && marker[0] === fence) fence = null;
  }
  const messages = joinTurns(turns.map(({ role, lines }) => ({
    role, text: turnText(lines), timestamp: fallbackTimestamp,
  })));
  const roles = new Set(messages.map((message) => message.role));
  return roles.has('user') && roles.has('assistant') ? messages : null;
};
