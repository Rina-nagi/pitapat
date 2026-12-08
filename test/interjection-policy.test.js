'use strict';

// interjection-policy.test.js — 一条规则一张表：插进来的这句能不能并进正在跑的那一轮
// （canJoin），Claude 续轮的回话去哪儿（followupReply）。纯函数，不碰进程和网。

const test = require('node:test');
const assert = require('node:assert/strict');
const { canJoin, followupReply } = require('../src/lib/interjection-policy');

const HOME_DM = { source: 'background', caller: 'dm:home' };
const HOME_GROUP = { source: 'home-group', caller: 'group:bridge' };
const LOCAL_DM = { source: 'dm', caller: 'dm' };
const LOCAL_COMMAND = { source: 'dm', caller: 'dm:command', command: 'skill:echo' };
const APP_GROUP = { source: 'app-group', caller: 'group:app' };
const SLASH = { slashCommand: true };

test('canJoin: this machine\'s private message never joins a turn whose reply lands in the home group', () => {
  assert.equal(canJoin(LOCAL_DM, { replyHome: 'group' }), false);
  assert.equal(canJoin(LOCAL_COMMAND, { replyHome: 'group', ...SLASH }), false);
  assert.equal(canJoin(LOCAL_DM, { replyHome: 'dm' }), true, 'a home dm turn shows its reply here too');
  assert.equal(canJoin(LOCAL_DM, { replyHome: null }), true, 'today\'s behaviour, unchanged');
});

test('canJoin: a home private message only joins a turn already replying to that conversation', () => {
  assert.equal(canJoin(HOME_DM, { replyHome: 'dm' }), true);
  assert.equal(canJoin(HOME_DM, { replyHome: 'group' }), false);
  assert.equal(canJoin(HOME_DM, { replyHome: null }), false);
  assert.equal(canJoin(HOME_DM, { replyHome: null, groupTurn: true }), false);
});

test('canJoin: a home group batch and an App group message keep today\'s behaviour', () => {
  assert.equal(canJoin(HOME_GROUP, { replyHome: 'group' }), true);
  assert.equal(canJoin(HOME_GROUP, { replyHome: 'dm' }), true);
  assert.equal(canJoin(HOME_GROUP, { replyHome: null }), true);
  assert.equal(canJoin(APP_GROUP, { replyHome: null, groupTurn: true }), true);
  assert.equal(canJoin(APP_GROUP, { replyHome: 'group' }), true);
});

test('canJoin: an App group turn takes nothing but App group messages', () => {
  for (const opts of [HOME_DM, HOME_GROUP, LOCAL_DM, LOCAL_COMMAND]) {
    assert.equal(canJoin(opts, { groupTurn: true, ...SLASH }), false);
  }
});

test('canJoin: slash commands from this machine need the brain\'s own capability', () => {
  assert.equal(canJoin(LOCAL_COMMAND, { replyHome: null }), false, 'no capability ⇒ not a command interjection');
  assert.equal(canJoin(LOCAL_COMMAND, { replyHome: null, ...SLASH }), true);
});

test('canJoin: paths outside the whitelist still never join', () => {
  for (const opts of [
    { source: 'dm', caller: 'dm:telegram' },
    { source: 'background', caller: 'heartbeat:bridge' },
    { source: 'background', caller: 'order:wake' },
    { source: 'home-dm', caller: 'group:bridge' },
    { caller: 'dm:home', source: 'home-group' },
    {},
  ]) {
    for (const turn of [{ replyHome: 'dm' }, { replyHome: 'group' }, { replyHome: null }]) {
      assert.equal(canJoin(opts, turn), false, JSON.stringify(opts));
    }
  }
});

test('followupReply: a home private ticket owns the follow-up turn wherever it sits in the batch', () => {
  const group = { caller: 'group:bridge', homeReply: 'group' };
  const dm = { caller: 'dm:home', homeReply: 'dm' };
  assert.deepEqual(followupReply([group, dm]), { caller: 'dm:home', homeReply: 'dm' });
  assert.deepEqual(followupReply([dm, group]), { caller: 'dm:home', homeReply: 'dm' });
  assert.deepEqual(followupReply([dm]), { caller: 'dm:home', homeReply: 'dm' });
});

test('followupReply: without a home private ticket the reply goes where every ticket can see it', () => {
  assert.deepEqual(followupReply([{ caller: 'group:bridge', homeReply: 'group' },
    { caller: 'group:bridge', homeReply: 'group' }]), { caller: 'group:bridge', homeReply: 'group' });
  assert.deepEqual(followupReply([{ caller: 'group:bridge' }]),
    { caller: 'group:bridge', homeReply: null }, 'an external batch sends nothing home');
  assert.deepEqual(followupReply([{ caller: 'group:bridge' }, { caller: 'dm' }]),
    { caller: 'dm', homeReply: null }, 'mixed stays on this machine, as before');
  assert.deepEqual(followupReply([]), { caller: 'dm', homeReply: null });
});