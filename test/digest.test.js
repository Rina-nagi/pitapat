const test = require('node:test');
const assert = require('node:assert');
const buildHeader = require('../kit/core/digest/buildHeader');
const sectionHeadings = require('../kit/core/digest/sectionHeadings');
const selectExcerpts = require('../kit/core/digest/selectExcerpts');
const validateSections = require('../kit/core/digest/validateSections');

const HEADINGS = sectionHeadings();

function entry(id, source, text = id) {
  return { id, time: '2026-01-01T00:00:00Z', role: 'user', source, text, truncated: false };
}

function body(overrides = {}) {
  return HEADINGS.map((heading) => `## ${heading}\n${overrides[heading] || 'None.'}`).join('\n\n');
}

function headerFields() {
  return {
    formatVersion: 1,
    compactionNumber: 2,
    time: '2026-01-02T03:04:05Z',
    writer: 'worker/model',
    sessionId: 'session-1',
    branchLeafId: 'leaf-9',
    previousCompactionId: 'compaction-1',
    firstKeptEntryId: 'entry-20',
    coveredStartId: 'entry-1',
    coveredEndId: 'entry-19',
    preCompactionTokens: 12345,
  };
}

test('pinned excerpts survive a zero-byte recent budget while recent entries are evicted', () => {
  const entries = [entry('old-limit', 'human'), entry('new-note', 'human'), entry('cutoff', 'system')];
  const result = selectExcerpts(entries, 'cutoff', [], ['old-limit'], 0);
  assert.deepEqual(result.pinned.map((item) => item.id), ['old-limit']);
  assert.deepEqual(result.recent, []);
});

test('current entries replace inherited excerpts with the same id exactly once', () => {
  const previous = [entry('same', 'human', 'inherited')];
  const entries = [entry('same', 'human', 'authoritative'), entry('cutoff', 'system')];
  const result = selectExcerpts(entries, 'cutoff', previous, [], 100);
  assert.deepEqual(result.recent.map((item) => item.id), ['same']);
  assert.equal(result.recent[0].text, 'authoritative');
});

test('a current duplicate takes its current chronological position before budget selection', () => {
  const old = { ...entry('old', 'human', 'old!'), time: '2026-01-01T00:00:00Z' };
  const recent = { ...entry('new', 'human', 'new!'), time: '2026-01-02T00:00:00Z' };
  const cutoff = { ...entry('cutoff', 'system'), time: '2026-01-03T00:00:00Z' };
  const result = selectExcerpts([old, recent, cutoff], 'cutoff', [recent], [], 4);
  assert.deepEqual(result.recent.map((item) => item.id), ['new']);

  const roomy = selectExcerpts([old, recent, cutoff], 'cutoff', [recent], [], 8);
  assert.deepEqual(roomy.recent.map((item) => item.id), ['old', 'new']);
});

test('entries at or after the compaction cutoff are not excerpted', () => {
  const entries = [
    entry('before', 'human'),
    entry('cutoff', 'system'),
    entry('after', 'human'),
  ];
  const result = selectExcerpts(entries, 'cutoff', [], [], 100);
  assert.deepEqual(result.recent.map((item) => item.id), ['before']);
});

test('recent excerpts include human, peer, and unknown sources but exclude system', () => {
  const entries = [
    entry('human', 'human'),
    entry('peer', 'peer:worker'),
    entry('unknown', 'unknown'),
    entry('system', 'system'),
    entry('cutoff', 'system'),
  ];
  const result = selectExcerpts(entries, 'cutoff', [], [], 100);
  assert.deepEqual(result.recent.map((item) => [item.id, item.source]), [
    ['human', 'human'],
    ['peer', 'peer:worker'],
    ['unknown', 'unknown'],
  ]);
});

test('a pinned id unavailable before the cutoff is marked needs-reread', () => {
  const result = selectExcerpts([entry('cutoff', 'system')], 'cutoff', [], ['missing'], 100);
  assert.deepEqual(result.pinned, [{
    id: 'missing',
    status: 'needs-reread',
    reason: 'Pinned entry is unavailable before the compaction cutoff',
  }]);
});

