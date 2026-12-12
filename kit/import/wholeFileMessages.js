const messagesFromMarkdown = require('./messagesFromMarkdown');
const messagesFromRecords = require('./messagesFromRecords');
const parseJson = require('./parseJson');

function jsonLines(text) {
  const records = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = parseJson(line);
    if (!parsed) return null;
    records.push(parsed.value);
  }
  return records;
}

module.exports = function wholeFileMessages(text, fallbackTimestamp, parsed = parseJson(text)) {
  if (parsed) return Array.isArray(parsed.value) ? messagesFromRecords(parsed.value, fallbackTimestamp) : null;
  const records = jsonLines(text);
  return records ? messagesFromRecords(records, fallbackTimestamp) : messagesFromMarkdown(text, fallbackTimestamp);
};
