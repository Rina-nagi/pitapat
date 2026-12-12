const test = require('node:test');
const assert = require('node:assert/strict');
const microphoneAccess = require('../desktop/main/microphoneAccess');

function preferences(status, answer) {
  const asked = [];
  return {
    asked,
    getMediaAccessStatus: media => { assert.equal(media, 'microphone'); return status; },
    askForMediaAccess: async media => { asked.push(media); return answer; },
  };
}

const MAC_WHERE = '在「系统设置 → 隐私与安全性 → 麦克风」里打开 Pitapat，再重新拨打。';

test('mac asks the system once only while the choice is undecided and follows the answer', async () => {
  for (const answer of [true, false]) {
    const prefs = preferences('not-determined', answer);
    assert.deepEqual(await microphoneAccess({ platform: 'darwin', systemPreferences: prefs }), { granted: answer, message: MAC_WHERE });
    assert.deepEqual(prefs.asked, ['microphone']);
  }
  for (const [status, granted] of [['granted', true], ['denied', false], ['restricted', false]]) {
    const prefs = preferences(status, true);
    assert.deepEqual(await microphoneAccess({ platform: 'darwin', systemPreferences: prefs }), { granted, message: MAC_WHERE }, status);
    assert.deepEqual(prefs.asked, [], status);
  }
});

test('windows reads the status without prompting and points to its own privacy page', async () => {
  for (const [status, granted] of [['granted', true], ['denied', false], ['not-determined', true]]) {
    const prefs = preferences(status, false);
    const result = await microphoneAccess({ platform: 'win32', systemPreferences: prefs });
    assert.equal(result.granted, granted, status);
    assert.match(result.message, /设置 → 隐私和安全性 → 麦克风/);
    assert.deepEqual(prefs.asked, [], status);
  }
});

test('systems without a media access api are treated as granted and never touch the api', async () => {
  const untouchable = { getMediaAccessStatus() { throw new Error('not on this system'); }, askForMediaAccess() { throw new Error('not on this system'); } };
  const result = await microphoneAccess({ platform: 'linux', systemPreferences: untouchable });
  assert.equal(result.granted, true);
  assert.match(result.message, /允许 Pitapat 使用麦克风/);
});
