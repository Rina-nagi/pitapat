const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { SKIP_REPLY } = require('../src/lib/meeting-service');

test('meeting UI exact skip text matches the backend without importing backend implementation', () => {
  const source = fs.readFileSync(path.join(__dirname, '../desktop/renderer/src/meetingMessages.js'), 'utf8');
  assert.equal(source.match(/export const MEETING_SKIP_REPLY = '([^']+)'/)[1], SKIP_REPLY);
  assert.doesNotMatch(source, /from ['"].*src\/lib/);
});

test('meeting UI chat, close, pause and history routes exist in the backend router', () => {
  const state = fs.readFileSync(path.join(__dirname, '../desktop/renderer/src/meetingRoomState.js'), 'utf8');
  const router = fs.readFileSync(path.join(__dirname, '../src/routes/meetings.js'), 'utf8');
  for (const [verb, suffix] of [['post', 'chat'], ['post', 'close'], ['post', 'pause'], ['get', 'history']]) {
    assert.ok(state.includes(`/${suffix}`), `UI uses ${suffix}`);
    assert.ok(router.includes(`router.${verb}('/api/meetings/:id/${suffix}'`), `${verb} ${suffix} is served`);
  }
  assert.doesNotMatch(state, /\/events/);
});