test('a missing pinned marker survives a second selection while the source remains unavailable', () => {
  const cutoff = entry('cutoff', 'system');
  const first = selectExcerpts([cutoff], 'cutoff', [], ['missing'], 100);
  const inherited = [...first.pinned, ...first.recent];
  const second = selectExcerpts([cutoff], 'cutoff', inherited, ['missing'], 100);
  assert.deepEqual(second.pinned, first.pinned);
});

test('a current source replaces an inherited missing pinned marker', () => {
  const cutoff = { ...entry('cutoff', 'system'), time: '2026-01-02T00:00:00Z' };
  const first = selectExcerpts([cutoff], 'cutoff', [], ['missing'], 100);
  const inherited = [...first.pinned, ...first.recent];
  const restored = {
    ...entry('missing', 'human', 'Recovered original requirement'),
    time: '2026-01-01T00:00:00Z',
  };
  const second = selectExcerpts([restored, cutoff], 'cutoff', inherited, ['missing'], 100);
  assert.equal(second.pinned[0].text, 'Recovered original requirement');
  assert.equal(second.pinned[0].status, 'complete');
});

test('an inherited needs-reread marker without its reason is rejected', () => {
  const cutoff = entry('cutoff', 'system');
  assert.throws(
    () => selectExcerpts(
      [cutoff],
      'cutoff',
      [{ id: 'missing', status: 'needs-reread' }],
      ['missing'],
      100,
    ),
    /Inherited excerpts require entry fields or a needs-reread marker/,
  );
});

test('recent selection prefers newer whole entries and restores chronological order', () => {
  const entries = [
    { ...entry('old', 'human', 'old!'), time: '2026-01-01T00:00:00Z' },
    { ...entry('new', 'human', 'new'), time: '2026-01-02T00:00:00Z' },
    { ...entry('cutoff', 'system'), time: '2026-01-03T00:00:00Z' },
  ];
  const tight = selectExcerpts(entries, 'cutoff', [], [], 3);
  assert.deepEqual(tight.recent.map((item) => item.id), ['new']);

  const roomy = selectExcerpts(entries, 'cutoff', [], [], 7);
  assert.deepEqual(roomy.recent.map((item) => item.id), ['old', 'new']);
});

test('one entry larger than the whole budget is marked as a tail-omitting excerpt', () => {
  const entries = [entry('long', 'human', 'abcdefghij'), entry('cutoff', 'system')];
  const result = selectExcerpts(entries, 'cutoff', [], [], 4);
  assert.deepEqual(result.recent[0], {
    ...entries[0],
    text: 'abcd',
    status: 'excerpt',
    originalBytes: 10,
    includedBytes: 4,
    omitted: 'tail',
  });
});

test('an inherited excerpt stays incomplete and keeps its original length across selections', () => {
  const entries = [entry('long', 'human', 'abcdefghij'), entry('cutoff', 'system')];
  const first = selectExcerpts(entries, 'cutoff', [], [], 4).recent;

  const roomy = selectExcerpts([entries[1]], 'cutoff', first, [], 100);
  assert.equal(roomy.recent[0].status, 'excerpt');
  assert.equal(roomy.recent[0].originalBytes, 10);

  const pinned = selectExcerpts([entries[1]], 'cutoff', first, ['long'], 100);
  assert.equal(pinned.pinned[0].status, 'excerpt');
  assert.equal(pinned.pinned[0].originalBytes, 10);

  const tighter = selectExcerpts([entries[1]], 'cutoff', first, [], 2);
  assert.equal(tighter.recent[0].text, 'ab');
  assert.equal(tighter.recent[0].originalBytes, 10);
  assert.equal(tighter.recent[0].includedBytes, 2);
});

test('a source-truncated entry remains needs-reread even when the recent budget truncates it again', () => {
  const truncated = { ...entry('partial', 'human', 'abcd'), truncated: true };
  const cutoff = entry('cutoff', 'system');

  const roomy = selectExcerpts([truncated, cutoff], 'cutoff', [], [], 100);
  assert.equal(roomy.recent[0].status, 'needs-reread');

  const tighter = selectExcerpts([truncated, cutoff], 'cutoff', [], [], 2);
  assert.equal(tighter.recent[0].status, 'needs-reread');
  assert.equal(tighter.recent[0].text, 'ab');
  assert.equal(Object.hasOwn(tighter.recent[0], 'originalBytes'), false);
});

