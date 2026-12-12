'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rig, companionRoster, until } = require('./fixtures/companion-home-address-rig.cjs');
const { validateAgents } = require('../src/config');
const { homeIdFor, mainHomeIdentityFor } = require('../src/lib/side-window');
const MouseCopyAdoption = require('../src/lib/mouse-copy-adoption');

const OLD = { id: 'companion-a', name: 'Mouse A', aliases: [] };
const NEW = { id: 'moved-a', name: 'Mouse Moved', aliases: ['moved'] };

// The second main's address exactly as opening it under `identity` derives it.
const secondMain = (identity, windowId) => mainHomeIdentityFor(identity, windowId, [{ homeIdentity: identity }]);

// Two mains, an open side and a collected side, every address derived from OLD.
function derivedRoster() {
  const roster = companionRoster({ side: true });
  const [, a2, aside] = roster.agents;
  a2.homeIdentity = secondMain(OLD, 'a2');
  aside.homeIdentity = { id: homeIdFor(OLD.id, 'aside'), aliases: ['A side'] };
  roster.agents.push({ id: 'acollected', workspace: 'A', displayName: 'A collected',
    homeIdentity: { id: homeIdFor(OLD.id, 'acollected'), aliases: [] },
    side: { parent: 'a1', branch: 'earlier', parentThread: 'earlier', collected: true } });
  return roster;
}

function singleMains(workspaceIds) {
  const roster = companionRoster({ twoMice: workspaceIds.length > 1 });
  for (const space of roster.workspaces) space.companion = false;
  roster.agents = roster.agents.filter(row => row.id.endsWith('1'));
  return roster;
}

