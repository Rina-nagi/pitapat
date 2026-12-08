'use strict';

const { mock } = require('node:test');
mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { copyFixture } = require('./mouse-bodies-fixture.cjs');
test.after(() => mock.timers.reset());

function commands(f) {
  return JSON.parse(fs.readFileSync(path.join(f.h.dir, 'device-commands.json'), 'utf8'));
}

test('candidates：完整clashes超64KiB回413带code，不截断、不动工作区', async t => {
  const f = await copyFixture(t, { configureSpaces(home) {
    for (let index = 0; index < 900; index++) home.push({ id: `clash-${index}-${'x'.repeat(40)}`, displayName: 'Companion',
      workDir: path.join(path.dirname(home[0].workDir), `home-clash-${index}`) });
  } });
  const before = await f.snapshot();
  const listed = await f.listed();
  assert.equal(listed.status, 413, JSON.stringify(listed.body));
  assert.equal(listed.body.code, 'copy_list_too_large');
  assert.match(listed.body.error, /工作区太多/);
  assert.equal(listed.body.candidates, undefined);
  assert.equal(commands(f).find(row => row.name === 'mouse-copy-list').status, 'done');
  assert.deepEqual(await f.snapshot(), before);
});

test('candidates：成员list自身超命令通道上限，真回failed，家立即413而非一直202', async t => {
  const f = await copyFixture(t, { configureSpaces(home, member) {
    for (let index = 0; index < 50; index++) member.push({ id: `many-${index}`, displayName: `工作区${index}${'界'.repeat(110)}`,
      workDir: path.join(path.dirname(member[0].workDir), `member-many-${index}`),
      homeIdentity: { id: `many-${index}`, name: `鼠${index}`, aliases: Array.from({ length: 20 }, (_, alias) =>
        `别名-${index}-${alias}-${'字'.repeat(45)}`) } });
  } });
  const listed = await f.listed();
  assert.equal(listed.status, 413, JSON.stringify(listed.body));
  assert.equal(listed.body.code, 'copy_list_too_large');
  const command = commands(f).find(row => row.name === 'mouse-copy-list');
  assert.equal(command.status, 'failed');
  assert.equal(command.reason, 'copy_list_too_large');
  assert.equal((await f.candidates()).status, 413);
});

test('candidates：同台并发只问一次，30秒缓存复用，过期才再问', async t => {
  const f = await copyFixture(t);
  const replies = await Promise.all([f.candidates(), f.candidates()]);
  assert.deepEqual(replies.map(reply => reply.status), [202, 202]);
  assert.equal(commands(f).filter(row => row.name === 'mouse-copy-list').length, 1);
  const listed = await f.listed();
  assert.equal(listed.status, 200);
  assert.deepEqual((await f.candidates()).body, listed.body);
  assert.equal(commands(f).filter(row => row.name === 'mouse-copy-list').length, 1);
  f.clock.tick(30001);
  assert.equal((await f.candidates()).status, 202);
  assert.equal(commands(f).filter(row => row.name === 'mouse-copy-list').length, 2);
  assert.equal((await f.listed()).status, 200);
});
