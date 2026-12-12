const exportElementRanges = require('./exportElementRanges');
const exportText = require('./exportText');
const isObject = require('./isObject');
const parseJson = require('./parseJson');
const readHandleFromStart = require('./readHandleFromStart');
const webExportFormats = require('./webExportFormats');
const wholeFileMessages = require('./wholeFileMessages');

function textOrNull(value) {
  return typeof value === 'string' && value ? value : null;
}

function containerOf(value, key) {
  if (key === null) return Array.isArray(value) ? value : null;
  return isObject(value) && Array.isArray(value[key]) ? value[key] : null;
}

function matchingFormat(value) {
  return webExportFormats.find((format) => {
    const list = containerOf(value, format.container);
    return list !== null && list.length > 0 && list.every((item) => isObject(item) && format.matches(item));
  }) ?? null;
}

function measured(messages) {
  return {
    messageCount: messages.length,
    estimatedTokens: messages.reduce((total, message) => total + message.estimatedTokens, 0),
  };
}

function conversationRows(bytes, value, format) {
  const list = containerOf(value, format.container);
  const ranges = exportElementRanges(bytes, format.container);
  if (ranges.length !== list.length) return null;
  const ids = new Set();
  const rows = [];
  list.forEach((conversation, index) => {
    const id = textOrNull(format.id(conversation));
    if (id !== null && ids.has(id)) return;
    if (id !== null) ids.add(id);
    rows.push({
      id,
      index,
      title: textOrNull(format.title(conversation)),
      createdAt: textOrNull(format.createdAt(conversation)),
      updatedAt: textOrNull(format.updatedAt(conversation)),
      range: ranges[index],
      format,
      ...measured(format.flatten(conversation)),
    });
  });
  return rows;
}

module.exports = function readWebExport(handle, file) {
  const bytes = readHandleFromStart(handle);
  const text = exportText(bytes);
  const parsed = parseJson(text);
  const format = parsed ? matchingFormat(parsed.value) : null;
  if (format) return conversationRows(bytes, parsed.value, format);
  const messages = wholeFileMessages(text, file.modifiedAt, parsed);
  if (!messages) return null;
  return [{
    id: null,
    index: 0,
    title: file.title,
    createdAt: file.modifiedAt,
    updatedAt: file.modifiedAt,
    range: null,
    format: null,
    ...measured(messages),
  }];
};