const claim = (h, homeIdentity) => h.member.call('PATCH', '/api/agents/a1/settings', { homeIdentity });
const addresses = h => Object.fromEntries(h.stored().agents.map(row => [row.id, row.homeIdentity]));
const valid = stored => assert.deepEqual(validateAgents(stored.agents, stored.workspaces).errors, []);
const homeListed = async h => (await h.home.call('GET', '/api/roster?group=app')).body.roster.map(row => row.id);
async function untilHome(h, check, what) {
  for (let i = 0; i < 300; i++) {
    if (check(await homeListed(h))) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail(what);
}

for (const id of ['Main-2', '主窗二']) {
  test(`home-address legacy claim: ${id} receives a valid distinct address`, async t => {
    const roster = companionRoster({ addressed: false });
    roster.agents[1].id = id;
    const identity = { id: 'moon', name: 'Mouse A', aliases: [] };
    roster.workspaces[0].homeIdentity = identity;
    const h = await rig(t, { roster });
    assert.ok(h.stored().agents.every(row => !row.homeIdentity));
    const result = await h.member.call('PATCH', '/api/agents/a1/settings', { homeIdentity: identity });
    assert.equal(result.status, 200, JSON.stringify(result.body));
    const stored = h.stored();
    assert.equal(stored.agents[0].homeIdentity.id, identity.id);
    assert.match(stored.agents[1].homeIdentity.id, /^[a-z][a-z0-9_-]{0,63}$/);
    assert.notEqual(stored.agents[1].homeIdentity.id, identity.id);
    assert.deepEqual(stored.agents[1].homeIdentity.aliases, []);
    assert.deepEqual(validateAgents(stored.agents, stored.workspaces).errors, []);
    const publicRoster = await h.member.call('GET', '/api/roster');
    assert.equal(publicRoster.status, 200);
    assert.deepEqual(publicRoster.body.roster.map(row => row.id), stored.agents.map(row => row.homeIdentity.id));
  });
}

test('home-address reclaim: a single main on the workspace address takes the new identity whole', async t => {
  const h = await rig(t, { roster: singleMains(['A']) });
  const result = await claim(h, NEW);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(addresses(h), { a1: NEW }, 'the main address equals the new identity');
  assert.deepEqual(h.stored().workspaces[0].homeIdentity, NEW);
  valid(h.stored());
  assert.deepEqual(h.manager.get('a1').homeIdentity, NEW);
});

test('home-address reclaim: mains and sides derived from the old identity are derived again from the new one', async t => {
  const h = await rig(t, { roster: derivedRoster() });
  const result = await claim(h, NEW);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(addresses(h), {
    a1: NEW,
    a2: secondMain(NEW, 'a2'),
    aside: { id: homeIdFor(NEW.id, 'aside'), aliases: ['A side'] },
    acollected: { id: homeIdFor(NEW.id, 'acollected'), aliases: [] },
  }, 'every derived address equals the one derived from the new identity');
  valid(h.stored());
  for (const [id, homeIdentity] of Object.entries(addresses(h))) assert.deepEqual(h.manager.get(id).homeIdentity, homeIdentity);
});

test('home-address reclaim: addresses no formula derives from the old identity stay as they are', async t => {
  const h = await rig(t, { roster: companionRoster({ side: true }) });
  const before = addresses(h);
  const result = await claim(h, NEW);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(h.stored().workspaces[0].homeIdentity, NEW);
  assert.deepEqual(addresses(h), { ...before, a1: NEW });
  valid(h.stored());
  const publicRoster = await h.member.call('GET', '/api/roster');
  assert.equal(publicRoster.status, 200);
  assert.deepEqual(publicRoster.body.roster.map(row => row.id), [NEW.id, before.a2.id, before.aside.id]);
});

test('home-address reclaim: the same id under a new name renames the main and keeps every address', async t => {
  const h = await rig(t, { roster: derivedRoster() });
  const before = addresses(h);
  const renamed = { ...OLD, name: 'Mouse A Again', aliases: ['again'] };
  const result = await claim(h, renamed);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(addresses(h), { ...before, a1: renamed });
  valid(h.stored());
});

test('home-address reclaim: rows queued for the old address follow the window and arrive next round', async t => {
  const h = await rig(t, { roster: singleMains(['A', 'B']) });
  clearInterval(h.bridge.serviceTimer);
  const queue = h.bridge.delivery.queue;
  for (const [target, message] of [['companion-a', 'follows-the-window'], ['companion-b', 'stays-put']]) {
    assert.equal((await h.home.call('POST', `/api/agent/${target}/chat`, { message })).status, 200);
  }
  await h.bridge._pending(h.bridge.controller);
  await until(() => queue.state.pending.length === 2, 'both private messages are queued, not delivered');
  const before = JSON.parse(fs.readFileSync(queue.file, 'utf8')).pending;
  const [own, other] = ['a1', 'b1'].map(id => before.find(row => row.windowId === id));
  assert.deepEqual([own.target, own.receiptTarget, other.target], ['companion-a', 'companion-a', 'companion-b']);

  const result = await claim(h, NEW);
  assert.equal(result.status, 200, JSON.stringify(result.body));
  const after = JSON.parse(fs.readFileSync(queue.file, 'utf8')).pending;
  assert.deepEqual(after.find(row => row.id === own.id), { ...own, target: NEW.id, receiptTarget: NEW.id },
    'target and receipt target both follow');
  assert.deepEqual(after.find(row => row.id === other.id), other);

  h.bridge.delivery.tick();
  await until(() => h.prompts.some(row => row.text.includes('follows-the-window')), 'the followed row is delivered');
  assert.deepEqual(h.prompts.filter(row => row.text.includes('follows-the-window')).map(row => row.id), ['a1']);
  await h.reply('a1');
  await until(() => h.prompts.some(row => row.text.includes('stays-put')), 'the other window still gets its row');
  await h.reply('b1');
});

test('home-address reclaim: a new identity on another window address is refused even when that window moves on', async t => {
  const h = await rig(t, { roster: derivedRoster() });
  clearInterval(h.bridge.serviceTimer);
  const queue = h.bridge.delivery.queue;
  const B = homeIdFor(OLD.id, 'aside');
  for (const [target, message] of [[OLD.id, 'to-the-main'], [B, 'to-the-side']]) {
    assert.equal((await h.home.call('POST', `/api/agent/${target}/chat`, { message })).status, 200);
  }
  await h.bridge._pending(h.bridge.controller);
  await until(() => queue.state.pending.length === 2, 'both private messages are queued, not delivered');
  const agentsFile = path.join(h.member.dir, 'agents.json');
  const [rosterBefore, queueBefore] = [fs.readFileSync(agentsFile, 'utf8'), fs.readFileSync(queue.file, 'utf8')];
  const windowsBefore = Object.fromEntries(Object.keys(addresses(h)).map(id => [id, h.manager.get(id).homeIdentity]));

  const result = await claim(h, { id: B, aliases: [] });
  assert.equal(result.status, 400, JSON.stringify(result.body));
  assert.ok(result.body.details.some(line => line.includes(`"${B}"`)), `the refusal names ${B}: ${JSON.stringify(result.body)}`);
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), rosterBefore);
  assert.equal(fs.readFileSync(queue.file, 'utf8'), queueBefore);
  assert.deepEqual(Object.fromEntries(Object.keys(windowsBefore).map(id => [id, h.manager.get(id).homeIdentity])),
    windowsBefore);
});

test('home-address reclaim: a mouse-copy claim onto another window address is refused the same way', () => {
  const { agents, workspaces } = derivedRoster();
  const adoption = new MouseCopyAdoption({ rosterStore: { roster: agents, workspaces }, validateConfig: validateAgents });
  const proposed = adoption.propose('A', { id: homeIdFor(OLD.id, 'aside'), aliases: [] }, 'Mouse A');
  assert.throws(() => adoption.validate(proposed, 'bad_target'),
    error => error.code === 'bad_target' && error.statusCode === 409);
});

