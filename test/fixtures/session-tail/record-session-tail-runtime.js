'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { startFakeUpstream } = require('./fake-upstream');
const readSessionTail = require('../../../kit/import/readSessionTail');
const toClaudeCodeSession = require('../../../kit/import/toClaudeCodeSession');
const toPiSession = require('../../../kit/import/toPiSession');
const { packageDirectory } = require('../../../src/lib/PiPackage');
const { createClaudeSeedCases } = require('./claude-recording-cases');
const { reduceRecordingManifest } = require('./record-session-tail');

const PI = require('node:path').resolve(
  __dirname, '../../../desktop/node_modules/@earendil-works/pi-coding-agent/dist/index.js',
);
const CLAUDE = '/opt/homebrew/bin/claude';
const PI_VERSION = '0.87.0';
const CLAUDE_VERSION = '2.1.304';
const CLAUDE_PROBE = 's8-stop-hook';

function parseArgs(argv) {
  const args = { output: path.join(process.cwd(), 'mou259-field-evidence') };
  for (let index = 2; index < argv.length; index += 1) {
    if (argv[index] === '--output') args.output = argv[++index];
    if (argv[index] === '--recorded-output') args.recordedOutput = argv[++index];
  }
  return args;
}

function mkdir(directory) {
  fs.mkdirSync(directory, { recursive: true });
  return directory;
}

