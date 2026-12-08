module.exports = function render(results) {
  if (!Array.isArray(results) || results.length === 0) {
    throw new Error('Wake rendering requires collected results');
  }

  const lines = [`Expected ${results.length} items: ${results.map((result) => result.name).join(', ')}`];
  const missing = [];
  const unreadable = [];
  const truncated = [];
  let delivered = 0;

  for (const result of results) {
    lines.push('', `## ${result.name}`);
    if (result.status === 'ok') {
      delivered += 1;
      lines.push(result.text);
    } else if (result.status === 'truncated') {
      delivered += 1;
      truncated.push(`${result.name} (${result.originalBytes} -> ${result.includedBytes} bytes)`);
      lines.push(
        result.text,
        `[TRUNCATED: original ${result.originalBytes} bytes; included ${result.includedBytes} bytes]`,
      );
    } else if (result.status === 'missing') {
      missing.push(result.name);
      lines.push(`[MISSING: ${result.reason}]`);
    } else if (result.status === 'error') {
      unreadable.push(`${result.name} (${result.reason})`);
      lines.push(`[UNREADABLE: ${result.reason}]`);
    } else {
      throw new Error(`Wake item "${result.name}" has unknown status "${result.status}"`);
    }
  }

  lines.push(
    '',
    `Delivered ${delivered}/${results.length} items. Missing: ${missing.join(', ') || 'none'}. Unreadable: ${unreadable.join(', ') || 'none'}. Truncated: ${truncated.join(', ') || 'none'}.`,
  );
  return lines.join('\n');
};
