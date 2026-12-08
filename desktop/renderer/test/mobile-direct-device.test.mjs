import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { act } from './dom-harness.mjs';
import { appHarness } from './app-harness.mjs';
import { phoneDeviceKey } from '../mobile/phoneDevices.js';
import { outdatedDeviceDetail } from '../mobile/phoneApiVersion.js';

const baseUrl = 'https://desk.tail-fixture.ts.net', row = { id: baseUrl, name: 'Desk', baseUrl, token: 'fixture-home', residenceDevice: 'desk-bridge' };
const rememberDirectDevice = t => { localStorage.setItem(phoneDeviceKey(row.id), JSON.stringify(row)); t.after(() => localStorage.removeItem(phoneDeviceKey(row.id))); };

test('the phone page with a remembered direct device finishes rendering without an update loop', async t => {
  const loops = [], report = console.error;
  const errors = mock.method(console, 'error', (...args) => {
    if (!String(args[0]).includes('Maximum update depth')) return report(...args);
    loops.push(args[0]); throw new Error('phone page keeps re-rendering');
  });
  t.after(() => errors.mock.restore());
  rememberDirectDevice(t);
  const h = await appHarness(t, { mobile: true });
  assert.ok(h.root.querySelector(`[data-phone-device="${baseUrl}"]`));
  assert.deepEqual(loops, []);
});

test('a direct device without v1 tells the phone it needs an update and gets no more /api requests', async t => {
  rememberDirectDevice(t);
  const h = await appHarness(t, { mobile: true, apiVersions: null });
  assert.match(h.root.querySelector(`[data-phone-device="${baseUrl}"]`).textContent, new RegExp(`Desk连不上，${outdatedDeviceDetail}`));
  const sent = () => h.requests.filter(request => request.url.origin === baseUrl && request.route.startsWith('/api/')).length, before = sent();
  await act(async () => mock.timers.tick(60000)); await h.settle();
  assert.equal(sent(), before);
});