function writeJson(file, value) {
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

function rows(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function rowSummary(file, runner) {
  const sourceRows = rows(file);
  const counts = {};
  const subtypes = {};
  for (const row of sourceRows) {
    counts[row.type] = (counts[row.type] || 0) + 1;
    if (row.subtype) subtypes[`${row.type}/${row.subtype}`] = (subtypes[`${row.type}/${row.subtype}`] || 0) + 1;
  }
  let reader;
  let readError = null;
  try {
    reader = readSessionTail(file, runner, runner === 'pi'
      ? { piPackageDirectory: packageDirectory(PI) }
      : {});
  } catch (error) {
    readError = error.message;
  }
  return {
    rows: sourceRows.length,
    types: counts,
    subtypes,
    readerEntries: reader?.entries.length ?? null,
    readerEstimatedTokens: reader?.estimatedTokens ?? null,
    readError,
  };
}

function nativePiProjection(file, root) {
  const piDirectory = packageDirectory(PI);
  const pi = require(path.join(piDirectory, 'dist', 'index.js'));
  return pi.SessionManager.open(file, path.join(root, 'native-sessions'))
    .buildSessionProjection();
}

function nativePiReference(file, root) {
  const piDirectory = packageDirectory(PI);
  const pi = require(path.join(piDirectory, 'dist', 'index.js'));
  const referenceDirectory = mkdir(path.join(root, 'native-reference'));
  const referenceFile = path.join(referenceDirectory, path.basename(file));
  fs.copyFileSync(file, referenceFile);
  const session = pi.SessionManager.open(referenceFile, path.join(root, 'native-reference-sessions'));
  const projection = session.buildSessionProjection();
  const sourceEntries = projection.entries.map(entry => entry.sourceEntry);
  const startIndex = sourceEntries[0]?.type === 'compaction' ? 1 : 0;
  const cutPoint = pi.findCutPoint(sourceEntries, startIndex, sourceEntries.length, 20_000);
  const firstKeptEntry = sourceEntries[cutPoint.firstKeptEntryIndex];
  if (!firstKeptEntry) {
    return {
      entries: [], projectedMessages: [],
      cutPoint: { firstKeptEntryId: null, firstKeptRole: null, isSplitTurn: false },
    };
  }
  const activePath = session.getBranch();
  const activeStartIndex = activePath.findIndex(entry => entry.id === firstKeptEntry.id);
  if (activeStartIndex < 0) throw new Error('Pi native reference cut point is not on the active path');
  session.appendCompaction(
    'CONTROLLED-ROUNDTRIP-SUMMARY',
    firstKeptEntry.id,
    pi.estimateTokens(projection.entries.flatMap(entry => entry.messages || [])),
  );
  return {
    entries: activePath.slice(activeStartIndex).filter(carriedPiEntry),
    projectedMessages: nativePiRetainedMessages(session.buildSessionProjection()),
    cutPoint: {
      firstKeptEntryId: firstKeptEntry.id,
      firstKeptRole: firstKeptEntry.type === 'message'
        ? firstKeptEntry.message.role
        : firstKeptEntry.type,
      isSplitTurn: cutPoint.isSplitTurn,
    },
  };
}

// 同一个文件里原生压缩会留着 system 行；抄进新会话的尾巴故意不带（pi 会把它们当成完整工具清单），参照同样剔掉再比
function carriedPiEntry(entry) {
  return entry?.type !== 'compaction' && !(entry?.type === 'message' && entry.message?.role === 'system');
}

function nativePiRetainedMessages(projection) {
  return projection.entries
    .filter(entry => carriedPiEntry(entry.sourceEntry))
    .flatMap(entry => entry.messages || []);
}

function typeCounts(items, field) {
  const counts = {};
  for (const item of items) {
    const type = item?.[field] || 'unknown';
    counts[type] = (counts[type] || 0) + 1;
  }
  return counts;
}

function subtypeCounts(items) {
  const counts = {};
  for (const item of items) {
    if (item?.subtype) counts[`${item.type}/${item.subtype}`] = (counts[`${item.type}/${item.subtype}`] || 0) + 1;
  }
  return counts;
}

function piRoundTrip(scenario, sessionFile) {
  const sourceRows = rows(sessionFile);
  try {
    const reference = nativePiReference(sessionFile, scenario);
    const tail = readSessionTail(sessionFile, 'pi', {
      piPackageDirectory: packageDirectory(PI),
    });
    const expectedIds = reference.entries.map(entry => entry.id);
    const actualIds = tail.sourceEntries.map(entry => entry.id);
    if (JSON.stringify(expectedIds) !== JSON.stringify(actualIds)) {
      throw new Error(`Pi native cut mismatch: expected ${expectedIds.length} rows, got ${actualIds.length}`);
    }
    const roundTripDir = mkdir(path.join(scenario, 'roundtrip'));
    const forged = toPiSession([], {
      sessionDir: roundTripDir,
      cwd: path.join(scenario, 'work'),
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      summary: 'CONTROLLED-ROUNDTRIP-SUMMARY',
      keepFromIndex: 0,
      tokensBefore: tail.estimatedTokens,
      sessionTail: tail,
    });
    const newProjection = nativePiProjection(forged.path, scenario);
    const oldMessages = reference.projectedMessages;
    const newMessages = nativePiRetainedMessages(newProjection);
    if (oldMessages.length !== newMessages.length) {
      throw new Error(`Pi native projection entry count mismatch: ${oldMessages.length} != ${newMessages.length}`);
    }
    const mismatch = oldMessages.findIndex((message, index) => JSON.stringify(message) !== JSON.stringify(newMessages[index]));
    if (mismatch >= 0) {
      throw new Error(`Pi native projection mismatch at retained entry ${mismatch + 1}: ${JSON.stringify({
        expected: oldMessages[mismatch], actual: newMessages[mismatch],
      }).slice(0, 1_000)}`);
    }
    return {
      sourceRows: sourceRows.length,
      sourceTypes: typeCounts(sourceRows, 'type'),
      sourceSubtypes: subtypeCounts(sourceRows),
      retainedRows: tail.sourceEntries.length,
      nativeExpectedRows: reference.entries.length,
      nativeCutPoint: reference.cutPoint,
      retainedTypes: typeCounts(tail.sourceEntries, 'type'),
      projectedEntries: oldMessages.length,
      match: true,
      error: null,
    };
  } catch (error) {
    return {
      sourceRows: sourceRows.length,
      sourceTypes: typeCounts(sourceRows, 'type'),
      sourceSubtypes: subtypeCounts(sourceRows),
      retainedRows: null,
      retainedTypes: null,
      projectedEntries: null,
      match: false,
      error: error.message,
    };
  }
}

function claudeRowSignature(row) {
  return JSON.stringify({
    type: row.type,
    uuid: row.uuid,
    isSidechain: row.isSidechain,
    isMeta: row.isMeta,
    isCompactSummary: row.isCompactSummary,
    message: row.message,
  });
}

function claudeRoundTrip(scenario, sessionFile) {
  const sourceRows = rows(sessionFile);
  try {
    const tail = readSessionTail(sessionFile, 'claude');
    const roundTripHome = mkdir(path.join(scenario, 'roundtrip'));
    const forged = toClaudeCodeSession([], {
      cwd: path.join(scenario, 'work'),
      claudeHome: roundTripHome,
      summary: 'CONTROLLED-ROUNDTRIP-SUMMARY',
      keepFromIndex: 0,
      tokensBefore: tail.estimatedTokens,
      sessionTail: tail,
    });
    const reread = readSessionTail(forged.path, 'claude');
    const expected = tail.entries.map(claudeRowSignature);
    const actual = reread.entries.map(claudeRowSignature);
    if (expected.length !== actual.length) {
      throw new Error(`Claude reader/writer entry count mismatch: ${expected.length} != ${actual.length}`);
    }
    const mismatch = expected.findIndex((row, index) => row !== actual[index]);
    if (mismatch >= 0) throw new Error(`Claude reader/writer mismatch at retained entry ${mismatch + 1}`);
    return {
      sourceRows: sourceRows.length,
      sourceTypes: typeCounts(sourceRows, 'type'),
      sourceSubtypes: subtypeCounts(sourceRows),
      retainedRows: tail.entries.length,
      retainedTypes: typeCounts(tail.entries, 'type'),
      match: true,
      error: null,
    };
  } catch (error) {
    return {
      sourceRows: sourceRows.length,
      sourceTypes: typeCounts(sourceRows, 'type'),
      sourceSubtypes: subtypeCounts(sourceRows),
      retainedRows: null,
      retainedTypes: null,
      match: false,
      error: error.message,
    };
  }
}

function activeClaudeUserText(messages) {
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

function claudeRequest(upstreamLog, marker) {
  const matches = rows(upstreamLog)
    .filter(row => activeClaudeUserText(row.body?.messages || []).includes(marker));
  if (matches.length === 0) throw new Error(`missing Claude provider request: ${marker}`);
  return matches.at(-1).body.messages;
}

function deferredToolReferenceNames(entries) {
  const names = new Set();
  for (const row of entries) {
    const blocks = Array.isArray(row?.message?.content) ? row.message.content : [];
    for (const result of blocks) {
      if (result?.type !== 'tool_result' || !Array.isArray(result.content)) continue;
      for (const reference of result.content) {
        if (reference?.type === 'tool_reference' && typeof reference.tool_name === 'string') {
          names.add(reference.tool_name);
        }
      }
    }
  }
  return names;
}

function deferredToolExchange(messages, names) {
  const callIds = new Set();
  for (const message of messages) {
    if (message?.role !== 'assistant' || !Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (block?.type !== 'tool_use') continue;
      const query = block.name === 'ToolSearch' ? block.input?.query : null;
      const searchedName = typeof query === 'string' ? query.replace(/^select:/, '') : null;
      if (names.has(block.name) || names.has(searchedName)) callIds.add(block.id);
    }
  }
  return messages.flatMap(message => {
    const blocks = Array.isArray(message?.content) ? message.content : [];
    const matched = blocks.some(block => (
      block?.type === 'tool_use' && callIds.has(block.id)
    ) || (
      block?.type === 'tool_result' && callIds.has(block.tool_use_id)
    ));
    return matched ? [{ role: message.role, blocks }] : [];
  });
}

function deferredToolStats(messages) {
  const serialized = JSON.stringify(messages);
  return {
    references: (serialized.match(/"type":"tool_reference"/g) || []).length,
    placeholders: (serialized.match(/\[Tool references removed - tools no longer available\]/g) || []).length,
  };
}

function parallelExchange(messages) {
  const calls = [];
  const results = [];
  for (const message of messages) {
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      if (message.role === 'assistant' && block?.type === 'tool_use') calls.push(block);
      if (message.role === 'user' && block?.type === 'tool_result') results.push(block);
    }
  }
  return { calls, results };
}

function assertParallelExchange(exchange, resultOrder, label) {
  const callOrder = exchange.calls.map(call => call.id.at(-1)).join('');
  const actualResultOrder = exchange.results.map(result => result.tool_use_id.at(-1)).join('');
  if (callOrder !== 'ab') throw new Error(`${label}: expected source-order calls ab, got ${callOrder}`);
  if (actualResultOrder !== resultOrder) {
    throw new Error(`${label}: expected physical result order ${resultOrder}, got ${actualResultOrder}`);
  }
}

function controlledEnvironment(root, extra = {}) {
  return {
    HOME: path.join(root, 'home'),
    TMPDIR: path.join(root, 'tmp'),
    PATH: '/opt/homebrew/bin:/usr/bin:/bin:/opt/homebrew/sbin:/usr/sbin:/sbin',
    LANG: 'C.UTF-8',
    USER: 'mou259-probe',
    DISABLE_AUTOUPDATER: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    CLAUDE_CODE_MAX_RETRIES: '1',
    ...extra,
  };
}

function makePiExtension(file) {
  const source = `export default function (pi) {
  pi.registerProvider("anthropic", { baseUrl: process.env.ANTHROPIC_BASE_URL });
  let recorded = false;
  pi.on("turn_end", async (event) => {
    if (recorded || event.outcome !== "completed") return;
    recorded = true;
    return {
      entries: [
        ...event.entries,
        { type: "custom_message", customType: "wake-context", content: "PI-WAKE-CONTEXT", display: false },
        { type: "custom_message", customType: "mousecrew-background", content: "PI-BACKGROUND-CONTEXT", display: false },
        { type: "context_edit", targetId: event.messageEntryId, replacement: null },
        ...event.toolResultEntryIds.map(targetId => ({ type: "context_edit", targetId, replacement: null })),
      ],
      continue: false,
    };
  });
}`;
  fs.writeFileSync(file, source);
}

async function waitForSessionFile(configDir, sessionId, timeoutMs = 5_000) {
  const projectsDir = path.join(configDir, 'projects');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(projectsDir)) {
      for (const project of fs.readdirSync(projectsDir)) {
        const file = path.join(projectsDir, project, `${sessionId}.jsonl`);
        if (fs.existsSync(file)) return file;
      }
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`timed out waiting for session file: ${sessionId}`);
}

function runPi(root, port) {
  const scenario = mkdir(path.join(root, 'pi'));
  const workDir = mkdir(path.join(scenario, 'work'));
  const agentDir = mkdir(path.join(scenario, 'agent'));
  const sessionDir = mkdir(path.join(scenario, 'sessions'));
  const input = path.join(workDir, 'input.txt');
  fs.writeFileSync(input, 'controlled recording input\n');
  const extension = path.join(scenario, 'controlled-lines.mjs');
  makePiExtension(extension);
  const stdoutFile = path.join(scenario, 'stdout.jsonl');
  const stderrFile = path.join(scenario, 'stderr.log');
  const child = spawn(PI, [
    '--mode', 'rpc', '--provider', 'anthropic', '--model', 'claude-sonnet-4-5',
    '--session-dir', sessionDir, '--extension', extension,
    '--no-context-files', '--no-skills', '--no-prompt-templates', '--no-themes',
  ], {
    cwd: workDir,
    env: controlledEnvironment(root, {
      PI_CODING_AGENT_DIR: agentDir,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      ANTHROPIC_API_KEY: 'mou259-fake-key',
      FAKE_UPSTREAM: '1',
    }),
  });
  const stdout = fs.createWriteStream(stdoutFile);
  const stderr = fs.createWriteStream(stderrFile);
  child.stdout.pipe(stdout);
  child.stderr.pipe(stderr);
  let buffer = '';
  const events = [];
  child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      try { events.push(JSON.parse(line)); } catch { /* stderr captures diagnostics */ }
    }
  });
  const send = message => child.stdin.write(`${JSON.stringify(message)}\n`);
  const settled = () => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timed out waiting for pi agent_settled')), 120_000);
    let interval;
    const check = () => {
      const index = events.findIndex(event => event.type === 'agent_settled' && !event.seen);
      if (index < 0) return;
      events[index].seen = true;
      clearTimeout(timer);
      clearInterval(interval);
      resolve();
    };
    interval = setInterval(check, 25);
    child.once('exit', () => { clearInterval(interval); clearTimeout(timer); reject(new Error('pi exited before agent_settled')); });
  });
  return (async () => {
    send({ type: 'prompt', message: 'RECORD-TOOL: read input.txt, then report the controlled result.' });
    await settled();
    send({ type: 'prompt', message: 'RECORD-SECOND: continue after the controlled metadata rows.' });
    await settled();
    send({ type: 'quit' });
    child.stdin.end();
    await new Promise(resolve => setTimeout(resolve, 250));
    child.stdout.destroy();
    child.stderr.destroy();
    child.stdin.destroy();
    child.unref();
    stdout.end();
    stderr.end();
    const sessionFiles = fs.readdirSync(sessionDir).filter(name => name.endsWith('.jsonl'));
    if (sessionFiles.length !== 1) throw new Error(`expected one Pi session, got ${sessionFiles.length}`);
    const sessionFile = path.join(sessionDir, sessionFiles[0]);
    return {
      runner: 'pi',
      evidence: rowSummary(sessionFile, 'pi'),
      roundTrip: piRoundTrip(scenario, sessionFile),
    };
  })();
}

