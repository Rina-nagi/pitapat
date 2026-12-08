const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { normalizeAgent } = require('../src/config');

function fakeProcess() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.stdin = new PassThrough();
  proc.stdin.writable = true;
  proc.kill = () => { proc.killed = true; proc.emit('close', 143); };
  return proc;
}

function sessionEntry(localSessionId, sessionId, title, runner = 'pi', extra = {}) {
  return {
    localSessionId,
    sessionId,
    title,
    startedAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-01T00:01:00.000Z',
    runner,
    sessionMessages: 3,
    compactions: 2,
    ...extra,
  };
}

function archive(over = {}) {
  return {
    sessionId: 'current-cli',
    localSessionId: 'current-local',
    sessionNumber: 7,
    numberedLocalSessionId: 'current-local',
    contextTokens: 123,
    contextWindow: 456,
    sessionBytes: 789,
    sessionMessages: 3,
    compactions: 2,
    sessions: [sessionEntry('current-local', 'current-cli', 'Current')],
    updatedAt: '2026-01-01T00:02:00.000Z',
    ...over,
  };
}

function makeRuntime(stored = archive(), runner = 'pi') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-session-ledger-pi-'));
  fs.writeFileSync(path.join(dir, 'session_tester.json'), JSON.stringify(stored, null, 2));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner, workDir: dir,
    contextLimit: 1000, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
    ...(runner === 'pi' ? { pi: {
      provider: 'provider-a', model: 'model-a', command: [process.execPath],
      sessionDir: path.join(dir, 'pi-sessions'), extensions: [], args: [],
    } } : {}),
  });
  const rt = new AgentRuntime(cfg, {
    dataDir: dir,
    now: () => new Date('2026-01-01T00:03:00.000Z'),
    spawn: () => {
      const proc = fakeProcess();
      procs.push(proc);
      return proc;
    },
  });
  const events = [];
  const emit = rt.emit.bind(rt);
  rt.emit = (name, payload) => {
    events.push({ name, payload });
    return emit(name, payload);
  };
  return { dir, rt, procs, events };
}

function claudeArchive() {
  return archive({
    sessionId: null,
    localSessionId: 'current-local',
    contextWindow: 1000,
    sessions: [
      sessionEntry('current-local', null, 'Current', 'claude'),
      sessionEntry('target-local', 'target-cli', 'Target', 'claude'),
    ],
  });
}

function normalize(value, dir, ids = new Map()) {
  if (typeof value === 'string') {
    // C-003: sessionFile is this machine's own absolute path, so on Windows it carries
    // backslashes. What the snapshot proves is which fields and values the ledger holds,
    // not which separator this host writes; keep the comparison at '/'.
    if (value.startsWith(dir)) {
      return `<dataDir>${value.slice(dir.length).split(path.sep).join('/')}`;
    }
    if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return '<time>';
    if (/^[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(value)) {
      if (!ids.has(value)) ids.set(value, `<id-${ids.size + 1}>`);
      return ids.get(value);
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(item => normalize(item, dir, ids));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key, normalize(item, dir, ids),
  ]));
}

function snapshot({ dir, rt, events }) {
  const runtime = {
    sessionId: rt.sessionId,
    localSessionId: rt.localSessionId,
    sessionNumber: rt.sessionNumber,
    numberedLocalSessionId: rt.numberedLocalSessionId,
    sessions: rt.sessions,
    sessionMessages: rt.sessionMessages,
    sessionMessagesKnown: rt._sessionMessagesKnown,
    compactions: rt.compactions,
    contextTokens: rt.contextTokens,
    contextWindow: rt.contextWindow,
    sessionBytes: rt.sessionBytes,
    pendingSessionTitle: rt._pendingSessionTitle,
    untitledNewSessionId: rt._untitledNewSessionId,
    nextClaudeSessionId: rt._nextClaudeSessionId,
    sessionFile: rt.sessionFile,
  };
  return normalize({
    runtime,
    archive: JSON.parse(fs.readFileSync(rt.sessionFile, 'utf8')),
    events: events.map(({ name, payload }) => ({
      name,
      payload: normalize(payload, dir),
    })),
  }, dir);
}

function scenario(name, stored, action) {
  const made = makeRuntime(stored);
  try {
    action(made);
    return [name, snapshot(made)];
  } finally {
    made.rt.destroy();
    fs.rmSync(made.dir, { recursive: true, force: true });
  }
}

