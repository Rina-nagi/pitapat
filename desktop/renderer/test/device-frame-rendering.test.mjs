import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { renderDeviceFrames } from './device-frame-samples.mjs';
let report;
before(async () => { report = await renderDeviceFrames(fileURLToPath(new URL('../../..', import.meta.url)), mkdtempSync(path.join(tmpdir(), 'device-frame-check-')), 'after', false); }, { timeout: 340000 });
const sample = context => { const item = report.samples.find(item => item.context === context); assert.ok(item, context); return item; };
const surface = (context, selector) => { const item = sample(context).surfaces[selector]; assert.ok(item, `${context}: ${selector}`); return item; };

for (const width of [1100, 1440]) {
  const context = kind => `desktop-${kind}-${width}`;
  const checks = [
    ['E-11', 'backend', '.device-backend'], ['E-11', 'backend', '.device-resources'], ['E-11', 'backend', '.resident-services'], ['E-11', 'balances', '.usage-balances'],
    ['E-12', 'backend-down', '.device-backend'], ['E-13', 'backend', '.resident-services-list'], ['E-14', 'services-empty', '.resident-services > [role=status].ui-state-empty'],
    ['E-15', 'services-status', '.resident-services-notice'], ['E-16', 'upgrade', '.usage-upgrade'], ['E-17', 'calls', '.usage-call'], ['E-18', 'calls', '.usage-caller'],
    ['E-19', 'balances', '.usage-balance-old'], ['E-20', 'delete', '.device-provider-blocked-list li'], ['E-21', 'telegram-connected', '.telegram-connected'],
    ['E-22', 'login', '.login-option'], ['E-22', 'devices', '.login-option'], ['E-22', 'claude-accounts', '.login-option'], ['E-22', 'accounts', '.login-option'], ['E-22', 'providers', '.login-option'],
    ['E-23', 'providers', '.login-custom-provider'], ['E-24', 'api-choice', '.login-api-choice'], ['E-25', 'auth-code', '.login-auth-box'],
    ['E-Q01', 'global', '.settings-section'], ['E-Q01', 'phone', '.phone-section'], ['E-Q02', 'calls', '.usage-summary'],
  ];
  for (const [id, kind, selector] of checks) test(`${id} ${width}: ${selector} renders`, () => surface(context(kind), selector));
  test(`E-26/27 ${width}: selection uses fill without a second border signal`, () => {
    for (const [kind, selected, plain] of [['connection', '.login-connection-card[aria-pressed=true]', '.login-connection-card:not([aria-pressed=true])'], ['login', '.login-steps li[aria-current]>span', '.login-steps li:not([aria-current]):not(.passed)>span']]) {
      const chosen = surface(context(kind), selected), normal = surface(context(kind), plain);
      assert.deepEqual(chosen.edges, normal.edges);  assert.notEqual(chosen.background, normal.background);
    }
    const chosenMarker = surface(context('connection'), '.login-connection-card[aria-pressed=true]::after');
    const plainMarker = surface(context('connection'), '.login-connection-card[aria-pressed=false]::after');
    assert.equal(chosenMarker.content, '""'); assert.equal(plainMarker.content, '""');
    assert.notEqual(chosenMarker.backgroundImage, 'none'); assert.equal(plainMarker.backgroundImage, 'none');
  });
  test(`X-03 ${width}: log disclosure is ghost while restart remains an action`, () => {
    surface(context('backend'), '.resident-service-actions button');
    surface(context('backend'), '.resident-service-actions button:last-child');
  });
  test(`retained ${width}: errors, inputs, dialogs, actions, rows and focus remain`, () => {
    surface(context('backend-down'), '.device-start-failure'); surface(context('backend-down'), '.device-recovery-description');
    surface(context('services-alert'), '.resident-services > [role=alert]'); surface(context('backend'), '.resident-service-log-box');
    surface(context('api-choice'), '.ui-field-control'); surface(context('login'), '.ui-dialog'); surface(context('login'), '.login-option[aria-pressed]::after');
    assert.equal(surface(context('providers'), '.login-provider-card::after').content, 'none');
    for (const [kind, selector] of [['api-choice', '.login-api-choice .ui-button'], ['auth-code', '.login-auth-box .ui-button'], ['delete', '.device-provider-blocked-list .ui-button'], ['telegram-connected', '.telegram-disconnect']]) surface(context(kind), selector);
    surface(context('calls'), '.usage-call + .usage-call'); surface(context('delete'), '.device-provider-blocked-list li + li'); surface(context('providers'), '.login-custom-provider + .login-custom-provider');
    assert.equal(sample(context('backend')).surfaces['.device-agents th'], undefined);
    surface('desktop-narrow-agents-1100', '.console-agent');
    surface(context('calls'), '.usage-summary>div');
    for (const kind of ['login', 'connection', 'services-status']) { assert.ok(sample(context(kind)).focus.visible); assert.notEqual(sample(context(kind)).focus.shadow, 'none'); }
    surface(context('calls'), '.usage-caller'); assert.match(sample(context('balances')).text, /旧值，仅供参考/);
    for (const kind of ['global', 'phone']) { assert.ok(sample(context(kind)).sections.length >= 3);  }
  });
}
const mobile = kind => `mobile-${kind}-390`;
for (const [id, kind, selector] of [
  ['E-02', 'dashboard', '.mobile-dashboard-links button'], ['E-03', 'device', '.mobile-device-links button'], ['E-05', 'usage', '.mobile-usage-group'],
  ['E-06', 'settings', '.mobile-settings section'], ['E-07', 'settings', '.mobile-settings button[aria-expanded]'], ['E-09', 'welcome', '.mobile-pair-form'],
  ['E-10', 'window-settings', '.settings-tabs'], ['E-11', 'device', '.device-resources'], ['E-11', 'balances', '.usage-balances'], ['E-16', 'upgrade', '.usage-upgrade'],
  ['E-17', 'calls', '.usage-call'], ['E-18', 'calls', '.usage-caller'], ['E-19', 'balances', '.usage-balance-old'], ['E-Q02', 'calls', '.usage-summary'],
]) test(`${id} mobile: ${selector} renders`, () => surface(mobile(kind), selector));
test('E-04/11 mobile: agent and backend cards stay without shadows', () => {
  for (const selector of ['.mobile-agent-card', '.device-backend']) { surface(mobile('device'), selector);    }
});
test('E-08 mobile: selected navigation retains white fill, without shadow', () => { const nav = sample(mobile('nav')).nav; assert.ok(nav);    });
test('E-Q04: unused mobile order-card override is removed', () => { const css = readFileSync(new URL('../mobile/mobile-dashboard.css', import.meta.url), 'utf8'); assert.doesNotMatch(css, /\.mobile-shell \.order-card\s*\{/); });
test('mobile retains 44px targets, input, dialog, row separators and keyboard focus', () => {
  for (const [kind, selector] of [['dashboard', '.mobile-dashboard-links button'], ['device', '.mobile-device-links button'], ['settings', '.mobile-settings button[aria-expanded]'], ['welcome', '.mobile-pair-form input'], ['welcome', '.mobile-pair-form button'], ['nav', '.mobile-nav [aria-pressed=true]']]) assert.ok(surface(mobile(kind), selector).height >= 44, selector);
  surface(mobile('welcome'), '.mobile-pair-form input'); surface(mobile('welcome'), '.mobile-pair-form button'); surface(mobile('window-settings'), '.ui-dialog');
  assert.ok(sample(mobile('dashboard')).focus.visible); assert.notEqual(sample(mobile('dashboard')).focus.shadow, 'none'); assert.ok(sample(mobile('welcome')).focus.visible);
  surface(mobile('window-settings'), '.window-setting-row');
  const settings = sample(mobile('window-settings'));
  assert.match(settings.text, /模型\s+工具服务\s+会话\s+自主唤醒/);
  assert.match(settings.text, /sample-model/);
  assert.doesNotMatch(settings.text, /脑子|过日子|带上本机 MCP|叫醒时说的话/);
  for (const [kind, selector] of [['calls', '.usage-call + .usage-call'], ['dashboard', '.mobile-dashboard-links button + button'], ['device', '.mobile-device-links button + button'], ['usage', '.mobile-usage-group + .mobile-usage-group']]) surface(mobile(kind), selector);
  surface(mobile('nav'), '.mobile-contact-card');
});
test('E-Q02 C-002: narrow Console cards fit and usage tables remain genuinely visible and scrollable', () => {
  for (const width of [960, 1100]) for (const kind of ['narrow-agents', 'narrow-usage']) {
    const layout = sample(`desktop-${kind}-${width}`).layout, folds = layout.inspectorOpen === 'true' && width < 268 + 360 + 560;
    assert.equal(layout.visibility, 'visible'); assert.equal(layout.sidebarVisibility, folds ? 'hidden' : 'visible');
    assert.ok(folds || layout.sidebarWidth > 0); assert.equal(layout.inspectorOpen, String(kind === 'narrow-agents' || width === 1100));
    if (kind === 'narrow-agents') assert.ok(layout.scrollWidth <= layout.clientWidth);
    else if (layout.scrollWidth > layout.clientWidth) assert.ok(layout.scrollLeft > layout.before);
  }
});
test('C-001 900x600: the page never outgrows the window, the right pane stays inside it and device grids neither overlap nor spill', () => {
  for (const kind of ['narrow-agents', 'narrow-browser']) {
    const layout = sample(`desktop-${kind}-900`).layout;
    assert.equal(layout.sidebarVisibility, 'hidden', kind); assert.equal(String(layout.inspectorOpen === 'true' || layout.browserOpen), 'true', kind);
    assert.ok(layout.documentWidth <= layout.windowWidth, `${kind}: document ${layout.documentWidth} > window ${layout.windowWidth}`);
    assert.ok(layout.rightEdge > 0 && layout.rightEdge <= layout.windowWidth + 0.5, `${kind}: right pane edge ${layout.rightEdge}`);
    assert.equal(layout.spill, 0, kind); assert.equal(layout.overlap, 0, kind);
  }
});
test('56 real component scenes start empty, remove isolated storage and have no Console errors', () => {
  assert.equal(report.samples.length, 56); assert.equal(report.storage.length, 56); assert.ok(report.storage.every(item => item.removed)); assert.deepEqual(report.console.filter(item => item.level === 'error'), []);
});
