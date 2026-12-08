const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createFakeProcess: fakeProcess } = require('./fixtures/pi-fixture');
const { AgentRuntime } = require('../src/lib/agent-runtime');
const { normalizeAgent } = require('../src/config');

function sessionEntry(localSessionId, sessionId, title, extra = {}) {
  return {
    localSessionId,
    sessionId,
    title,
    startedAt: '2026-01-01T00:00:00.000Z',
    lastActiveAt: '2026-01-01T00:01:00.000Z',
    runner: 'claude',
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

function makeRuntime(stored = archive()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-session-ledger-'));
  fs.writeFileSync(path.join(dir, 'session_tester.json'), JSON.stringify(stored, null, 2));
  const procs = [];
  const cfg = normalizeAgent({
    id: 'tester', transport: 'local', runner: 'claude', workDir: dir,
    contextLimit: 1000, idleTimeoutMs: 60_000, turnIdleMs: 60_000, turnHardMs: 120_000,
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

function normalize(value, dir, ids = new Map()) {
  if (typeof value === 'string') {
    // C-003: sessionFile is this machine's own absolute path, so on Windows it carries
    // backslashes. What the snapshot proves is which fields and values the ledger holds,
    // not which separator this host writes; keep the comparison at '/'.
    if (value.startsWith(dir)) {
      return `<dataDir>${value.slice(dir.length).split(path.sep).join('/')}`;
    }
    if (/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)) return '<time>';
    if (/^(?:raw-)?[0-9a-f]{8}-[0-9a-f-]{27,}$/i.test(value)) {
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
    events,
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

test('session transitions keep their complete current ledger snapshots', () => {
  const target = sessionEntry('target-local', 'target-cli', 'Target', {
    sessionMessages: 6, compactions: 5,
  });
  const pending = archive({
    sessionId: null,
    localSessionId: 'pending-local',
    sessions: [sessionEntry('pending-local', null, 'Imported', {
      sessionMessages: 0, compactions: 0,
    })],
    pendingFork: { sessionId: 'source-cli', title: 'Imported', runner: 'claude' },
  });
  const mismatched = archive({
    sessions: [sessionEntry('current-local', 'current-cli', 'Current', { runner: 'pi' })],
  });
  const scenarios = [
    scenario('A-new', archive(), ({ rt }) => rt.newSession()),
    scenario('C-switch', archive({ sessions: [archive().sessions[0], target] }), ({ rt }) => {
      rt.switchSession('target-local');
    }),
    scenario('D-runner-change', archive(), ({ rt }) => rt.prepareRunnerChange('pi')),
    scenario('E-repeated-crash', archive(), ({ rt }) => {
      rt.state = 'idle';
      rt.start();
      rt._restartCount = 2;
      rt._onExit(1, rt._generation, rt.proc);
    }),
    scenario('F-load-pending-fork', pending, ({ rt }) => rt._saveSession()),
    scenario('G-load-runner-mismatch', mismatched, () => {}),
    scenario('H-current-entry-no-id', archive({
      sessionId: null,
      localSessionId: 'current-local',
      sessions: [sessionEntry('current-local', null, 'Current', { sessionMessages: 0, compactions: 0 })],
    }), ({ rt, procs }) => {
      rt.start();
      procs[0].say({ type: 'session', session_id: 'new-cli' });
    }),
    scenario('H-unknown-id', archive(), ({ rt }) => {
      rt._handleSignal({ type: 'session', sessionId: 'unknown-cli' });
    }),
    scenario('H-legacy-fork-id-arrives', pending, ({ rt }) => {
      rt._handleSignal({ type: 'session', sessionId: 'source-cli' });
    }),
  ];
  const expected = [
  [
    "A-new",
    {
      "runtime": {
        "sessionId": null,
        "localSessionId": "<id-1>",
        "sessionNumber": 8,
        "numberedLocalSessionId": "<id-1>",
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "current-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 3,
            "compactions": 2,
            "autoWashAttempted": false
          },
          {
            "localSessionId": "<id-1>",
            "sessionId": null,
            "title": null,
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 0,
            "compactions": 0
          }
        ],
        "sessionMessages": 0,
        "sessionMessagesKnown": true,
        "compactions": 0,
        "contextTokens": null,
        "contextWindow": 1000,
        "sessionBytes": null,
        "untitledNewSessionId": null,
        "nextClaudeSessionId": null,
        "sessionFile": "<dataDir>/session_tester.json"
      },
      "archive": {
        "sessionId": null,
        "localSessionId": "<id-1>",
        "sessionNumber": 8,
        "numberedLocalSessionId": "<id-1>",
        "contextTokens": null,
        "contextWindow": 1000,
        "sessionBytes": null,
        "sessionMessages": 0,
        "compactions": 0,
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "current-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 3,
            "compactions": 2,
            "autoWashAttempted": false
          },
          {
            "localSessionId": "<id-1>",
            "sessionId": null,
            "title": null,
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 0,
            "compactions": 0
          }
        ],
        "todoSessions": {},
        "updatedAt": "<time>"
      },
      "events": [
        {
          "name": "session:new",
          "payload": {
            "previous": "current-cli"
          }
        },
        {
          "name": "session",
          "payload": {
            "agent": "tester",
            "sessionId": null,
            "localSessionId": "<id-1>",
            "sessionNumber": 8,
            "reason": "new"
          }
        },
        {
          "name": "todo",
          "payload": {
            "agent": "tester",
            "sessionId": "<id-1>",
            "items": [],
            "updatedAt": null,
            "turnsSinceUpdate": 0,
            "reminded": false
          }
        },
        {
          "name": "background-task",
          "payload": {
            "agent": "tester",
            "action": "snapshot",
            "sessionId": "<id-1>",
            "tasks": [],
            "updatedAt": null
          }
        }
      ]
    }
  ],
  [
    "C-switch",
    {
      "runtime": {
        "sessionId": "target-cli",
        "localSessionId": "target-local",
        "sessionNumber": 8,
        "numberedLocalSessionId": "target-local",
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "current-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 3,
            "compactions": 2,
            "autoWashAttempted": false
          },
          {
            "localSessionId": "target-local",
            "sessionId": "target-cli",
            "title": "Target",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 6,
            "compactions": 5,
            "autoWashAttempted": false
          }
        ],
        "sessionMessages": 6,
        "sessionMessagesKnown": true,
        "compactions": 5,
        "contextTokens": null,
        "contextWindow": null,
        "sessionBytes": null,
        "untitledNewSessionId": null,
        "nextClaudeSessionId": null,
        "sessionFile": "<dataDir>/session_tester.json"
      },
      "archive": {
        "sessionId": "target-cli",
        "localSessionId": "target-local",
        "sessionNumber": 8,
        "numberedLocalSessionId": "target-local",
        "contextTokens": null,
        "contextWindow": null,
        "sessionBytes": null,
        "sessionMessages": 6,
        "compactions": 5,
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "current-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 3,
            "compactions": 2,
            "autoWashAttempted": false
          },
          {
            "localSessionId": "target-local",
            "sessionId": "target-cli",
            "title": "Target",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 6,
            "compactions": 5,
            "autoWashAttempted": false
          }
        ],
        "todoSessions": {},
        "updatedAt": "<time>"
      },
      "events": [
        {
          "name": "session",
          "payload": {
            "agent": "tester",
            "sessionId": "target-cli",
            "localSessionId": "target-local",
            "sessionNumber": 8,
            "reason": "switch"
          }
        },
        {
          "name": "todo",
          "payload": {
            "agent": "tester",
            "sessionId": "target-local",
            "items": [],
            "updatedAt": null,
            "turnsSinceUpdate": 0,
            "reminded": false
          }
        },
        {
          "name": "background-task",
          "payload": {
            "agent": "tester",
            "action": "snapshot",
            "sessionId": "target-local",
            "tasks": [],
            "updatedAt": null
          }
        }
      ]
    }
  ],
  [
    "D-runner-change",
    {
      "runtime": {
        "sessionId": null,
        "localSessionId": null,
        "sessionNumber": 7,
        "numberedLocalSessionId": "current-local",
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "current-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 3,
            "compactions": 2,
            "autoWashAttempted": false
          }
        ],
        "sessionMessages": 0,
        "sessionMessagesKnown": true,
        "compactions": 0,
        "contextTokens": null,
        "contextWindow": null,
        "sessionBytes": null,
        "untitledNewSessionId": null,
        "nextClaudeSessionId": null,
        "sessionFile": "<dataDir>/session_tester.json"
      },
      "archive": {
        "sessionId": null,
        "localSessionId": null,
        "sessionNumber": 7,
        "numberedLocalSessionId": "current-local",
        "contextTokens": null,
        "contextWindow": null,
        "sessionBytes": null,
        "sessionMessages": 0,
        "compactions": 0,
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "current-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 3,
            "compactions": 2,
            "autoWashAttempted": false
          }
        ],
        "todoSessions": {},
        "updatedAt": "<time>"
      },
      "events": [
        {
          "name": "session",
          "payload": {
            "agent": "tester",
            "sessionId": null,
            "reason": "runner-change"
          }
        },
        {
          "name": "todo",
          "payload": {
            "agent": "tester",
            "sessionId": null,
            "items": [],
            "updatedAt": null,
            "turnsSinceUpdate": 0,
            "reminded": false
          }
        },
        {
          "name": "background-task",
          "payload": {
            "agent": "tester",
            "action": "snapshot",
            "sessionId": null,
            "tasks": [],
            "updatedAt": null
          }
        }
      ]
    }
  ],
  [
    "E-repeated-crash",
    {
      "runtime": {
        "sessionId": null,
        "localSessionId": "<id-1>",
        "sessionNumber": 7,
        "numberedLocalSessionId": "current-local",
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "current-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 3,
            "compactions": 2,
            "autoWashAttempted": false
          },
          {
            "localSessionId": "<id-1>",
            "sessionId": null,
            "title": null,
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 0,
            "compactions": 0
          }
        ],
        "sessionMessages": 0,
        "sessionMessagesKnown": true,
        "compactions": 0,
        "contextTokens": null,
        "contextWindow": 1000,
        "sessionBytes": null,
        "untitledNewSessionId": null,
        "nextClaudeSessionId": null,
        "sessionFile": "<dataDir>/session_tester.json"
      },
      "archive": {
        "sessionId": null,
        "localSessionId": "<id-1>",
        "sessionNumber": 7,
        "numberedLocalSessionId": "current-local",
        "contextTokens": null,
        "contextWindow": 1000,
        "sessionBytes": null,
        "sessionMessages": 0,
        "compactions": 0,
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "current-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 3,
            "compactions": 2,
            "autoWashAttempted": false
          },
          {
            "localSessionId": "<id-1>",
            "sessionId": null,
            "title": null,
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 0,
            "compactions": 0
          }
        ],
        "todoSessions": {},
        "updatedAt": "<time>"
      },
      "events": [
        {
          "name": "log",
          "payload": {
            "kind": "process-start",
            "message": "process started (resume current-)"
          }
        },
        {
          "name": "state",
          "payload": {
            "agent": "tester",
            "state": "idle"
          }
        },
        {
          "name": "flow",
          "payload": {
            "agent": "tester",
            "id": "process-1",
            "kind": "process-error",
            "text": "process exited (code 1) · restarting in 8s (attempt 3)",
            "ts": "<time>",
            "level": "error",
            "turn": false,
            "showInConversation": true
          }
        },
        {
          "name": "queue:update",
          "payload": {
            "agent": "tester",
            "length": 0,
            "conversation": []
          }
        },
        {
          "name": "flow",
          "payload": {
            "agent": "tester",
            "id": "process-2",
            "kind": "process-error",
            "text": "process crashed repeatedly · session discarded and restarted",
            "ts": "<time>",
            "level": "error",
            "turn": false,
            "showInConversation": true
          }
        },
        {
          "name": "session:reset",
          "payload": {
            "reason": "repeated-crash"
          }
        },
        {
          "name": "session",
          "payload": {
            "agent": "tester",
            "sessionId": null,
            "reason": "reset"
          }
        },
        {
          "name": "todo",
          "payload": {
            "agent": "tester",
            "sessionId": "<id-1>",
            "items": [],
            "updatedAt": null,
            "turnsSinceUpdate": 0,
            "reminded": false
          }
        },
        {
          "name": "background-task",
          "payload": {
            "agent": "tester",
            "action": "snapshot",
            "sessionId": "<id-1>",
            "tasks": [],
            "updatedAt": null
          }
        },
        {
          "name": "state",
          "payload": {
            "agent": "tester",
            "state": "error"
          }
        }
      ]
    }
  ],
  [
    "F-load-pending-fork",
    {
      "runtime": {
        "sessionId": null,
        "localSessionId": "pending-local",
        "sessionNumber": 7,
        "numberedLocalSessionId": "current-local",
        "sessions": [
          {
            "localSessionId": "pending-local",
            "sessionId": null,
            "title": "Imported",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 0,
            "compactions": 0,
            "autoWashAttempted": false
          }
        ],
        "sessionMessages": 0,
        "sessionMessagesKnown": true,
        "compactions": 0,
        "contextTokens": 123,
        "contextWindow": 456,
        "sessionBytes": 789,
        "untitledNewSessionId": null,
        "nextClaudeSessionId": null,
        "sessionFile": "<dataDir>/session_tester.json"
      },
      "archive": {
        "sessionId": null,
        "localSessionId": "pending-local",
        "sessionNumber": 7,
        "numberedLocalSessionId": "current-local",
        "contextTokens": 123,
        "contextWindow": 456,
        "sessionBytes": 789,
        "sessionMessages": 0,
        "compactions": 0,
        "sessions": [
          {
            "localSessionId": "pending-local",
            "sessionId": null,
            "title": "Imported",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 0,
            "compactions": 0,
            "autoWashAttempted": false
          }
        ],
        "todoSessions": {},
        "updatedAt": "<time>"
      },
      "events": []
    }
  ],
  [
    "G-load-runner-mismatch",
    {
      "runtime": {
        "sessionId": null,
        "localSessionId": null,
        "sessionNumber": 7,
        "numberedLocalSessionId": "current-local",
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "current-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "pi",
            "sessionMessages": 3,
            "compactions": 2,
            "autoWashAttempted": false
          }
        ],
        "sessionMessages": 0,
        "sessionMessagesKnown": true,
        "compactions": 0,
        "contextTokens": null,
        "contextWindow": 1000,
        "sessionBytes": null,
        "untitledNewSessionId": null,
        "nextClaudeSessionId": null,
        "sessionFile": "<dataDir>/session_tester.json"
      },
      "archive": {
        "sessionId": null,
        "localSessionId": null,
        "sessionNumber": 7,
        "numberedLocalSessionId": "current-local",
        "contextTokens": null,
        "contextWindow": 1000,
        "sessionBytes": null,
        "sessionMessages": 0,
        "compactions": 0,
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "current-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "pi",
            "sessionMessages": 3,
            "compactions": 2,
            "autoWashAttempted": false
          }
        ],
        "todoSessions": {},
        "updatedAt": "<time>"
      },
      "events": []
    }
  ],
  [
    "H-current-entry-no-id",
    {
      "runtime": {
        "sessionId": "new-cli",
        "localSessionId": "current-local",
        "sessionNumber": 7,
        "numberedLocalSessionId": "current-local",
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "new-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 0,
            "compactions": 0,
            "autoWashAttempted": false
          }
        ],
        "sessionMessages": 0,
        "sessionMessagesKnown": true,
        "compactions": 0,
        "contextTokens": 123,
        "contextWindow": 456,
        "sessionBytes": 789,
        "untitledNewSessionId": "new-cli",
        "nextClaudeSessionId": null,
        "sessionFile": "<dataDir>/session_tester.json"
      },
      "archive": {
        "sessionId": "new-cli",
        "localSessionId": "current-local",
        "sessionNumber": 7,
        "numberedLocalSessionId": "current-local",
        "contextTokens": 123,
        "contextWindow": 456,
        "sessionBytes": 789,
        "sessionMessages": 0,
        "compactions": 0,
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "new-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 0,
            "compactions": 0,
            "autoWashAttempted": false
          }
        ],
        "todoSessions": {},
        "updatedAt": "<time>"
      },
      "events": [
        {
          "name": "log",
          "payload": {
            "kind": "process-start",
            "message": "process started (new session)"
          }
        },
        {
          "name": "state",
          "payload": {
            "agent": "tester",
            "state": "idle"
          }
        },
        {
          "name": "session",
          "payload": {
            "agent": "tester",
            "sessionId": "new-cli",
            "localSessionId": "current-local",
            "reason": "new"
          }
        },
        {
          "name": "todo",
          "payload": {
            "agent": "tester",
            "sessionId": "current-local",
            "items": [],
            "updatedAt": null,
            "turnsSinceUpdate": 0,
            "reminded": false
          }
        },
        {
          "name": "background-task",
          "payload": {
            "agent": "tester",
            "action": "snapshot",
            "sessionId": "current-local",
            "tasks": [],
            "updatedAt": null
          }
        },
        {
          "name": "flow",
          "payload": {
            "agent": "tester",
            "id": "<id-1>",
            "kind": "raw",
            "showInConversation": true,
            "text": "session",
            "ts": "<time>",
            "turn": false
          }
        }
      ]
    }
  ],
  [
    "H-unknown-id",
    {
      "runtime": {
        "sessionId": "unknown-cli",
        "localSessionId": "<id-1>",
        "sessionNumber": 8,
        "numberedLocalSessionId": "<id-1>",
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "current-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 3,
            "compactions": 2,
            "autoWashAttempted": false
          },
          {
            "localSessionId": "<id-1>",
            "sessionId": "unknown-cli",
            "title": null,
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 3,
            "compactions": 0
          }
        ],
        "sessionMessages": 3,
        "sessionMessagesKnown": true,
        "compactions": 0,
        "contextTokens": 123,
        "contextWindow": 456,
        "sessionBytes": 789,
        "untitledNewSessionId": null,
        "nextClaudeSessionId": null,
        "sessionFile": "<dataDir>/session_tester.json"
      },
      "archive": {
        "sessionId": "unknown-cli",
        "localSessionId": "<id-1>",
        "sessionNumber": 8,
        "numberedLocalSessionId": "<id-1>",
        "contextTokens": 123,
        "contextWindow": 456,
        "sessionBytes": 789,
        "sessionMessages": 3,
        "compactions": 0,
        "sessions": [
          {
            "localSessionId": "current-local",
            "sessionId": "current-cli",
            "title": "Current",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 3,
            "compactions": 2,
            "autoWashAttempted": false
          },
          {
            "localSessionId": "<id-1>",
            "sessionId": "unknown-cli",
            "title": null,
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 3,
            "compactions": 0
          }
        ],
        "todoSessions": {},
        "updatedAt": "<time>"
      },
      "events": [
        {
          "name": "session",
          "payload": {
            "agent": "tester",
            "sessionId": "unknown-cli",
            "localSessionId": "<id-1>",
            "sessionNumber": 8,
            "reason": "new"
          }
        },
        {
          "name": "todo",
          "payload": {
            "agent": "tester",
            "sessionId": "<id-1>",
            "items": [],
            "updatedAt": null,
            "turnsSinceUpdate": 0,
            "reminded": false
          }
        },
        {
          "name": "background-task",
          "payload": {
            "agent": "tester",
            "action": "snapshot",
            "sessionId": "<id-1>",
            "tasks": [],
            "updatedAt": null
          }
        }
      ]
    }
  ],
  [
    "H-legacy-fork-id-arrives",
    {
      "runtime": {
        "sessionId": "source-cli",
        "localSessionId": "pending-local",
        "sessionNumber": 8,
        "numberedLocalSessionId": "pending-local",
        "sessions": [
          {
            "localSessionId": "pending-local",
            "sessionId": "source-cli",
            "title": "Imported",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 0,
            "compactions": 0,
            "autoWashAttempted": false
          }
        ],
        "sessionMessages": 0,
        "sessionMessagesKnown": true,
        "compactions": 0,
        "contextTokens": 123,
        "contextWindow": 456,
        "sessionBytes": 789,
        "untitledNewSessionId": "source-cli",
        "nextClaudeSessionId": null,
        "sessionFile": "<dataDir>/session_tester.json"
      },
      "archive": {
        "sessionId": "source-cli",
        "localSessionId": "pending-local",
        "sessionNumber": 8,
        "numberedLocalSessionId": "pending-local",
        "contextTokens": 123,
        "contextWindow": 456,
        "sessionBytes": 789,
        "sessionMessages": 0,
        "compactions": 0,
        "sessions": [
          {
            "localSessionId": "pending-local",
            "sessionId": "source-cli",
            "title": "Imported",
            "startedAt": "<time>",
            "lastActiveAt": "<time>",
            "runner": "claude",
            "sessionMessages": 0,
            "compactions": 0,
            "autoWashAttempted": false
          }
        ],
        "todoSessions": {},
        "updatedAt": "<time>"
      },
      "events": [
        {
          "name": "session",
          "payload": {
            "agent": "tester",
            "localSessionId": "pending-local",
            "reason": "new",
            "sessionId": "source-cli",
            "sessionNumber": 8
          }
        },
        {
          "name": "todo",
          "payload": {
            "agent": "tester",
            "items": [],
            "reminded": false,
            "sessionId": "pending-local",
            "turnsSinceUpdate": 0,
            "updatedAt": null
          }
        },
        {
          "name": "background-task",
          "payload": {
            "action": "snapshot",
            "agent": "tester",
            "sessionId": "pending-local",
            "tasks": [],
            "updatedAt": null
          }
        }
      ]
    }
  ]
];
  assert.deepEqual(JSON.parse(JSON.stringify(scenarios)), expected);
});
