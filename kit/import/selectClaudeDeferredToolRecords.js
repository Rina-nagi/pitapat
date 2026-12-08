'use strict';

module.exports = function selectClaudeDeferredToolRecords(entries, sourceEntries) {
  const referencedNames = new Set();
  for (const row of entries) {
    if (!Array.isArray(row?.message?.content)) continue;
    for (const result of row.message.content) {
      if (result?.type !== 'tool_result' || !Array.isArray(result.content)) continue;
      for (const reference of result.content) {
        if (reference?.type === 'tool_reference' && typeof reference.tool_name === 'string') {
          referencedNames.add(reference.tool_name);
        }
      }
    }
  }

  const selected = new Set();
  for (const name of referencedNames) {
    for (let index = sourceEntries.length - 1; index >= 0; index -= 1) {
      const row = sourceEntries[index];
      if (row?.type !== 'attachment' || row.attachment?.type !== 'deferred_tools_record'
          || !Array.isArray(row.attachment.entries)) continue;
      if (row.attachment.entries.some(entry => entry?.name === name)) {
        selected.add(index);
        break;
      }
    }
  }

  return sourceEntries.filter((_row, index) => selected.has(index));
};