function runClaude(root, port, upstreamLog) {
  const scenario = mkdir(path.join(root, 'claude'));
  const workDir = mkdir(path.join(scenario, 'work'));
  const configDir = mkdir(path.join(scenario, 'config'));
  const plainSettings = path.join(scenario, 'settings.json');
  const stopHookSettings = path.join(scenario, 'stop-hook-settings.json');
  writeJson(plainSettings, {});
  writeJson(stopHookSettings, {
    hooks: {
      Stop: [{ matcher: '', hooks: [{
        type: 'command',
        command: `printf '%s' '{"systemMessage":"CONTROLLED-STOP-HOOK"}'`,
        timeout: 10,
      }] }],
    },
  });
  fs.writeFileSync(path.join(workDir, 'input.txt'), 'controlled recording input\n');
  fs.writeFileSync(path.join(workDir, 'input-2.txt'), 'second controlled recording input\n');
  const stdoutFile = path.join(scenario, 'stdout.jsonl');
  const stderrFile = path.join(scenario, 'stderr.log');
  const env = controlledEnvironment(root, {
    CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
    ANTHROPIC_API_KEY: 'mou259-fake-key',
  });
  const run = (prompt, resumeSessionId = null, { stopHook = false } = {}) => new Promise((resolve, reject) => {
    const output = fs.createWriteStream(stdoutFile, { flags: 'a' });
    const errors = fs.createWriteStream(stderrFile, { flags: 'a' });
    const args = [
      '--settings', stopHook ? stopHookSettings : plainSettings,
      '--permission-mode', 'bypassPermissions', '--dangerously-skip-permissions',
      '-p', '--output-format', 'json', '--model', 'sonnet',
    ];
    if (resumeSessionId) args.push('--resume', resumeSessionId);
    args.push(prompt);
    const child = spawn(CLAUDE, args, { cwd: workDir, env });
    let raw = '';
    child.stdout.on('data', chunk => { raw += chunk.toString(); output.write(chunk); });
    child.stderr.pipe(errors);
    child.once('error', reject);
    child.once('exit', code => {
      output.end();
      errors.end();
      if (code !== 0) reject(new Error(`claude exited ${code}: ${raw.slice(-500)}`));
      else {
        try { resolve(JSON.parse(raw)); } catch (error) { reject(error); }
      }
    });
  });
  return (async () => {
    const sources = [];
    const seedCases = createClaudeSeedCases({
      configDir, workDir, version: CLAUDE_VERSION,
    });
    const seedInputs = mkdir(path.join(scenario, 'seed-inputs'));
    for (const source of seedCases) {
      source.inputFile = path.join(seedInputs, `${source.name}.jsonl`);
      fs.copyFileSync(source.sessionFile, source.inputFile);
      await run(source.probe, source.sessionId);
      sources.push(source);
    }

    const seedTail = readSessionTail(seedCases[0].sessionFile, 'claude');
    const forge = summary => toClaudeCodeSession(
      [],
      {
        cwd: workDir,
        claudeHome: configDir,
        summary,
        keepFromIndex: 0,
        tokensBefore: seedTail.estimatedTokens,
        sessionTail: seedTail,
      },
    );
    const continued = forge('CONTROLLED-FORGED-CONTINUED-SUMMARY');
    await run('CONTROLLED-CONTINUATION before the recorded probe.', continued.sessionId);
    const continuedProbe = 'MARK-probe-s5a-forged-continued';
    await run(continuedProbe, continued.sessionId);
    sources.push({
      name: 's5a-forged-continued', sessionId: continued.sessionId,
      sessionFile: continued.path, probe: continuedProbe,
    });
    const fresh = forge('CONTROLLED-FORGED-FRESH-SUMMARY');
    const freshProbe = 'MARK-probe-s5b-forged-fresh';
    await run(freshProbe, fresh.sessionId);
    sources.push({
      name: 's5b-forged-fresh', sessionId: fresh.sessionId,
      sessionFile: fresh.path, probe: freshProbe,
    });

    const compactSource = await run('RECORD-TOOL: establish the self-compact source.');
    if (!compactSource.session_id) throw new Error('Claude compact source did not include session_id');
    await run('/compact', compactSource.session_id);
    const compactProbe = 'MARK-probe-s6b-resume-after-selfcompact';
    await run(compactProbe, compactSource.session_id);
    const compactFile = await waitForSessionFile(configDir, compactSource.session_id);
    sources.push({
      name: 's6-compact', sessionId: compactSource.session_id,
      sessionFile: compactFile, probe: compactProbe, sourceOnly: true,
    });
    sources.push({
      name: 's6b-resume-after-selfcompact', sessionId: compactSource.session_id,
      sessionFile: compactFile, probe: compactProbe,
    });

    const parallelRoundTrips = [];
    const runParallel = async (name, resultOrder) => {
      const sourceProbe = `MARK-probe-${name}-two-tools-TWOTOOL-${resultOrder.toUpperCase()}`;
      const parallel = await run(sourceProbe);
      if (!parallel.session_id) throw new Error(`Claude ${name} source did not include session_id`);
      const parallelFile = await waitForSessionFile(configDir, parallel.session_id);
      const snapshotDir = mkdir(path.join(scenario, 'snapshots'));
      const snapshotFile = path.join(snapshotDir, `${name}-two-tools.jsonl`);
      fs.copyFileSync(parallelFile, snapshotFile);

      const nativeProbe = `MARK-probe-${name}-resume-parallel`;
      await run(nativeProbe, parallel.session_id);
      const nativeMessages = claudeRequest(upstreamLog, nativeProbe);
      const nativeExchange = parallelExchange(nativeMessages);
      assertParallelExchange(nativeExchange, resultOrder, `${name} native resume`);

      const tail = readSessionTail(snapshotFile, 'claude');
      const forged = toClaudeCodeSession(
        [],
        {
          cwd: workDir,
          claudeHome: configDir,
          summary: `CONTROLLED-${name.toUpperCase()}-ROUNDTRIP-SUMMARY`,
          keepFromIndex: 0,
          tokensBefore: tail.estimatedTokens,
          sessionTail: tail,
        },
      );
      const forgedProbe = `MARK-forged-${name}-resume-parallel`;
      await run(forgedProbe, forged.sessionId);
      const forgedExchange = parallelExchange(claudeRequest(upstreamLog, forgedProbe));
      assertParallelExchange(forgedExchange, resultOrder, `${name} forged resume`);
      if (JSON.stringify(forgedExchange) !== JSON.stringify(nativeExchange)) {
        throw new Error(`${name}: reader/writer/claude resume tool exchange differs from native resume`);
      }

      sources.push({
        name: `${name}-two-tools`, sessionId: parallel.session_id,
        sessionFile: snapshotFile, probe: sourceProbe, expectedToolResultOrder: resultOrder,
      });
      sources.push({
        name: `${name}-resume-parallel`, sessionId: parallel.session_id,
        sessionFile: parallelFile, probe: nativeProbe, expectedToolResultOrder: resultOrder,
      });
      parallelRoundTrips.push({
        name, callOrder: 'ab', resultOrder,
        nativeCalls: nativeExchange.calls.length,
        nativeResults: nativeExchange.results.length,
        forgedCalls: forgedExchange.calls.length,
        forgedResults: forgedExchange.results.length,
        match: true,
      });
    };
    await runParallel('s7ab', 'ab');
    await runParallel('s7ba', 'ba');

    const deferredToolRoundTrips = [];
    const runDeferredTools = async (name, prompts, expectedRecords) => {
      let sessionId = null;
      for (const prompt of prompts) {
        const result = await run(prompt, sessionId);
        sessionId = result.session_id || sessionId;
        if (!sessionId) throw new Error(`${name}: Claude did not return a session id`);
      }
      const sourceFile = await waitForSessionFile(configDir, sessionId);
      const snapshotDir = mkdir(path.join(scenario, 'snapshots'));
      const inputFile = path.join(snapshotDir, `${name}.jsonl`);
      fs.copyFileSync(sourceFile, inputFile);
      const tail = readSessionTail(inputFile, 'claude');
      if (tail.deferredToolRecords.length !== expectedRecords) {
        throw new Error(`${name}: expected ${expectedRecords} deferred records, got ${tail.deferredToolRecords.length}`);
      }
      const names = deferredToolReferenceNames(tail.entries);
      const nativeProbe = `MARK-probe-${name}`;
      await run(nativeProbe, sessionId);
      const nativeMessages = claudeRequest(upstreamLog, nativeProbe);

      const summary = `CONTROLLED-${name.toUpperCase()}-ROUNDTRIP-SUMMARY`;
      const forged = toClaudeCodeSession(
        [],
        {
          cwd: workDir,
          claudeHome: configDir,
          summary,
          keepFromIndex: 0,
          tokensBefore: tail.estimatedTokens,
          sessionTail: tail,
        },
      );
      const forgedProbe = `MARK-forged-${name}`;
      await run(forgedProbe, forged.sessionId);
      const forgedMessages = claudeRequest(upstreamLog, forgedProbe);
      const retainedExchange = deferredToolExchange(
        tail.entries.map(row => row.message),
        names,
      );
      const nativeExchange = deferredToolExchange(nativeMessages, names)
        .slice(-retainedExchange.length);
      const forgedExchange = deferredToolExchange(forgedMessages, names);
      if (forgedExchange.length !== retainedExchange.length) {
        throw new Error(`${name}: forged deferred tool exchange has the wrong retained length`);
      }
      if (JSON.stringify(nativeExchange) !== JSON.stringify(forgedExchange)) {
        throw new Error(`${name}: deferred tool exchange differs after reader/writer/Claude resume`);
      }
      const nativeStats = deferredToolStats(nativeExchange);
      const forgedStats = deferredToolStats(forgedExchange);
      if (nativeStats.references === 0 || nativeStats.references !== forgedStats.references
          || nativeStats.placeholders !== 0 || forgedStats.placeholders !== 0) {
        throw new Error(`${name}: deferred tool references changed or became placeholders`);
      }
      const recordBytes = tail.deferredToolRecords.reduce(
        (total, row) => total + Buffer.byteLength(`${JSON.stringify(row)}\n`),
        0,
      );
      sources.push({
        name,
        sessionId,
        sessionFile: sourceFile,
        inputFile,
        probe: nativeProbe,
        roundTripProbe: forgedProbe,
        roundTripSummary: summary,
        deferredToolRecords: { count: expectedRecords, bytes: recordBytes, names: [...names] },
      });
      deferredToolRoundTrips.push({
        name,
        retainedRows: tail.entries.length,
        estimatedTokens: tail.estimatedTokens,
        deferredToolRecords: expectedRecords,
        deferredToolRecordBytes: recordBytes,
        toolReferences: nativeStats.references,
        placeholders: 0,
        match: true,
      });
    };
    await runDeferredTools('s9-deferred-one', [
      'TS-SEARCH:CronList TS-CALL controlled single deferred tool.',
    ], 1);
    await runDeferredTools('s10-deferred-two-after-cut', [
      'TS-SEARCH:CronCreate controlled search before retained cut.',
      'TS-FILL:88000 controlled filler before retained deferred tools.',
      'TS-SEARCH:CronList TS-CALL controlled retained tool one.',
      'TS-SEARCH:TaskStop TS-CALL controlled retained tool two.',
    ], 2);
    await runDeferredTools('s11-deferred-reused-before-cut', [
      'TS-SEARCH:CronList TS-CALL controlled first load before retained cut.',
      'TS-FILL:88000 controlled filler before repeated tool search.',
      'TS-SEARCH:CronList TS-CALL controlled repeated retained search.',
    ], 1);

    const stopHook = await run(
      'RECORD-TOOL: read input.txt, then report the controlled result.',
      null,
      { stopHook: true },
    );
    if (!stopHook.session_id) throw new Error('Claude Stop hook source did not include session_id');
    const stopHookProbe = `MARK-probe-${CLAUDE_PROBE}`;
    await run(stopHookProbe, stopHook.session_id, { stopHook: true });
    const stopHookFile = await waitForSessionFile(configDir, stopHook.session_id);
    sources.push({
      name: CLAUDE_PROBE, sessionId: stopHook.session_id,
      sessionFile: stopHookFile, probe: stopHookProbe,
    });

    const sourceManifestPath = path.join(scenario, 'recording-sources.json');
    writeJson(sourceManifestPath, {
      format: 1,
      claude: {
        version: CLAUDE_VERSION,
        log: path.relative(scenario, upstreamLog),
        cases: Object.fromEntries(sources.map(source => [source.name, {
          session: path.relative(scenario, source.sessionFile),
          ...(source.inputFile ? { input: path.relative(scenario, source.inputFile) } : {}),
          probe: source.probe,
          ...(source.sourceOnly ? { sourceOnly: true } : {}),
          ...(source.expectedToolResultOrder
            ? { expectedToolResultOrder: source.expectedToolResultOrder }
            : {}),
          ...(source.roundTripProbe ? {
            roundTripProbe: source.roundTripProbe,
            roundTripSummary: source.roundTripSummary,
            deferredToolRecords: source.deferredToolRecords,
          } : {}),
        }])),
      },
    });
    return {
      runner: 'claude',
      caseCount: sources.length,
      cases: sources.map(source => source.name),
      sourceManifest: sourceManifestPath,
      evidence: rowSummary(stopHookFile, 'claude'),
      roundTrip: claudeRoundTrip(scenario, stopHookFile),
      parallelRoundTrips,
      deferredToolRoundTrips,
    };
  })();
}

