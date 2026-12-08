'use strict';

/*
 * Reduce recordings made by the real CLIs to reviewable, deterministic
 * fixtures. The CLI run and its fake-upstream log stay outside the tree;
 * this script copies rows and complete request messages, then scrubs paths.
 */
const fs = require('node:fs');
const path = require('node:path');

const piCases = [
  ['direct', 'pi-direct.jsonl', 'OLD-FOLLOWUP', 3],
  ['compaction', 'pi-compaction.jsonl', 'POST-WASH-PROBE', 6],
  ['branch', 'pi-branch.jsonl', 'BRANCH-NEW', 3],
];

function readJsonLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function scrub(value) {
  if (typeof value === 'string') {
    return value
      .replaceAll(/\/Users\/[^/\s]+/g, '/fixture/user')
      .replaceAll(/-Users-[^\/\s"]+/g, '-Users-user-workspace')
      .replaceAll(/\/private\/tmp\/[^/\s]+/g, '/fixture/tmp')
      .replaceAll(/\/tmp\/mou259-[^/\s"]+/g, '/fixture/tmp')
      .replaceAll(/-private-tmp-mou259-[^/\s"]+/g, '-fixture-tmp-workspace')
      .replaceAll(/\/private\/var\/folders\/[^\s"]+/g, '/fixture/tmp/pi-work');
  }
  if (Array.isArray(value)) return value.map(scrub);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrub(item)]));
  }
  return value;
}

function minimalClaudeRow(row) {
  if (row?.type === 'attachment' && row.attachment?.type === 'deferred_tools_record') {
    return scrub(row);
  }
  const keys = [
    'type', 'uuid', 'parentUuid', 'isSidechain', 'isMeta', 'isCompactSummary',
    'message', 'subtype', 'logicalParentUuid', 'compactMetadata',
    'lastPrompt', 'leafUuid', 'timestamp',
  ];
  return scrub(Object.fromEntries(keys
    .filter(key => row[key] !== undefined)
    .map(key => [key, row[key]])));
}

function firstMarkerIndex(rows, marker) {
  const needle = marker.startsWith('MARK-probe-') ? marker : `MARK-probe-${marker}`;
  const index = rows.findIndex(row => JSON.stringify(row).includes(needle));
  if (index < 0) throw new Error(`missing input marker: ${marker}`);
  return index;
}

function endpointIndex(rows, marker, beforeProbe = false) {
  const probe = marker.startsWith('MARK-probe-') ? marker : `MARK-probe-${marker}`;
  if (!beforeProbe) {
    const prompts = rows
      .map((row, index) => ({ row, index }))
      .filter(({ row }) => row.type === 'last-prompt'
        && row.lastPrompt?.startsWith(probe));
    if (!prompts.length) throw new Error(`missing endpoint: ${marker}`);
    return prompts.at(-1).index;
  }
  const probeIndex = firstMarkerIndex(rows, probe);
  const prior = rows
    .map((row, index) => ({ row, index }))
    .filter(({ row, index }) => row.type === 'last-prompt' && index < probeIndex);
  if (!prior.length) throw new Error(`missing endpoint before probe: ${marker}`);
  return prior.at(-1).index;
}

function requestFor(logs, marker, number) {
  if (!marker) return null;
  const probe = marker.startsWith('MARK-') ? marker : `MARK-probe-${marker}`;
  const requests = logs.flatMap(log => readJsonLines(log))
    .filter(row => (number === undefined || row.n === number)
      && activeUserText(row.body?.messages || []).includes(probe));
  if (!requests.length) throw new Error(`missing request: ${marker}`);
  const request = requests.at(-1);
  return scrub({ number: request.n, path: request.path, messages: request.body.messages });
}

function activeUserText(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== 'user') continue;
    if (typeof message.content === 'string') return message.content;
    const text = Array.isArray(message.content)
      ? message.content.filter(block => block?.type === 'text').map(block => block.text).join('\n')
      : '';
    if (text) return text;
  }
  return '';
}

function requestMatching(log, marker, number) {
  const requests = readJsonLines(log)
    .filter(row => (number === undefined || row.n === number)
      && JSON.stringify(row.body?.messages || []).includes(marker));
  if (!requests.length) throw new Error(`missing Pi request containing: ${marker}`);
  const request = requests.at(-1);
  return scrub({ number: request.n, path: request.path, messages: request.body.messages });
}

function writeClaudeCase(output, source, marker, beforeProbe = false) {
  const rows = readJsonLines(source);
  const end = endpointIndex(rows, marker, beforeProbe);
  const selected = rows.slice(0, end + 1)
    .filter(row => row.type === 'last-prompt' || row.uuid)
    .filter(row => ['user', 'assistant', 'attachment', 'system', 'last-prompt'].includes(row.type));
  fs.writeFileSync(output, `${selected.map(row => JSON.stringify(minimalClaudeRow(row))).join('\n')}\n`);
}

function responseRowCount(rows, marker) {
  const start = firstMarkerIndex(rows, marker);
  const end = endpointIndex(rows, marker);
  const selected = rows.slice(start, end + 1);
  const lastUser = selected.findLastIndex(row => row.message?.role === 'user');
  const count = selected.slice(lastUser + 1)
    .filter(row => row.type === 'assistant' && row.message).length;
  if (count === 0) throw new Error(`missing response rows: ${marker}`);
  return count;
}

function writeClaudeInput(output, source, marker = null) {
  const rows = readJsonLines(source);
  const inputEnd = marker === null ? rows.length : firstMarkerIndex(rows, marker);
  fs.writeFileSync(output, `${rows.slice(0, inputEnd).map(minimalClaudeRow).map(row => JSON.stringify(row)).join('\n')}\n`);
}

function writePiCase(output, source) {
  const rows = readJsonLines(source).map(scrub);
  fs.writeFileSync(output, `${rows.map(row => JSON.stringify(row)).join('\n')}\n`);
}

function writePiInput(output, source, marker) {
  const rows = readJsonLines(source);
  const inputEnd = firstMarkerIndex(rows, marker);
  const byId = new Map(rows.slice(1).map(row => [row.id, row]));
  const path = [];
  let current = rows[inputEnd];
  while (current?.parentId !== null && current?.parentId !== undefined) {
    current = byId.get(current.parentId);
    if (!current) throw new Error(`missing pre-probe parent: ${marker}`);
    path.push(current);
  }
  path.reverse();
  fs.writeFileSync(output, `${[rows[0], ...path].map(row => JSON.stringify(scrub(row))).join('\n')}\n`);
}

function parseArgs(argv) {
  const values = {};
  for (let index = 2; index < argv.length; index += 2) values[argv[index].slice(2)] = argv[index + 1];
  return values;
}

function reduceRecordingManifest(args) {
  const outputDir = args.output;
  const inputDir = path.join(outputDir, 'inputs');
  const existingManifestPath = path.join(outputDir, 'recordings.json');
  const existingManifest = fs.existsSync(existingManifestPath)
    ? JSON.parse(fs.readFileSync(existingManifestPath, 'utf8'))
    : null;
  fs.mkdirSync(outputDir, { recursive: true });
  fs.mkdirSync(inputDir, { recursive: true });
  const manifest = existingManifest || {
      format: 3,
      generatedBy: {
        script: 'record-session-tail.js', pi: '0.87.0', claude: '2.1.304',
        source: 'real Pi/Claude CLI with a local fake upstream; fake keys only; no provider token',
      },
      pi: { cases: {} },
      claude: { cases: {} },
    };
  manifest.generatedBy = {
    script: 'record-session-tail.js', pi: '0.87.0', claude: '2.1.304',
    source: 'real Pi/Claude CLI with a local fake upstream; fake keys only; no provider token',
  };
  manifest.pi ??= { cases: {} };
  manifest.claude ??= { cases: {} };
  manifest.pi.cases ??= {};
  manifest.claude.cases ??= {};

  if (args.runtimeManifest) {
    const sourceManifestPath = path.resolve(args.runtimeManifest);
    const sourceRoot = path.dirname(sourceManifestPath);
    const sourceManifest = JSON.parse(fs.readFileSync(sourceManifestPath, 'utf8'));
    const claudeLog = path.resolve(sourceRoot, sourceManifest.claude.log);
    manifest.claude.cases = {};
    for (const [name, sourceCase] of Object.entries(sourceManifest.claude.cases)) {
      const source = path.resolve(sourceRoot, sourceCase.session);
      const marker = sourceCase.probe;
      const sourceRows = readJsonLines(source);
      writeClaudeCase(
        path.join(outputDir, `claude-${name}.jsonl`),
        source,
        marker,
        sourceCase.sourceOnly === true,
      );
      writeClaudeInput(
        path.join(inputDir, `claude-${name}.jsonl`),
        sourceCase.input ? path.resolve(sourceRoot, sourceCase.input) : source,
        sourceCase.input ? null : marker,
      );
      manifest.claude.cases[name] = {
        session: `claude-${name}.jsonl`,
        input: `inputs/claude-${name}.jsonl`,
        probe: marker,
        request: sourceCase.sourceOnly ? null : requestFor([claudeLog], marker),
        trailingRows: sourceCase.sourceOnly ? 1 : responseRowCount(sourceRows, marker),
        ...(sourceCase.sourceOnly ? { sourceOnly: true } : {}),
        ...(sourceCase.expectedToolResultOrder
          ? { expectedToolResultOrder: sourceCase.expectedToolResultOrder }
          : {}),
        ...(sourceCase.roundTripProbe ? {
          roundTripProbe: sourceCase.roundTripProbe,
          roundTripSummary: sourceCase.roundTripSummary,
          roundTripRequest: requestFor([claudeLog], sourceCase.roundTripProbe),
          deferredToolRecords: sourceCase.deferredToolRecords,
        } : {}),
      };
    }
  }

  if (args.piSourceDir) {
    for (const [name, sourceName, marker, number] of piCases) {
      writePiCase(path.join(outputDir, `pi-${name}.jsonl`), path.join(args.piSourceDir, sourceName));
      writePiInput(
        path.join(inputDir, `pi-${name}.jsonl`),
        path.join(args.piSourceDir, sourceName),
        marker,
      );
      const requestLog = name === 'branch' ? args.piBranchLog : args.piLog;
      manifest.pi.cases[name] = {
        session: `pi-${name}.jsonl`,
        input: `inputs/pi-${name}.jsonl`,
        probe: marker,
        request: requestLog
          ? requestMatching(requestLog, marker, number)
          : existingManifest?.pi?.cases?.[name]?.request ?? null,
      };
    }
  }

  fs.writeFileSync(path.join(outputDir, 'recordings.json'), `${JSON.stringify(manifest, null, 2)}\n`);
}

function main() {
  reduceRecordingManifest(parseArgs(process.argv));
}

if (require.main === module) main();

module.exports = {
  main, reduceRecordingManifest, scrub, minimalClaudeRow, writeClaudeCase, writePiCase,
};
