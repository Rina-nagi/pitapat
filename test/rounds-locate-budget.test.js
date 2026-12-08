'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { inspect } = require('../src/lib/round-eligibility');

const TAG = 'session-line-withdraw';
const ENTRIES = 30;

const RUNNERS = {
  claude: {
    lines: () => [{ type: 'user', uuid: 'root', note: TAG, message: { role: 'user', content: 'one' } },
      ...Array.from({ length: ENTRIES }, (_, at) => ({ type: 'assistant', uuid: `a${at}`, note: TAG,
        message: { role: 'assistant', content: [] } }))],
    boundary: at => ({ uuid: `a${at}` }),
  },
  pi: {
    lines: () => [{ type: 'session', id: 'pi-session', note: TAG },
      ...Array.from({ length: ENTRIES }, (_, at) => ({ type: 'message', id: `a${at}`, parentId: at ? `a${at - 1}` : null,
        note: TAG, message: { role: 'assistant', content: [] } }))],
    boundary: at => ({ sessionId: 'pi-session', entryId: `a${at}` }),
  },
};

function fixture(t, candidates, runner) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'locate-budget-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'session.jsonl');
  const lines = RUNNERS[runner].lines();
  fs.writeFileSync(file, lines.map(line => JSON.stringify(line)).join('\n') + '\n');
  const sessionId = `${runner}-session`;
  const rows = [];
  for (let at = 0; at < candidates; at += 1) {
    rows.push({ id: at + 1, role: 'user', metadata: JSON.stringify({ dm: true, localSessionId: sessionId,
      retractBoundary: { runner, sessionId, boundary: RUNNERS[runner].boundary(at),
        turnId: `turn-${at}`, startedAfterMessageId: 0, preceding: [], queuedMessageIds: [] } }) });
  }
  const manager = { get: () => ({ id: 'window', transport: 'local', runner }),
    runtime: () => ({ localSessionId: sessionId, sessionId, currentSessionFile: () => file }) };
  const store = { msg: { all: { all: () => rows } } };
  const archive = { ready: true, directory: path.join(root, 'archive'), repository: { archiveMessageIdsFor: () => [] } };
  return { lineCount: lines.length, inspect: () => inspect({ manager, store, archive, targetId: 1 }, 'window') };
}

function countLineParses(action) {
  const real = JSON.parse;
  let count = 0;
  JSON.parse = function counted(text, ...rest) {
    if (typeof text === 'string' && text.includes(TAG)) count += 1;
    return real.call(this, text, ...rest);
  };
  try { return { result: action(), count }; }
  finally { JSON.parse = real; }
}

for (const runner of Object.keys(RUNNERS)) {
  test(`${runner}: checking one round parses the session file once whether the window holds 3 or 30 rounds`, t => {
    const few = countLineParses(() => fixture(t, 3, runner).inspect());
    const many = countLineParses(() => fixture(t, 30, runner).inspect());
    assert.equal(few.result.candidates.length, 1);
    assert.equal(many.result.candidates.length, 1);
    assert.equal(few.count, 31, `窗里 3 轮、核一轮解析了 ${few.count} 行，文件 31 行`);
    assert.equal(many.count, few.count, `窗里 30 轮解析了 ${many.count} 行，3 轮 ${few.count} 行`);
  });

  test(`${runner}: no candidate means the session file is never parsed`, t => {
    const none = countLineParses(() => fixture(t, 0, runner).inspect());
    assert.deepEqual(none.result.candidates, []);
    assert.equal(none.count, 0, `一条候选都没有却解析了 ${none.count} 行`);
  });
}
