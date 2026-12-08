import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { copyNativeButtonLedgers } from './native-button-fixture.mjs';
const repo = fileURLToPath(new URL('../../..', import.meta.url)), output = process.argv[2], suite = process.argv[3];
if (!['all', 'controls-rendering'].includes(suite)) throw Error('Pass mutation suite: all or controls-rendering');
if (!path.isAbsolute(output || '')) throw Error('Pass an absolute mutation evidence directory');
mkdirSync(output, { recursive: true });
const root = mkdtempSync(path.join(tmpdir(), 'mou356-mutations-'));
mkdirSync(path.join(root, 'desktop')); mkdirSync(path.join(root, 'kit')); mkdirSync(path.join(root, 'home'));
cpSync(path.join(repo, 'desktop/renderer'), path.join(root, 'desktop/renderer'), { recursive: true, filter: file => !['dist', 'dist-mobile'].includes(path.basename(file)) });
copyNativeButtonLedgers(root);
cpSync(path.join(repo, 'kit/launch-options.mjs'), path.join(root, 'kit/launch-options.mjs'));
symlinkSync(realpathSync(path.join(repo, 'desktop/node_modules')), path.join(root, 'desktop/node_modules'));
const replace = (text, old, next) => {
  if (!text.includes(old)) throw Error('Mutation anchor missing: ' + old);
  return text.replace(old, next);
};
const cases = [
  { name: 'button-literal-color', file: 'src/button.css', change: text => text+'\nbutton.ui-button{color:#123456}', test: 'theme-contract', expected: /src\/button\.css:\d+.*color:#123456/ },
  { name: 'settings-literal-font', file: 'src/window-settings.css', change: text => text+'\n.window-settings{font-size:10px}', test: 'theme-contract', expected: /src\/window-settings\.css:\d+.*font-size:10px/ },
  { name: 'switch-literal-color', file: 'src/switch.css', change: text => text+'\n.ui-switch-track{background:#123456}', test: 'theme-contract', expected: /src\/switch\.css:\d+.*background:#123456/ },
  { name: 'settings-raw-button', file: 'src/WindowSettings.jsx', change: text => replace(text, '<p className="profile-description">', '<p className="profile-description"><button>变异</button>'), test: 'controls-migration', expected: /WindowSettings\.jsx:\d+.*原生 button/ },
  { name: 'approval-raw-button', file: 'src/ApprovalCard.jsx', change: text => replace(text, '<div className="approval-actions">', '<div className="approval-actions"><button>变异</button>'), test: 'controls-migration', expected: /ApprovalCard\.jsx:\d+.*原生 button/ },
  { name: 'broken-registry', file: 'test/control-scope.mjs', change: text => replace(text, "start: '  return <Dialog'", "start: 'missing-scope'"), test: 'controls-migration', expected: /名单读坏/ },
  { name: 'caller-bypasses-button', file: 'src/AddDeviceDialog.jsx', change: text => replace(replace(text, '<Button variant="primary"', '<button variant="primary"'), "{saving ? '正在添加…' : '完成'}</Button>", "{saving ? '正在添加…' : '完成'}</button>"), test: 'controls-migration', expected: /src\/AddDeviceDialog\.jsx:\d+.*原生 button/ },
  { name: 'remove-mobile-button-size', file: 'src/button.css', change: text => replace(text, '.mobile-shell button.ui-button{min-width:var(--control-touch-size);min-height:var(--control-touch-size)}', ''), test: 'controls-rendering', expected: /touch target below 44/ },
  { name: 'shrink-auxiliary-role', file: 'src/window-settings.css', change: text => text + '\n.window-settings .profile-description{font-size:10px}', test: 'controls-rendering', expected: /auxiliary role shrunk/ },
];
const results = [];
for (const item of cases.filter(item => suite === 'all' || item.test === suite)) {
  const file = path.join(root, 'desktop/renderer', item.file), original = readFileSync(file, 'utf8');
  writeFileSync(file, item.change(original));
  try {
    const args = ['-i', `HOME=${path.join(root, 'home')}`, 'PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', 'TMPDIR=/tmp', 'LANG=en_US.UTF-8', process.execPath, '--test', `desktop/renderer/test/${item.test}.test.mjs`];
    const run = spawnSync('/usr/bin/env', args, { cwd: root, encoding: 'utf8', timeout: 180000, maxBuffer: 4 * 1024 * 1024 });
    const log = (run.stdout || '')+(run.stderr || ''); writeFileSync(path.join(output, item.name+'.log'), log);
    const rejected = !run.error && run.status === 1 && item.expected.test(log);
    results.push({ name: item.name, file: item.file, status: run.status, rejected, expected: item.expected.source, command: '/usr/bin/env '+args.join(' ') });
    console.log(item.name+': '+(rejected ? 'expected assertion rejected mutation' : 'UNEXPECTED RESULT'));
    if (!rejected) throw Error(`Mutation ${item.name} did not hit the expected assertion; see ${path.join(output, item.name+'.log')}`);
  } finally { writeFileSync(file, original); writeFileSync(path.join(output, 'results.json'), JSON.stringify({ root, results }, null, 2)); }
}
console.log(`All ${results.length} real-file mutations rejected; original working tree untouched.`);