test('the recent budget counts UTF-8 bytes without splitting a character', () => {
  const entries = [entry('long', 'human', '\u00e9\u00e9\u00e9'), entry('cutoff', 'system')];
  const result = selectExcerpts(entries, 'cutoff', [], [], 3);
  assert.equal(result.recent[0].text, '\u00e9');
  assert.equal(result.recent[0].originalBytes, 6);
  assert.equal(result.recent[0].includedBytes, 2);
});

test('buildHeader renders every required machine field', () => {
  assert.equal(buildHeader(headerFields()), [
    'Format-Version: 1',
    'Compaction-Number: 2',
    'Time: 2026-01-02T03:04:05Z',
    'Writer: worker/model',
    'Session-ID: session-1',
    'Branch-Leaf-ID: leaf-9',
    'Previous-Compaction-ID: compaction-1',
    'First-Kept-Entry-ID: entry-20',
    'Covered-Entry-IDs: entry-1..entry-19',
    'Pre-Compaction-Tokens: 12345',
  ].join('\n'));
});

for (const field of Object.keys(headerFields())) {
  test(`buildHeader names the missing ${field} field`, () => {
    const fields = headerFields();
    delete fields[field];
    assert.throws(() => buildHeader(fields), new RegExp(`Missing digest header fields: ${field}`));
  });
}

test('validateSections accepts all seven headings, valid references, and a normal stop', () => {
  const result = validateSections(body({
    'Allowed and Forbidden Actions': 'Allowed by [entry:permission-1].',
    'Key Decisions and Rationale': 'Decided at [entry:decision-1].',
  }), new Set(['permission-1', 'decision-1']), 'stop');
  assert.deepEqual(result, { ok: true, reasons: [] });
});

for (const heading of HEADINGS) {
  test(`validateSections reports the missing ${heading} section`, () => {
    const incomplete = HEADINGS.filter((candidate) => candidate !== heading)
      .map((candidate) => `## ${candidate}\nNone.`)
      .join('\n\n');
    const result = validateSections(incomplete, new Set(), 'stop');
    assert.equal(result.ok, false);
    assert.deepEqual(result.reasons, [`Missing section: ${heading}`]);
  });
}

test('validateSections rejects an unknown permission reference', () => {
  const result = validateSections(
    body({ 'Allowed and Forbidden Actions': 'Allowed by [entry:not-found].' }),
    new Set(),
    'stop',
  );
  assert.deepEqual(result.reasons, [
    'Section "Allowed and Forbidden Actions" references unknown entry id "not-found"',
  ]);
});

test('validateSections rejects an unknown key-decision reference', () => {
  const result = validateSections(
    body({ 'Key Decisions and Rationale': 'Decided at [entry:not-found].' }),
    new Set(),
    'stop',
  );
  assert.deepEqual(result.reasons, [
    'Section "Key Decisions and Rationale" references unknown entry id "not-found"',
  ]);
});

test('validateSections rejects duplicate required sections and checks every duplicate body', () => {
  const duplicate = `${body({
    'Allowed and Forbidden Actions': 'Allowed by [entry:not-found].',
  })}\n\n## Allowed and Forbidden Actions\nNone.`;
  const result = validateSections(duplicate, new Set(), 'stop');
  assert.deepEqual(result.reasons, [
    'Duplicate section: Allowed and Forbidden Actions',
    'Section "Allowed and Forbidden Actions" references unknown entry id "not-found"',
  ]);
});

test('validateSections rejects a truncated generation finish reason', () => {
  const result = validateSections(body(), new Set(), 'length');
  assert.deepEqual(result, {
    ok: false,
    reasons: ['Generation ended with "length" instead of "stop"'],
  });
});

test('validateSections does not impose a body length limit', () => {
  const result = validateSections(body({ 'Current Work': 'x'.repeat(100_000) }), new Set(), 'stop');
  assert.deepEqual(result, { ok: true, reasons: [] });
});
