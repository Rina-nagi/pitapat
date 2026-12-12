const fs = require('node:fs');
const exportText = require('./exportText');
const isObject = require('./isObject');
const readHandleFromStart = require('./readHandleFromStart');
const wholeFileMessages = require('./wholeFileMessages');

function slice(handle, { start, end }) {
  const bytes = Buffer.alloc(end - start);
  const read = fs.readSync(handle, bytes, 0, bytes.length, start);
  try {
    return JSON.parse(bytes.subarray(0, read).toString('utf8'));
  } catch {
    return null;
  }
}

module.exports = function readWebExportConversation(handle, row, file) {
  if (row.range === null) {
    return wholeFileMessages(exportText(readHandleFromStart(handle)), file.modifiedAt);
  }
  const conversation = slice(handle, row.range);
  if (!isObject(conversation) || !row.format.matches(conversation)) return null;
  const id = row.format.id(conversation);
  if ((typeof id === 'string' && id ? id : null) !== row.id) return null;
  return row.format.flatten(conversation);
};
