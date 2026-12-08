const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const HomeGroupSettings = require('../src/lib/HomeGroupSettings');
const HomeGroupView = require('../src/lib/HomeGroupView');
const { createHomeGroupRouter } = require('../src/routes/home-group');
const express = require('express');

let mounted, text, flush, createDeviceClient;
test.before(async () => {
  ({ mounted, text, flush } = await import('../desktop/renderer/test/board-test-harness.mjs'));
  ({ createDeviceClient } = await import('../desktop/renderer/src/deviceClient.js'));
});
const defaults = () => ({ groups: { app: { senders: ['human'], fallbackMinutes: 10 }, home: { senders: [], fallbackMinutes: 10 } } });
const button = (h, label) => h.all('button').find(node => text(node) === label || node.props['aria-label'] === label);
const boxes = h => h.all('input').filter(node => node.props.type === 'checkbox');
const toggle = h => h.node(node => node.props.role === 'switch');
const minutes = h => h.all('input').find(node => node.props.inputMode === 'numeric');
const submit = h => h.all('form')[0].props.onSubmit({ preventDefault() {} });
const check = (h, id, checked) => boxes(h).find(node => node.props.value === id).props.onChange({ target: { checked } });
const changeMinutes = (h, value) => minutes(h).props.onChange({ target: { value } });
function fixture(api, extra = {}) {
  return mounted('GroupInterjectionDialog.jsx', { api, group: 'app', name: 'App 群', profile: { name: 'Example User' }, agents: { pilot: { displayName: 'Pilot Window' }, system: { displayName: 'System Window' } }, ...extra });
}
async function open(h) { const entry = h.all('button').find(node => node.props.className?.split(' ').includes('group-interjection-entry')); assert.match(entry.props['aria-label'], /插话设置$/); entry.props.onClick(); h.render(); await flush(); h.render(); }

test('home candidates use actual HomeGroupView sender/displayName rather than configured members', async () => {
  const group = new HomeGroupView({ config: { room: 'sample-room', name: 'Home Crew', members: ['Configured Mention Name'] }, connected: () => true, getRoster: () => [] });
  group.append({ room: 'sample-room', sender: 'wire-sender-id', displayName: 'Visible Name', content: 'sample' }, 'history', 0);
  const snapshot = group.snapshot();
  assert.notEqual(snapshot.members[0], snapshot.messages[0].sender);
  const h = fixture(async () => defaults(), { group: 'home', ...snapshot });
  await open(h);
  assert.deepEqual(boxes(h).map(node => node.props.value), ['wire-sender-id']);
  assert.ok(h.all('label').some(node => text(node) === 'Visible Name')); h.close();
});

test('real device client/router persists both groups independently and a reopened dialog reads the saved state', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'group-interjection-'));
  const settings = new HomeGroupSettings(dir), app = express(), requests = [];
  app.use(express.json());
  app.use((req, _res, next) => { requests.push({ method: req.method, body: req.body }); next(); });
  app.use(createHomeGroupRouter({ settings, group: null, device: () => null, requireToken: (req, res, next) => req.headers.authorization === 'Bearer fixture-only' ? next() : res.sendStatus(401) }));
  const server = app.listen(0, '127.0.0.1'); await new Promise(resolve => server.once('listening', resolve));
  const device = { id: 'fixture', state: 'ready' };
  const client = createDeviceClient({ devices: () => [device], subscribe: () => () => {}, localBridge: () => null, connection: async () => ({ baseUrl: `http://127.0.0.1:${server.address().port}`, token: 'fixture-only' }) }, device.id);
  const h = fixture(client.api);
  const waitLoaded = async () => { for (let i = 0; i < 200 && !toggle(h); i++) await new Promise(resolve => setTimeout(resolve, 10)); assert.ok(toggle(h), text(h.render())); };
  try {
    await open(h); await waitLoaded(h); check(h, 'pilot', true); changeMinutes(h, '18'); await submit(h); h.render();
    assert.deepEqual(new HomeGroupSettings(dir).snapshot(), { app: { senders: ['human', 'pilot'], fallbackMinutes: 18 }, home: { senders: [], fallbackMinutes: 10 } });
    await open(h); await waitLoaded(h); assert.equal(minutes(h).props.value, '18'); assert.equal(boxes(h).find(node => node.props.value === 'pilot').props.checked, true);
    button(h, '取消').props.onClick(); h.render();
    h.render({ group: 'home', name: 'Home Crew', messages: [{ sender: 'builder-id', displayName: 'Builder' }] });
    await open(h); await waitLoaded(h); check(h, 'builder-id', true); toggle(h).props.onClick(); await submit(h); h.render();
    assert.deepEqual(new HomeGroupSettings(dir).snapshot(), { app: { senders: ['human', 'pilot'], fallbackMinutes: 18 }, home: { senders: ['builder-id'], fallbackMinutes: null } });
    assert.deepEqual(requests.filter(row => row.method === 'PUT').map(row => row.body), [{ group: 'app', senders: ['human', 'pilot'], fallbackMinutes: 18 }, { group: 'home', senders: ['builder-id'], fallbackMinutes: null }]);
  } finally { h.close(); client.dispose(); await new Promise(resolve => server.close(resolve)); rmSync(dir, { recursive: true, force: true }); }
});
