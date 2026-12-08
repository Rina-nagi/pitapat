// 额度菜单样张：#two 两个号、#one 一个号、#metered 按量计费、#none 没额度数据、#long 号名很长；前面加 phone- 是手机窗口设置里那块。编出来的数据，真组件、真 CSS：
//   node quota-groups-samples.mjs ABS_REPO ABS_OUTPUT
// 出 <输出目录>/quota-groups.html，供浏览器截图检查。
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
const require = createRequire(import.meta.url), { buildSync } = require('esbuild');

const [repo, output] = process.argv.slice(2);
if (!path.isAbsolute(repo || '') || !path.isAbsolute(output || '')) {
  throw Error('Usage: quota-groups-samples.mjs ABS_REPO ABS_OUTPUT');
}
const renderer = path.join(repo, 'desktop/renderer');
mkdirSync(output, { recursive: true });

const font = file => `data:font/${file.endsWith('.otf') ? 'otf' : 'ttf'};base64,${readFileSync(path.join(renderer, 'public/assets', file)).toString('base64')}`;
const theme = ['Cormorant-Light.ttf', 'Allura-Regular.ttf'].reduce(
  (css, file) => css.replace(`url('/assets/${file}')`, `url('${font(file)}')`),
  readFileSync(path.join(renderer, 'src/theme.css'), 'utf8'),
);
const css = [theme, ...['typography.css', 'conversation.css', 'icon-button.css', 'button.css', 'window-settings.css']
  .map(name => readFileSync(path.join(renderer, 'src', name), 'utf8'))].join('\n');

const entry = `
import React from 'react';
import { createRoot } from 'react-dom/client';
import Usage from './Usage.jsx';
import UsageSummary from './UsageSummary.jsx';
import UsageReadout from './UsageReadout.jsx';
import { quotaGroups } from './quotaGroups.js';

const resetsAt = '2030-01-09T08:00:00Z';
const observedAt = '2030-01-02T03:00:00Z';
const clock = { now: Date.parse('2030-01-02T03:04:00Z'), startedAt: null, receivedAt: Date.now() };
const clear = { provider: 'claude', billing: 'subscription', observedAt, now: '2030-01-02T03:04:00Z', clock };
const own = { ...clear, windows: [{ minutes: 300, usedPercent: 35, resetsAt: '2030-01-02T08:20:00Z' }, { minutes: 10_080, usedPercent: 100, resetsAt },
  { minutes: 10_080, usedPercent: 40, resetsAt, model: 'fable', observedAt: '2030-01-01T03:00:00Z' }] };
const providers = [{ id: 'claude', loggedIn: true, accounts: [
  { id: 'max-5x', name: location.hash === '#long' ? 'a-very-long-account-name-that-keeps-going@an-even-longer-domain.example.test' : 'max5x@example.test', loggedIn: true }, { id: 'ultra', name: 'Ultra', loggedIn: true }] }];
const scenes = {
  two: { quota: own, quotas: { 'claude/': own, 'claude/max-5x': { ...clear, account: 'max-5x', observedAt: '2030-01-02T00:02:00Z',
    windows: [{ minutes: 10_080, usedPercent: 3, resetsAt }] } } },
  one: { quota: { ...clear, provider: 'codex', windows: [{ minutes: 300, usedPercent: 17.5, resetsAt: '2030-01-02T08:20:00Z' }, { minutes: 10_080, usedPercent: 41.2, resetsAt }] }, quotas: {} },
  metered: { quota: { provider: 'pi', billing: 'metered' }, quotas: {} },
  get long() { return this.two; },
  none: { quota: undefined, quotas: {} },
};
const [phone, name] = location.hash.slice(1).startsWith('phone-') ? [true, location.hash.slice(7)] : [false, location.hash.slice(1) || 'two'];
const { quota, quotas } = scenes[name];
const speed = { tokensPerSecond: 24.6, steps: 12 };
const context = { tokens: 63_200, window: 200_000, sessionBytes: 1_284_096 };

if (phone) document.querySelector('.stage').hidden = true;
if (phone) createRoot(document.getElementById('phone')).render(<div className="settings-usage" role="region" aria-label="当前窗口用量"><UsageSummary context={context} />
  <UsageReadout quota={quota} speed={speed} compactions={2} /></div>);
else {
  createRoot(document.getElementById('popup')).render(<UsageReadout quota={quota}
    groups={quotaGroups({ own: quota, quotas, providers })} compactions={2} speed={speed} />);
  createRoot(document.getElementById('root')).render(<Usage context={context} quota={quota} quotas={quotas} providers={providers} compactions={2} speed={speed} />);
}
`;

const code = buildSync({
  stdin: { contents: entry, resolveDir: path.join(renderer, 'src'), loader: 'jsx' },
  bundle: true, platform: 'browser', format: 'iife', write: false,
  loader: { '.css': 'empty', '.md': 'text' },
}).outputFiles[0].text;

const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>左下角额度按号分组</title>
<style>${css}
body { margin: 0; background: var(--canvas); }
.stage { position: fixed; left: 0; right: 0; bottom: 40px; }
.phone-sample { width: 360px; padding: 16px; box-sizing: border-box; }
.phone-sample:empty { display: none; }
.usage-strip-sample { position: relative; display: flex; align-items: center; gap: 9px; margin: 0 18px; }
</style></head>
<body><div id="phone" class="phone-sample"></div><div class="stage"><div class="usage-strip-sample"><div class="usage-details" id="popup"></div><div id="root"></div></div></div>
<script>${code}</script>
</body></html>
`;

writeFileSync(path.join(output, 'quota-groups.html'), html);
console.log(path.join(output, 'quota-groups.html'));
