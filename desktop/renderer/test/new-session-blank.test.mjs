import test from 'node:test';
import assert from 'node:assert/strict';
import { changeCrewSession } from '../src/crewSessionChange.js';
import { emptyRoom } from '../src/roomEvents.js';

function context(answer) {
  const posts = [], notices = [], statusLoads = [], room = emptyRoom('w1');
  const api = async (route, init) => { posts.push([route, init.body]); return answer(); };
  return { posts, notices, statusLoads, room, run: (localSessionId, how) => changeCrewSession({
    client: { api, key: (...parts) => parts.join(':') },
    sessionSubmit: { run: async (_key, fn) => ({ value: await fn() }) },
    lifecycle: { current: { room: () => room, todoRevision() {}, backgroundRevision() {}, sessionChanged() {}, loadSessions() {}, loadStatus: () => statusLoads.push(true) } },
    roomWrite: (_id, fn) => Object.assign(room, fn(room)),
    setNotice: text => notices.push(text),
  }, 'w1', localSessionId, how) };
}

test('the choice dialog asks rotate force or session/new only if still unheld; plain new / switch keep their bodies', async () => {
  const h = context(() => ({ ok: true }));
  assert.equal(await h.run(undefined, { blank: true, ifUnheld: true }), true);
  await h.run(undefined, { blank: false, ifUnheld: true });
  await h.run(); await h.run('local-2');
  assert.deepEqual(h.posts, [
    ['/api/agents/w1/session/rotate', { force: true, ifUnheld: true }],
    ['/api/agents/w1/session/new', { ifUnheld: true }],
    ['/api/agents/w1/session/new', {}],
    ['/api/agents/w1/session/switch', { localSessionId: 'local-2' }],
  ]);
});

test('a refused blank session says why, reports failure and clears the pending flag', async () => {
  const refusal = code => () => { throw Object.assign(new Error('refused'), { status: code === 'session_rotation_unsupported' ? 501 : 409, code }); };
  for (const [code, words] of [['agent_busy', '小机手上还有事，停下再开。'], ['side_collected', '这只副窗收起着，开不了空白会话；什么都没变。'], ['session_rotation_unsupported', '这个窗口开不了空白会话；什么都没变。']]) {
    const h = context(refusal(code));
    assert.equal(await h.run(undefined, { blank: true }), false);
    assert.deepEqual(h.notices, [words]); assert.equal(h.room.sessionPending, false);
  }
  const busyWash = context(refusal('agent_busy'));
  await busyWash.run();
  assert.deepEqual(busyWash.notices, ['小机在忙，等它说完再洗脸。']);
});

test('a window held between the choice and the click says nothing changed and reloads status, either choice; the held confirm keeps the backend words', async () => {
  const held = code => () => { throw Object.assign(new Error('窗口被判停着'), { status: 409, code }); };
  for (const code of ['cybersecurity_hold', 'session_rejected_hold']) {
    for (const blank of [true, false]) {
      const h = context(held(code));
      assert.equal(await h.run(undefined, { blank, ifUnheld: true }), false);
      assert.deepEqual(h.notices, ['这个窗口刚被判停，什么都没变。']); assert.equal(h.statusLoads.length, 1);
    }
  }
  const heldConfirm = context(held('cybersecurity_hold'));
  await heldConfirm.run();
  assert.deepEqual(heldConfirm.notices, ['窗口被判停着']);
});
