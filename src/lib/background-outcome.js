const CLAUDE_TEXT_RULES = [
  { pattern: /was stopped after reaching its background time limit\s*$/i, outcome: 'timed_out' },
  { pattern: /didn't finish before the previous session ended\s*$/i, outcome: 'stopped' },
];

const COUNTED_ITEM = /^(\d+) ([A-Za-z]+)$/;

const SUMMARY_LINE_PARSERS = [nodeFailed, jestFailed, vitestFailed, pytestFailed];

const EXIT_CODE_RULES = [
  /\(exit code (-?\d+)(?::[^)]*)?\)\s*$/i,
  /\(exit (-?\d+)\)\s*$/i,
  /with exit code (-?\d+)\s*$/i,
];

function summaryOutcome(summary) {
  for (const rule of CLAUDE_TEXT_RULES) {
    if (rule.pattern.test(summary)) return rule.outcome;
  }
  return null;
}

function piOutcome(status) {
  if (status === 'completed') return 'ok';
  if (status === 'failed') return 'exit_error';
  if (status === 'stopped' || status === 'cancelled' || status === 'canceled') return 'stopped';
  if (status === 'timed_out') return 'timed_out';
  if (status === 'output_limit') return 'output_limit';
  return null;
}

function agentOutcome(status, summary) {
  const fromText = summaryOutcome(summary);
  if (status === 'completed') return 'ok';
  if (status === 'failed') return fromText || 'exit_error';
  if (status === 'stopped' || status === 'cancelled' || status === 'canceled' || status === 'killed') {
    return fromText || 'stopped';
  }
  return fromText;
}

function outcomeFor(kind, status, summary) {
  if (typeof status !== 'string') return summaryOutcome(summary);
  return kind === 'pi' ? piOutcome(status) : agentOutcome(status, summary);
}

function exitCodeFrom(kind, exitCode, summary) {
  if (Number.isInteger(exitCode)) return exitCode;
  if (kind === 'pi') return null;
  for (const rule of EXIT_CODE_RULES) {
    const coded = rule.exec(summary);
    if (coded) return Number(coded[1]);
  }
  return null;
}

function countedItem(text) {
  const match = COUNTED_ITEM.exec(text.trim());
  return match ? { count: Number(match[1]), word: match[2].toLowerCase() } : null;
}

function failedAmong(items) {
  const failed = items.find(item => item.word === 'failed');
  return failed ? failed.count : 0;
}

function countedItems(body, separator) {
  const items = body.split(separator).map(countedItem);
  return items.some(item => !item) ? null : items;
}

function nodeFailed(text) {
  const match = /^ℹ fail (\d+)$/.exec(text) || /^# fail (\d+)$/.exec(text);
  return match ? Number(match[1]) : null;
}

function jestFailed(text) {
  const rest = /^Tests:(.*)$/.exec(text);
  if (!rest) return null;
  const items = countedItems(rest[1], ',');
  if (!items || items[items.length - 1].word !== 'total') return null;
  return failedAmong(items);
}

function vitestFailed(text) {
  const match = /^Tests\s+(.+?)\s+\(\d+\)$/.exec(text);
  if (!match) return null;
  const items = countedItems(match[1], '|');
  return items ? failedAmong(items) : null;
}

function pytestFailed(text) {
  const stripped = text.replace(/^=+\s*/, '').replace(/\s*=+$/, '');
  const match = /^(.*)\s+in\s+[\d.]+s(?:\s*\([^)]*\))?$/.exec(stripped);
  if (!match) return null;
  const items = countedItems(match[1], ',');
  return items ? failedAmong(items) : null;
}

function failedTestsOnLine(line) {
  const text = line.trim();
  for (const parser of SUMMARY_LINE_PARSERS) {
    const count = parser(text);
    if (count !== null) return count;
  }
  return null;
}

function failedTestsIn(tail) {
  let found = null;
  for (const line of tail.split('\n')) {
    const count = failedTestsOnLine(line);
    if (count !== null) found = count;
  }
  return found;
}

function backgroundOutcome(signal = {}, outputTail = null) {
  const kind = signal.kind === 'pi' ? 'pi' : 'agent';
  const summary = typeof signal.summary === 'string' ? signal.summary : '';
  const exitCode = exitCodeFrom(kind, signal.exitCode, summary);
  const outcome = outcomeFor(kind, signal.status, summary);
  const failedTests = outcome === 'exit_error' && Number.isInteger(exitCode) && exitCode !== 0
    && typeof outputTail === 'string' ? failedTestsIn(outputTail) : null;
  if (!failedTests) return { outcome, exitCode, failedTests: null };
  return { outcome: 'tests_failed', exitCode, failedTests };
}

module.exports = backgroundOutcome;