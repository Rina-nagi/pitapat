const sectionHeadings = require('./sectionHeadings');

module.exports = function validateSections(body, entryIds, finishReason) {
  if (typeof body !== 'string') throw new Error('Digest body must be a string');
  if (!(entryIds instanceof Set)) throw new Error('Digest entry ids must be a Set');

  const reasons = [];
  const headings = sectionHeadings();
  const matches = [...body.matchAll(/^## ([^\r\n]+)\s*$/gm)];
  const sections = new Map();
  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    const start = match.index + match[0].length;
    const end = index + 1 < matches.length ? matches[index + 1].index : body.length;
    const heading = match[1].trim();
    const bodies = sections.get(heading) || [];
    bodies.push(body.slice(start, end));
    sections.set(heading, bodies);
  }

  for (const heading of headings) {
    if (!sections.has(heading)) reasons.push(`Missing section: ${heading}`);
    else if (sections.get(heading).length > 1) reasons.push(`Duplicate section: ${heading}`);
  }

  for (const heading of [headings[1], headings[5]]) {
    const sectionBodies = sections.get(heading);
    if (!sectionBodies) continue;
    for (const section of sectionBodies) {
      for (const match of section.matchAll(/\[entry:([^\]\s]+)\]/g)) {
        if (!entryIds.has(match[1])) {
          reasons.push(`Section "${heading}" references unknown entry id "${match[1]}"`);
        }
      }
    }
  }

  if (finishReason !== 'stop') {
    reasons.push(`Generation ended with "${finishReason}" instead of "stop"`);
  }
  return { ok: reasons.length === 0, reasons };
};