test('home-address reclaim: a message queued before the claim settles its receipt at the home, and so does the next', async t => {
  const h = await rig(t, { roster: singleMains(['A']) });
  clearInterval(h.bridge.serviceTimer);
  const queue = h.bridge.delivery.queue;
  assert.equal((await h.home.call('POST', `/api/agent/${OLD.id}/chat`, { message: 'before-the-move' })).status, 200);
  await h.bridge._pending(h.bridge.controller);
  await until(() => queue.state.pending.length === 1, 'the private message is queued, not delivered');
  assert.equal((await claim(h, NEW)).status, 200);
  await untilHome(h, ids => ids.includes(NEW.id) && !ids.includes(OLD.id), 'the home holds the new address only');

  h.bridge.serviceTimer = setInterval(() => h.bridge.delivery.tick(), 20);
  await until(() => h.prompts.some(row => row.text.includes('before-the-move')), 'the queued message is delivered');
  await h.reply('a1');
  await until(() => queue.receipts().length === 0, 'the receipt is settled at the home');

  assert.equal((await h.home.call('POST', `/api/agent/${NEW.id}/chat`, { message: 'after-the-move' })).status, 200);
  await until(() => h.prompts.some(row => row.text.includes('after-the-move')), 'a message to the new address arrives');
  assert.deepEqual(h.prompts.filter(row => /before-the-move|after-the-move/.test(row.text)).map(row => row.id), ['a1', 'a1']);
  await h.reply('a1');
  await until(() => queue.receipts().length === 0, 'its receipt is settled too');
});

test('home-address reclaim: a claim that would clash is refused and leaves roster and queue byte for byte', async t => {
  const h = await rig(t, { roster: singleMains(['A', 'B']) });
  clearInterval(h.bridge.serviceTimer);
  const queue = h.bridge.delivery.queue;
  assert.equal((await h.home.call('POST', '/api/agent/companion-a/chat', { message: 'held-on-refusal' })).status, 200);
  await h.bridge._pending(h.bridge.controller);
  await until(() => queue.state.pending.length === 1, 'the private message is queued');
  const agentsFile = path.join(h.member.dir, 'agents.json');
  const [rosterBefore, queueBefore] = [fs.readFileSync(agentsFile, 'utf8'), fs.readFileSync(queue.file, 'utf8')];
  const result = await claim(h, { id: 'companion-b', name: 'Mouse A', aliases: [] });
  assert.equal(result.status, 400, JSON.stringify(result.body));
  assert.equal(fs.readFileSync(agentsFile, 'utf8'), rosterBefore);
  assert.equal(fs.readFileSync(queue.file, 'utf8'), queueBefore);
  assert.equal(h.manager.get('a1').homeIdentity.id, 'companion-a');
});

test('home-address reclaim: a malformed identity is refused at the door, before any address is derived', async t => {
  const h = await rig(t, { roster: derivedRoster() });
  clearInterval(h.bridge.serviceTimer);
  const queue = h.bridge.delivery.queue;
  assert.equal((await h.home.call('POST', `/api/agent/${OLD.id}/chat`, { message: 'held-on-malformed' })).status, 200);
  await h.bridge._pending(h.bridge.controller);
  await until(() => queue.state.pending.length === 1, 'the private message is queued');
  const agentsFile = path.join(h.member.dir, 'agents.json');
  const [rosterBefore, queueBefore] = [fs.readFileSync(agentsFile, 'utf8'), fs.readFileSync(queue.file, 'utf8')];
  const windowsBefore = Object.fromEntries(Object.keys(addresses(h)).map(id => [id, h.manager.get(id).homeIdentity]));
  for (const homeIdentity of [{ id: 123, aliases: [] }, 'moved-a', { id: 'Bad Id', aliases: [] },
    { id: 'ok-id', aliases: 'x' }]) {
    const result = await claim(h, homeIdentity);
    assert.equal(result.status, 400, `${JSON.stringify(homeIdentity)} → ${result.status} ${JSON.stringify(result.body)}`);
    assert.equal(fs.readFileSync(agentsFile, 'utf8'), rosterBefore);
    assert.equal(fs.readFileSync(queue.file, 'utf8'), queueBefore);
  }
  assert.deepEqual(Object.fromEntries(Object.keys(windowsBefore).map(id => [id, h.manager.get(id).homeIdentity])),
    windowsBefore);
});

test('home-address reclaim: the home roster lists the new addresses and none of the old', async t => {
  const h = await rig(t, { roster: derivedRoster() });
  const live = identity => [identity.id, secondMain(identity, 'a2').id, homeIdFor(identity.id, 'aside')];
  const [old, fresh] = [live(OLD), live(NEW)];
  const start = await homeListed(h);
  assert.deepEqual(old.filter(id => !start.includes(id)), [], 'the home starts with the old addresses');
  assert.equal((await claim(h, NEW)).status, 200);
  let seen = start;
  for (let i = 0; i < 300 && !fresh.every(id => seen.includes(id)); i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
    seen = await homeListed(h);
  }
  assert.deepEqual(fresh.filter(id => !seen.includes(id)), [], 'every new address reaches the home');
  assert.deepEqual(old.filter(id => seen.includes(id)), [], 'no old address is left at the home');
});