async function main() {
  const { output, recordedOutput } = parseArgs(process.argv);
  mkdir(output);
  const root = mkdir(path.join(output, 'runtime'));
  mkdir(path.join(root, 'tmp'));
  writeJson(path.join(root, 'inputs.json'), {
    pi: ['RECORD-TOOL: read input.txt, then report the controlled result.', 'RECORD-SECOND: continue after the controlled metadata rows.'],
    claude: ['RECORD-TOOL: read input.txt, then report the controlled result.', `MARK-probe-${CLAUDE_PROBE} continue the recorded session.`],
    versions: { pi: PI_VERSION, claude: CLAUDE_VERSION },
    upstream: '127.0.0.1 fake upstream; fake keys only',
  });
  const upstreamLog = path.join(root, 'upstream.jsonl');
  fs.writeFileSync(upstreamLog, '');
  const controlledFiles = mkdir(path.join(root, 'controlled-files'));
  fs.writeFileSync(path.join(controlledFiles, 'input.txt'), 'controlled recording input\n');
  fs.writeFileSync(path.join(controlledFiles, 'input-2.txt'), 'second controlled recording input\n');
  const { server, port } = await startFakeUpstream({ logFile: upstreamLog, workDir: controlledFiles });
  try {
    const pi = await runPi(root, port);
    if (!pi.roundTrip.match) throw new Error(`Pi round trip failed: ${pi.roundTrip.error}`);
    const claude = await runClaude(root, port, upstreamLog);
    if (!claude.roundTrip.match) throw new Error(`Claude round trip failed: ${claude.roundTrip.error}`);
    if (recordedOutput) {
      reduceRecordingManifest({
        runtimeManifest: claude.sourceManifest,
        output: path.resolve(recordedOutput),
      });
    }
    const summary = { versions: { pi: PI_VERSION, claude: CLAUDE_VERSION }, port: '127.0.0.1', runs: [pi, claude] };
    writeJson(path.join(output, 'runtime-summary.json'), summary);
    process.stdout.write(`${JSON.stringify(summary)}\n`);
  } finally {
    server.close();
  }
}

if (require.main === module) {
  main().catch(error => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = { main, rowSummary, piRoundTrip };
