'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { test, assert } = require('./routes-helpers.cjs');
const { commandProcess } = require('./mouse-bodies-fixture.cjs');
const prepareFactorySeats = require('../src/lib/factory-seats');
const { DOC_FILES } = require('../src/lib/workspace-docs');

test('双独立后台：出厂Companion真推撞名，家覆盖后收下，再由成员转发另一工作区new', async t => {
  let homeSpace, memberSpace, extraSpace;
  const put = (directory, file, content) => {
    const target = path.join(directory, ...file.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  const roster = (fakeHome, member) => {
    const result = prepareFactorySeats(path.join(fakeHome, 'mousecrew'));
    const companion = result.workspaces.find(space => space.companion === true);
    if (member) {
      companion.homeIdentity = { id: 'copy-companion-mouse', name: 'Companion', aliases: [] };
      memberSpace = companion;
    } else homeSpace = companion;
    const id = member ? 'copy-process-member' : 'copy-process-home';
    result.agents.push({ id, workspace: companion.id, displayName: 'Companion', transport: 'local', runner: 'exec',
      exec: { command: process.execPath, args: ['--version'] }, ...(member ? { homeIdentity: { id, aliases: [] } } : {}) });
    for (const file of Object.values(DOC_FILES)) put(companion.workDir, file, `${member ? '成员' : '家原来'} ${file}\n`);
    put(companion.workDir, '.agents/skills/copy-personal/SKILL.md', `${member ? '成员' : '家原来'} skill\n`);
    if (member) {
      extraSpace = { id: 'copy-extra', displayName: '另一个工作区', workDir: path.join(fakeHome, 'extra'),
        homeIdentity: { id: 'copy-extra-mouse', name: '另一只鼠', aliases: [] } };
      result.workspaces.push(extraSpace);
      for (const file of Object.values(DOC_FILES)) put(extraSpace.workDir, file, `另一间 ${file}\n`);
      put(extraSpace.workDir, '.agents/skills/extra-personal/SKILL.md', '另一间自己的 skill\n');
      put(companion.workDir, 'project-code.js', '不属于鼠自己的文件');
    }
    return result;
  };
  const h = await commandProcess(t, { mode: 'copy', roster: fakeHome => roster(fakeHome, false) });
  await h.start();
  const pairing = await h.call('POST', '/api/device-pair/codes');
  assert.equal(pairing.status, 200);
  const paired = await h.call('POST', '/api/device-pair/pair', { code: pairing.body.code, name: '双后台成员' }, null);
  assert.equal(paired.status, 200);
  const member = await commandProcess(t, { mode: 'copy', roster: fakeHome => roster(fakeHome, true),
    homeBridge: { kind: 'mousecrew', privateUrl: h.base, publicUrl: h.base }, homeKey: paired.body.device.key });
  await member.start();
  assert.notEqual(h.backend.child.pid, member.backend.child.pid);
  assert.notEqual(h.backend.child.pid, process.pid);
  assert.notEqual(member.backend.child.pid, process.pid);
  const wait = async (read, ready, description) => {
    let value;
    for (let count = 0; count < 300; count++) {
      await Promise.all([h.backend.rpc('tick', 250), member.backend.rpc('tick', 250)]);
      await new Promise(resolve => setImmediate(resolve));
      value = await read();
      if (ready(value)) return value;
    }
    assert.fail(`${description}: ${JSON.stringify(value)}`);
  };
  await wait(async () => member.backend.output(), value => value.stderr.includes('名册上报被拒'), '成员没有真推名册或没有收到撞名拒收');
  const device = fs.readFileSync(path.join(member.dir, 'machine-id'), 'utf8').trim();
  const initial = (await h.call('GET', '/api/roster?group=app')).body.roster;
  assert.ok(initial.some(row => row.id === 'copy-process-home'));
  assert.equal(initial.some(row => row.id === 'copy-process-member'), false);
  const listed = await wait(() => h.call('GET', `/api/mouse-copy/candidates?device=${device}&direction=to_home`),
    reply => reply.status !== 202, '家里候选没有结束');
  assert.equal(listed.status, 200, JSON.stringify(listed.body));
  const candidate = listed.body.candidates.find(row => row.displayName === 'Companion');
  assert.ok(candidate);
  assert.equal(candidate.mouse, memberSpace.homeIdentity.id);
  assert.equal(candidate.state, 'clash');
  assert.ok(candidate.clashes.some(row => row.workspaceId === homeSpace.id));
  const finish = async (caller, mouse, mode, target) => {
    const started = await caller.call('POST', '/api/mouse-copy', { direction: 'to_home', device, mouse, mode, target });
    assert.equal(started.status, 202, JSON.stringify(started.body));
    const read = await wait(() => caller.call('GET', `/api/mouse-copy/${started.body.job.id}`),
      reply => reply.status !== 200 || reply.body.state !== 'running', '双后台拷贝没有结束');
    assert.equal(read.status, 200, JSON.stringify(read.body));
    assert.equal(read.body.state, 'done', JSON.stringify(read.body));
    return read.body;
  };
  const copied = await finish(h, candidate.mouse, 'overwrite', homeSpace.id);
  assert.equal(copied.workspaceId, homeSpace.id);
  const accepted = (await h.call('GET', '/api/roster?group=app')).body.roster;
  assert.ok(accepted.some(row => row.id === 'copy-process-member'));
  const history = fs.readdirSync(path.join(homeSpace.workDir, '.mousecrew/doc-history'))
    .map(file => fs.readFileSync(path.join(homeSpace.workDir, '.mousecrew/doc-history', file), 'utf8'));
  for (const file of Object.values(DOC_FILES)) {
    assert.equal(fs.readFileSync(path.join(homeSpace.workDir, file), 'utf8'), `成员 ${file}\n`);
    assert.ok(history.includes(`家原来 ${file}\n`));
  }
  const heads = (await h.call('GET', `/api/mouse-files/${candidate.mouse}`)).body.files;
  assert.ok(heads.some(file => file.path === '.agents/skills/copy-personal/SKILL.md'));
  assert.equal(heads.some(file => file.path === 'project-code.js'), false);
  for (const file of heads) assert.deepEqual(fs.readFileSync(path.join(homeSpace.workDir, file.path)),
    fs.readFileSync(path.join(memberSpace.workDir, file.path)));
  const spacesBefore = (await h.call('GET', '/api/workspaces')).body.workspaces;
  const extra = await finish(member, extraSpace.homeIdentity.id, 'new', null);
  const spacesAfter = (await h.call('GET', '/api/workspaces')).body.workspaces;
  assert.equal(spacesAfter.length, spacesBefore.length + 1);
  const destination = spacesAfter.find(space => space.id === extra.workspaceId);
  assert.ok(destination);
  assert.equal(destination.homeIdentity.id, extraSpace.homeIdentity.id);
  for (const file of [...Object.values(DOC_FILES), '.agents/skills/extra-personal/SKILL.md'])
    assert.equal(fs.readFileSync(path.join(destination.workDir, file), 'utf8'), fs.readFileSync(path.join(extraSpace.workDir, file), 'utf8'));
  const records = (await h.call('GET', '/api/mouse-bodies')).body.mice;
  for (const [mouse, workspaceId] of [[candidate.mouse, homeSpace.id], [extraSpace.homeIdentity.id, extra.workspaceId]])
    assert.deepEqual(records.find(row => row.mouse === mouse), { mouse, origin: { workspaceId, device: null }, devices: [device] });
  const commands = JSON.parse(fs.readFileSync(path.join(h.dir, 'device-commands.json'), 'utf8'));
  assert.ok(commands.some(row => row.name === 'mouse-copy-list' && row.status === 'done'));
  assert.equal(commands.filter(row => row.name === 'mouse-copy-push' && row.status === 'done').length, 2);
});
