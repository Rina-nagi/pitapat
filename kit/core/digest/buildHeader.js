module.exports = function buildHeader(fields) {
  const required = [
    'formatVersion',
    'compactionNumber',
    'time',
    'writer',
    'sessionId',
    'branchLeafId',
    'previousCompactionId',
    'firstKeptEntryId',
    'coveredStartId',
    'coveredEndId',
    'preCompactionTokens',
  ];
  const missing = required.filter((field) => (
    !fields
    || !Object.hasOwn(fields, field)
    || fields[field] === undefined
    || fields[field] === null
    || fields[field] === ''
  ));
  if (missing.length > 0) throw new Error(`Missing digest header fields: ${missing.join(', ')}`);

  return [
    `Format-Version: ${fields.formatVersion}`,
    `Compaction-Number: ${fields.compactionNumber}`,
    `Time: ${fields.time}`,
    `Writer: ${fields.writer}`,
    `Session-ID: ${fields.sessionId}`,
    `Branch-Leaf-ID: ${fields.branchLeafId}`,
    `Previous-Compaction-ID: ${fields.previousCompactionId}`,
    `First-Kept-Entry-ID: ${fields.firstKeptEntryId}`,
    `Covered-Entry-IDs: ${fields.coveredStartId}..${fields.coveredEndId}`,
    `Pre-Compaction-Tokens: ${fields.preCompactionTokens}`,
  ].join('\n');
};