function expectedEntry(localSessionId, sessionId, title, runner = 'pi', extra = {}) {
  return {
    localSessionId,
    sessionId,
    title,
    startedAt: '<time>',
    lastActiveAt: '<time>',
    runner,
    sessionMessages: 3,
    compactions: 2,
    ...extra,
  };
}

function loadedEntry(localSessionId, sessionId, title, runner = 'pi', extra = {}) {
  return {
    ...expectedEntry(localSessionId, sessionId, title, runner, extra),
    autoWashAttempted: false,
  };
}

function persistedEntry(localSessionId, sessionId, title, runner = 'pi', extra = {}) {
  return expectedEntry(localSessionId, sessionId, title, runner, extra);
}

function expectedState({
  sessionId,
  localSessionId,
  sessionNumber,
  numberedLocalSessionId,
  sessions,
  sessionMessages,
  compactions,
  contextTokens = null,
  contextWindow = null,
  sessionBytes = null,
  nextClaudeSessionId = null,
  archiveSessions = sessions,
  includeTodo = true,
  archive: archiveOverrides = {},
  events,
}) {
  const runtime = {
    sessionId,
    localSessionId,
    sessionNumber,
    numberedLocalSessionId,
    sessions,
    sessionMessages,
    sessionMessagesKnown: true,
    compactions,
    contextTokens,
    contextWindow,
    sessionBytes,
    untitledNewSessionId: null,
    nextClaudeSessionId,
    sessionFile: '<dataDir>/session_tester.json',
  };
  return {
    runtime,
    archive: {
      sessionId,
      localSessionId,
      sessionNumber,
      numberedLocalSessionId,
      contextTokens,
      contextWindow,
      sessionBytes,
      sessionMessages,
      compactions,
      sessions: archiveSessions,
      ...(includeTodo ? { todoSessions: {} } : {}),
      updatedAt: '<time>',
      ...archiveOverrides,
    },
    events,
  };
}

function event(name, payload) {
  return { name, payload };
}

function todoEvent(sessionId) {
  return event('todo', {
    agent: 'tester', items: [], reminded: false, sessionId, turnsSinceUpdate: 0, updatedAt: null,
  });
}

function backgroundEvent(sessionId) {
  return event('background-task', { agent: 'tester', action: 'snapshot', sessionId, updatedAt: null, tasks: [] });
}

