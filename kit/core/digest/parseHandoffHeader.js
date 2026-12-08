module.exports = function parseHandoffHeader(content) {
  if (typeof content !== 'string') throw new Error('Handoff content must be a string');

  const firstSection = content.search(/^## /m);
  const header = firstSection === -1 ? content : content.slice(0, firstSection);
  const fields = [
    ['summary', 'Handoff-Summary'],
    ['searchTerms', 'Search-Terms'],
    ['sessionId', 'Session-ID'],
  ];
  const result = {};
  const invalid = [];

  for (const [name, label] of fields) {
    const prefix = `${label}:`;
    const values = header.split(/\r?\n/)
      .filter((line) => line.startsWith(prefix))
      .map((line) => line.slice(prefix.length).trim());
    if (values.length !== 1 || values[0].length === 0) invalid.push(label);
    else result[name] = values[0];
  }

  if (invalid.length > 0) {
    throw new Error(`Handoff header requires one non-empty line for: ${invalid.join(', ')}`);
  }
  return result;
};
