const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const parseHandoffHeader = require('./parseHandoffHeader');

module.exports = function buildCatalog(directory, recentLines) {
  if (typeof directory !== 'string' || directory.length === 0) {
    throw new Error('Catalog building requires a handoff directory');
  }
  if (recentLines !== undefined && (!Number.isInteger(recentLines) || recentLines <= 0)) {
    throw new Error('Recent catalog line count must be a positive integer');
  }

  let handoffs;
  try {
    handoffs = fs.readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^handoff-\d{4}-\d{2}-\d{2}-\d{4}\.md$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => right.localeCompare(left));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to scan handoff directory "${directory}": ${reason}`);
  }

  const lines = handoffs.map((filename) => {
    const match = filename.match(/^handoff-(\d{4}-\d{2}-\d{2})-(\d{2})(\d{2})\.md$/);
    const date = `${match[1]} ${match[2]}:${match[3]}`;
    try {
      const content = fs.readFileSync(path.join(directory, filename), 'utf8');
      const header = parseHandoffHeader(content);
      return `- ${filename} | Date: ${date} | Session-ID: ${header.sessionId} | ${header.summary} | Search-Terms: ${header.searchTerms}`;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return `- ${filename} | Date: ${date} | Header unreadable: ${reason}`;
    }
  });

  const fullText = `# Handoff Catalog\n\n${lines.join('\n')}${lines.length > 0 ? '\n' : ''}`;
  const catalogPath = path.resolve(directory, 'catalog.md');
  const temporary = path.join(directory, `.catalog.${crypto.randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temporary, fullText, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, catalogPath);
  } catch (error) {
    try {
      fs.unlinkSync(temporary);
    } catch (cleanupError) {
      if (!cleanupError || cleanupError.code !== 'ENOENT') throw cleanupError;
    }
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Unable to write handoff catalog "${catalogPath}": ${reason}`);
  }

  if (recentLines === undefined || recentLines >= lines.length) return fullText;
  return [
    '# Handoff Catalog',
    '',
    `Showing newest ${recentLines} of ${lines.length} catalog lines. Full catalog: ${catalogPath}`,
    '',
    ...lines.slice(0, recentLines),
    '',
  ].join('\n');
};
