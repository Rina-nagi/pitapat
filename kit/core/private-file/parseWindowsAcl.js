function parseWindowsAcl(text, paths) {
  const invalid = () => { throw new Error('Windows ACL output is incomplete or invalid'); };
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (lines.shift() !== 'VERSION\t1') invalid();
  const result = [];
  let facts = null;
  const fields = { CURRENT: 'currentSid', OWNER: 'ownerSid', DACL: 'daclPresent', PROTECTED: 'protected', COUNT: 'rawAceCount' };
  const sid = value => /^S-\d+(?:-\d+)+$/.test(value);
  for (const line of lines) {
    const parts = line.split('\t');
    if (parts[0] === 'FILE' && parts.length === 2 && !facts) {
      const bytes = Buffer.from(parts[1], 'base64');
      if (bytes.toString('base64') !== parts[1]) invalid();
      facts = { path: bytes.toString('utf8'), rules: [] };
    } else if (parts[0] === 'ACE' && parts.length === 8 && facts) {
      if (!parts[1] || !sid(parts[2]) || !/^-?\d+$/.test(parts[3])
          || !Number.isSafeInteger(Number(parts[3])) || !['True', 'False'].includes(parts[4])
          || !parts[5] || !parts[6] || !parts[7]) invalid();
      facts.rules.push({ type: parts[1], sid: parts[2], mask: Number(parts[3]), inherited: parts[4] === 'True', inheritance: parts[5], propagation: parts[6], rights: parts[7] });
    } else if (parts[0] === 'END' && parts.length === 1 && facts) {
      if (Object.values(fields).some(key => !Object.hasOwn(facts, key))) invalid();
      result.push(facts);
      facts = null;
    } else if (Object.hasOwn(fields, parts[0]) && parts.length === 2 && facts && !Object.hasOwn(facts, fields[parts[0]])) {
      if (parts[0] === 'CURRENT' || parts[0] === 'OWNER') {
        if (!sid(parts[1])) invalid();
        facts[fields[parts[0]]] = parts[1];
      } else if (parts[0] === 'COUNT') {
        if (!/^\d+$/.test(parts[1]) || !Number.isSafeInteger(Number(parts[1]))) invalid();
        facts.rawAceCount = Number(parts[1]);
      } else {
        if (!['True', 'False'].includes(parts[1])) invalid();
        facts[fields[parts[0]]] = parts[1] === 'True';
      }
    } else invalid();
  }
  if (facts || result.length !== paths.length || result.some((value, index) => value.path !== paths[index])) invalid();
  return result;
}

module.exports = parseWindowsAcl;
