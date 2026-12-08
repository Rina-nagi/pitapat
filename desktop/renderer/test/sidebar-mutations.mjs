import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { copyNativeButtonLedgers } from './native-button-fixture.mjs';
const repo = fileURLToPath(new URL('../../..', import.meta.url)), output = process.argv[2];
if (!path.isAbsolute(output || '')) throw Error('Pass an absolute mutation evidence directory');
mkdirSync(output, { recursive: true });
const root = mkdtempSync(path.join(tmpdir(), 'mou364-mutations-'));
for (const name of ['desktop', 'kit', 'home']) mkdirSync(path.join(root, name));
cpSync(path.join(repo, 'desktop/renderer'), path.join(root, 'desktop/renderer'), { recursive: true, filter: file => !['dist', 'dist-mobile'].includes(path.basename(file)) });
copyNativeButtonLedgers(root);
cpSync(path.join(repo, 'kit/launch-options.mjs'), path.join(root, 'kit/launch-options.mjs'));
symlinkSync(realpathSync(path.join(repo, 'desktop/node_modules')), path.join(root, 'desktop/node_modules'));
const replace = (text, old, next) => {
  if (text.split(old).length !== 2) throw Error('Mutation anchor must be unique: ' + old);
  return text.replace(old, next);
};
const cases = [
  { name: 'remove-name-nowrap', file: 'src/style.css', change: text => replace(text, 'flex:1;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}', 'flex:1;overflow:hidden;text-overflow:ellipsis}'), test: 'sidebar-rendering', expected: /identity-full-name-one-line/ },
  { name: 'side-window-literal-color', file: 'src/side-windows.css', change: text => text+'\n.window-side-thread{color:#123456}', test: 'theme-contract', expected: /src\/side-windows\.css:\d+.*color:#123456/ },
  { name: 'empty-workspace-literal-font', file: 'src/sidebar-create.css', change: text => text+'\n.empty-workspace{font-size:10px}', test: 'theme-contract', expected: /src\/sidebar-create\.css:\d+.*font-size:10px/ },
  { name: 'window-row-literal-background', file: 'src/profile.css', change: text => text+'\n.window-row{background:#123456}', test: 'theme-contract', expected: /src\/profile\.css:\d+.*background:#123456/ },
  { name: 'remove-name-exception', file: 'test/theme-contract.mjs', change: text => replace(text, "    { selector: '.identity h1', property: 'font', value: '300 30px/1 var(--name-font)', reason: '名字装饰字未经另行定样，保留。' },\n", ''), test: 'theme-contract', expected: /src\/style\.css:\d+.*\.identity h1 font:300 30px/ },
  { name: 'sidebar-tab-raw-button', file: 'src/DesktopSidebar.jsx', change: text => replace(text, '<SegmentedControl className="tabs" aria-label="侧栏分类">', '<SegmentedControl className="tabs" aria-label="侧栏分类"><button>变异</button>'), test: 'controls-migration', expected: /src\/DesktopSidebar\.jsx:\d+.*原生 button/ },
  { name: 'remove-small-role', file: 'src/login-expiry.css', change: text => replace(text, '.login-expiry-banner small{color:var(--warning-ink);font:var(--font-aux)/var(--line-aux) var(--ui)}', '.login-expiry-banner small{color:var(--warning-ink)}'), test: 'sidebar-rendering', expected: /auxiliary-computed-size/ },
  { name: 'remove-meeting-dot-space', file: 'src/style.css', change: text => replace(text, '.tabs.ui-segmented>button.ui-button:has(.meeting-tab-dot){padding-right:var(--space-3)}', ''), test: 'sidebar-rendering', expected: /tabs-and-meeting-dot-fit/ },
  { name: 'remove-name-clipping', file: 'src/profile.css', change: text => replace(text, 'max-width:100%;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--ink)', 'max-width:100%;white-space:nowrap;text-overflow:ellipsis;color:var(--ink)'), test: 'sidebar-rendering', expected: /row-text-does-not-overlap/ },
  { name: 'fade-empty-workspace', file: 'src/sidebar-create.css', change: text => text+'\n.empty-workspace{opacity:.35}', test: 'sidebar-rendering', expected: /rendered-sidebar-contrast/ },
  { name: 'fade-sidebar-parent', file: 'src/style.css', change: text => text+'\n.sidebar{opacity:.35}', test: 'sidebar-rendering', expected: /rendered-sidebar-contrast/ },
  { name: 'translucent-empty-background', file: 'src/sidebar-create.css', change: text => text+'\n.empty-workspace{background:rgba(0,0,0,.5)}', test: 'sidebar-rendering', expected: /rendered-sidebar-contrast/ },
  ...[
    ['normal-workspace', '.workspace{margin-bottom:12px}'],
    ['normal-heading', '.workspace-heading{height:28px;margin-bottom:5px}'],
    ['normal-session', '.session{height:38px}'],
    ['short-identity', '@media(max-height:800px){.identity{padding-bottom:12px}}'],
    ['short-tabs', '@media(max-height:800px){.tabs{margin-bottom:12px}}'],
    ['short-workspace', '@media(max-height:800px){.workspace{margin-bottom:8px}}'],
    ['short-heading', '@media(max-height:800px){.workspace-heading{height:26px;margin-bottom:3px}}'],
    ['short-session', '@media(max-height:800px){.session{height:36px}}'],
  ].map(([name, rule]) => ({ name: 'restore-'+name, file: 'src/conversation.css', change: text => text+'\n'+rule, test: 'sidebar-spacing', expected: /sidebar-spacing-single-owner/ })),
  { name: 'wrong-normal-spacing', file: 'src/style.css', change: text => replace(text, '.workspace{margin-bottom:var(--space-4)}', '.workspace{margin-bottom:var(--space-1)}'), test: 'sidebar-rendering', expected: /sidebar-theme-spacing/ },
  { name: 'wrong-short-spacing', file: 'src/style.css', change: text => replace(text, '.identity{padding-bottom:var(--space-4)}', '.identity{padding-bottom:var(--space-1)}'), test: 'sidebar-rendering', expected: /sidebar-theme-spacing/ },
  { name: 'native-row-negative-control', file: 'src/WindowRow.jsx', change: text => text+'\nconst selectableRow = <button>列表行</button>;\n', test: 'controls-migration', expected: /src\/WindowRow\.jsx:\d+.*原生 button/ },
];
const results = [];
for (const item of cases) {
  const file = path.join(root, 'desktop/renderer', item.file), original = readFileSync(file, 'utf8');
  writeFileSync(file, item.change(original));
  try {
    const args = ['-i', `HOME=${path.join(root, 'home')}`, 'PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', 'TMPDIR=/tmp', 'LANG=en_US.UTF-8', process.execPath, '--test', `desktop/renderer/test/${item.test}.test.mjs`];
    const run = spawnSync('/usr/bin/env', args, { cwd: root, encoding: 'utf8', timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
    const log = (run.stdout || '')+(run.stderr || ''); writeFileSync(path.join(output, item.name+'.log'), log);
    const matched = !run.error && run.status === 1 && item.expected.test(log);
    results.push({ name: item.name, file: item.file, status: run.status, matched, expected: item.expected.source, command: '/usr/bin/env '+args.join(' ') });
    console.log(item.name+': '+(matched ? 'expected assertion rejected mutation' : 'UNEXPECTED RESULT'));
    if (!matched) throw Error(`Mutation ${item.name} did not hit its expected assertion; see ${path.join(output, item.name+'.log')}`);
  } finally { writeFileSync(file, original); writeFileSync(path.join(output, 'results.json'), JSON.stringify({ root, results }, null, 2)); }
}
console.log(`All ${cases.length} real-file mutations rejected; original working tree untouched.`);