test('Pi session transitions keep their complete current ledger snapshots', () => {
  const current = loadedEntry('current-local', 'current-cli', 'Current');
  const target = loadedEntry('target-local', 'target-cli', 'Target', 'pi', {
    sessionMessages: 6, compactions: 5,
  });
  const pendingEntry = loadedEntry('pending-local', null, 'Imported', 'pi', {
    sessionMessages: 0, compactions: 0,
  });
  const pendingFork = { sessionId: 'source-cli', title: 'Imported', runner: 'pi' };
  const scenarios = [
    scenario('A-new', archive(), ({ rt }) => rt.newSession()),
    scenario('C-switch', archive({
      sessions: [archive().sessions[0], sessionEntry('target-local', 'target-cli', 'Target', 'pi', {
        sessionMessages: 6, compactions: 5,
      })],
    }), ({ rt }) => {
      rt.switchSession('target-local');
    }),
    scenario('D-runner-change', archive(), ({ rt }) => rt.prepareRunnerChange('claude')),
    scenario('E-repeated-crash', archive(), ({ rt }) => {
      rt.state = 'idle';
      rt.start();
      rt._restartCount = 2;
      rt._onExit(1, rt._generation, rt.proc);
    }),
    scenario('F-load-pending-fork', archive({
      sessionId: null,
      localSessionId: 'pending-local',
      sessions: [sessionEntry('pending-local', null, 'Imported', 'pi', {
        sessionMessages: 0, compactions: 0,
      })],
      pendingFork,
    }), ({ rt }) => rt._saveSession()),
    scenario('G-load-runner-mismatch', archive({
      sessions: [sessionEntry('current-local', 'current-cli', 'Current', 'claude')],
    }), () => {}),
  ];

  const expected = [
    ['A-new', expectedState({
      sessionId: null, localSessionId: '<id-1>', sessionNumber: 8,
      numberedLocalSessionId: '<id-1>', sessions: [current, expectedEntry('<id-1>', null, null, 'pi', {
        sessionMessages: 0, compactions: 0,
      })], sessionMessages: 0, compactions: 0,
      events: [
        event('session:new', { previous: 'current-cli' }),
        event('session', {
          agent: 'tester', localSessionId: '<id-1>', reason: 'new', sessionId: null, sessionNumber: 8,
        }),
        todoEvent('<id-1>'),
        backgroundEvent('<id-1>'),
      ],
    })],
    ['C-switch', expectedState({
      sessionId: 'target-cli', localSessionId: 'target-local', sessionNumber: 8,
      numberedLocalSessionId: 'target-local', sessions: [current, target],
      sessionMessages: 6, compactions: 5,
      events: [
        event('session', {
          agent: 'tester', localSessionId: 'target-local', reason: 'switch', sessionId: 'target-cli',
          sessionNumber: 8,
        }),
        todoEvent('target-local'),
        backgroundEvent('target-local'),
      ],
    })],
    ['D-runner-change', expectedState({
      sessionId: null, localSessionId: null, sessionNumber: 7,
      numberedLocalSessionId: 'current-local', sessions: [current],
      sessionMessages: 0, compactions: 0,
      events: [
        event('session', { agent: 'tester', reason: 'runner-change', sessionId: null }),
        todoEvent(null),
        backgroundEvent(null),
      ],
    })],
    ['E-repeated-crash', expectedState({
      sessionId: null, localSessionId: '<id-1>', sessionNumber: 7,
      numberedLocalSessionId: 'current-local', sessions: [current, expectedEntry('<id-1>', null, null, 'pi', {
        sessionMessages: 0, compactions: 0,
      })], sessionMessages: 0, compactions: 0,
      events: [
        event('log', { kind: 'process-start', message: 'process started (resume current-)' }),
        event('state', { agent: 'tester', state: 'starting' }),
        event('flow', {
          agent: 'tester', id: 'process-1', kind: 'process-error', level: 'error',
          showInConversation: true, text: 'process exited (code 1) · restarting in 8s (attempt 3)',
          ts: '<time>', turn: false,
        }),
        event('queue:update', { agent: 'tester', conversation: [], length: 0 }),
        event('flow', {
          agent: 'tester', id: 'process-2', kind: 'process-error', level: 'error',
          showInConversation: true, text: 'process crashed repeatedly · session discarded and restarted',
          ts: '<time>', turn: false,
        }),
        event('session:reset', { reason: 'repeated-crash' }),
        event('session', { agent: 'tester', reason: 'reset', sessionId: null }),
        todoEvent('<id-1>'),
        backgroundEvent('<id-1>'),
        event('state', { agent: 'tester', state: 'error' }),
      ],
    })],
    ['F-load-pending-fork', expectedState({
      sessionId: null, localSessionId: 'pending-local', sessionNumber: 7,
      numberedLocalSessionId: 'current-local', sessions: [pendingEntry],
      sessionMessages: 0, compactions: 0,
      contextTokens: 123, contextWindow: 456, sessionBytes: 789,
      archiveSessions: [persistedEntry('pending-local', null, 'Imported', 'pi', {
        sessionMessages: 0, compactions: 0, autoWashAttempted: false,
      })],
      events: [],
    })],
    ['G-load-runner-mismatch', expectedState({
      sessionId: null, localSessionId: null, sessionNumber: 7,
      numberedLocalSessionId: 'current-local', sessions: [loadedEntry(
        'current-local', 'current-cli', 'Current', 'claude',
      )], sessionMessages: 0, compactions: 0,
      events: [],
    })],
  ];

  assert.deepEqual(JSON.parse(JSON.stringify(scenarios)), expected);
});

test('Claude switch preserves the id reserved by a started window before its first message', () => {
  const made = makeRuntime(claudeArchive(), 'claude');
  try {
    made.rt.start();
    assert.match(made.rt._nextClaudeSessionId, /^[0-9a-f-]{36}$/);
    made.rt.stop();
    made.rt.switchSession('target-local');
    assert.match(made.rt._nextClaudeSessionId, /^[0-9a-f-]{36}$/);
    assert.equal(made.rt.sessionId, 'target-cli');
  } finally {
    made.rt.destroy();
    fs.rmSync(made.dir, { recursive: true, force: true });
  }
});
