import test from 'node:test';
import assert from 'node:assert/strict';
import { phoneWindowGroups } from '../mobile/phoneWindowGroups.js';

const devices = [{ id: 'home', name: 'Home', state: 'ready' }, { id: 'https://server.example', name: 'Server', state: 'ready', residenceDevice: 'bridge-one' }];
const home = { agents: { local: { displayName: 'Same name' }, via: { displayName: 'Remote', residence: { device: 'bridge-one', mouse: 'remote' } }, elsewhere: { residence: { device: 'bridge-two' } } }, rooms: {}, workspaces: [], avatars: {}, transport: 'ready' };
const direct = { agents: { local: { displayName: 'Same name' }, remote: { displayName: 'Remote' }, bridge: { residence: { device: 'bridge-two' } } }, rooms: {}, workspaces: [], avatars: {}, transport: 'ready', agentsReady: true };

test('direct roster replaces only the matching bridged device; same names and ids on different devices stay separate', () => {
  const groups = phoneWindowGroups(devices, home, { [devices[1].id]: direct });
  assert.deepEqual(Object.keys(groups[0].crew.agents), ['local', 'elsewhere']);
  assert.deepEqual(Object.keys(groups[1].crew.agents), ['local', 'remote']);
  assert.equal(groups[1].fallback, false); assert.equal(groups[1].connected, true);
  assert.deepEqual(Object.keys(home.agents), ['local', 'via', 'elsewhere']);
});

for (const failure of ['offline', 'reconnecting', 'loading']) test(`unavailable direct roster keeps its heading and falls back to home: ${failure}`, () => {
  const targets = devices.map(device => ({ ...device })), state = { ...direct };
  if (failure === 'offline') targets[1].state = 'offline';
  if (failure === 'reconnecting') state.transport = 'reconnecting';
  if (failure === 'loading') state.agentsReady = false;
  const groups = phoneWindowGroups(targets, home, { [devices[1].id]: state });
  assert.equal(groups[1].device.name, 'Server'); assert.equal(groups[1].fallback, true); assert.equal(groups[1].connected, false);
  assert.deepEqual(Object.keys(groups[1].crew.agents), ['via']);
  assert.deepEqual(Object.keys(groups[0].crew.agents), ['local', 'elsewhere']);
});

test('a disconnected device without a home registration keeps only an empty device group', () => {
  const groups = phoneWindowGroups([{ ...devices[0] }, { ...devices[1], residenceDevice: '', state: 'offline' }], home, {});
  assert.deepEqual(groups[1].crew.agents, {}); assert.equal(groups[1].device.name, 'Server');
  assert.equal(groups[0].crew.agents.via, home.agents.via);
});
