import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { copyNativeButtonLedgers } from './native-button-fixture.mjs';

const repo = fileURLToPath(new URL('../../..', import.meta.url)), output = process.argv[2], selection = process.argv[3], timeoutRunner = process.argv[4];
if (!path.isAbsolute(output || '') || !selection || !path.isAbsolute(timeoutRunner || '')) throw Error('Pass absolute evidence directory, all|comma-separated case names, and absolute timeout runner');
const replace = (text, old, next) => {
  if (text.split(old).length !== 2) throw Error('Mutation anchor missing or ambiguous: ' + old);
  return text.replace(old, next);
};
const cases = [
  { name: 'baseline', file: 'src/RestartBackendDialog.jsx', change: text => text, test: 'remaining-dialog', pass: true },
  { name: 'native-shell', file: 'src/RestartBackendDialog.jsx', change: text => replace(replace(text, '  return <Dialog', "  React.useEffect(() => { document.querySelector('dialog')?.showModal(); }, []);\n  return <dialog"), '</Dialog>', '</dialog>'), test: 'overlay-contract', expected: /input was expected to not match/ },
  { name: 'phone-wording', file: 'src/PhoneConfirmDialog.jsx', change: text => replace(text, '>先不做</Button>', '>取消</Button>'), test: 'remaining-dialog', expected: /visible text with removed workgroup placeholder desktop\/phone-enable\/initial/ },
  { name: 'avatar-missing-focus', file: 'src/AvatarEditor.jsx', change: text => replace(text, ' initialFocusRef={closeButton}', ''), test: 'overlay-contract', expected: /avatar explicitly retains close-button focus/ },
  { name: 'avatar-wrong-visible-focus', file: 'src/AvatarEditor.jsx', change: text => replace(replace(replace(text, 'const closeButton = useRef(null),', 'const chooseButton = useRef(null), closeButton = useRef(null),'), 'initialFocusRef={closeButton}', 'initialFocusRef={chooseButton}'), '<Button disabled={saving || loading}', '<Button ref={chooseButton} disabled={saving || loading}'), test: 'remaining-dialog', expected: /retains initial focus desktop\/avatar/ },
  { name: 'settings-escape-guard', file: 'src/WindowSettings.jsx', change: text => replace(text, 'onCloseRequest={() => { if (!pending.current) onClose(); }}', 'onCloseRequest={onClose}'), test: 'remaining-dialog', expected: /settings busy Escape blocked/ },
  { name: 'raw-footer', file: 'src/AvatarEditor.jsx', change: text => replace(text, 'actions={<>', 'actions={<><button>变异</button>'), test: 'controls-migration', expected: /AvatarEditor\.jsx:\d+.*原生 button/ },
  { name: 'copy-negative-control', file: 'src/DeviceConnectionStatus.jsx', change: text => replace(text, 'className="device-copy-command"', 'className="device-copy-command" data-mutation-negative="native-copy"'), test: 'controls-migration', pass: true },
  { name: 'raw-retry', file: 'src/DeviceConnectionStatus.jsx', change: text => replace(replace(text, '<Button disabled={busy}', '<button disabled={busy}'), 'retryLabel}</Button>', 'retryLabel}</button>'), test: 'controls-migration', expected: /名单读坏：src\/DeviceConnectionStatus\.jsx 没找到登记控件/ },
  { name: 'literal-dialog-ink', file: 'src/profile.css', change: text => text + '\n.avatar-zoom{color:#123456}\n', test: 'theme-contract', expected: /src\/profile\.css:\d+.*color:#123456/ },
  { name: 'avatar-drag-region', file: 'src/chat-header.css', change: text => replace(text, '.windowbar .ui-dialog{-webkit-app-region:no-drag}', ''), test: 'remaining-dialog', expected: /avatar hit surface DIALOG/ },
  { name: 'visible-body-overflow', file: 'src/dialog.css', change: text => replace(text, 'overflow:auto;overscroll-behavior:contain', 'overflow:visible;overscroll-behavior:contain'), test: 'remaining-dialog', expected: /shared body retains scrolling/ },
  { name: 'overlapping-visible-actions', file: 'src/dialog.css', change: text => text + '\n.ui-dialog-actions{display:grid}.ui-dialog-actions>.ui-button{grid-area:1/1}\n', test: 'remaining-dialog', expected: /desktop\/add-device: action buttons do not overlap/ },
  { name: 'restore-device-title-sweep', file: 'src/device-page.css', change: text => replace(text, '.device-section h2:where(:not(.ui-dialog h2)){', '.device-section h2{'), test: 'remaining-dialog', expected: /service-parent: title survives real parent styles/ },
];
const names = selection.split(',');
if (selection !== 'all' && names.some(name => !cases.some(item => item.name === name))) throw Error('Unknown mutation case');
mkdirSync(output, { recursive: true });
const root = mkdtempSync(path.join(tmpdir(), 'mou367-mutations-'));
for (const dir of ['desktop', 'kit', 'home', 'claude', 'bin', 'tmp']) mkdirSync(path.join(root, dir));
writeFileSync(path.join(root, 'bin/claude'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
cpSync(path.join(repo, 'desktop/renderer'), path.join(root, 'desktop/renderer'), { recursive: true, filter: file => !['dist', 'dist-mobile'].includes(path.basename(file)) });
copyNativeButtonLedgers(root);
cpSync(path.join(repo, 'kit/launch-options.mjs'), path.join(root, 'kit/launch-options.mjs'));
symlinkSync(realpathSync(path.join(repo, 'desktop/node_modules')), path.join(root, 'desktop/node_modules'));
const results = [];
for (const item of cases.filter(item => selection === 'all' || names.includes(item.name))) {
  const file = path.join(root, 'desktop/renderer', item.file), original = readFileSync(file, 'utf8');
  writeFileSync(file, item.change(original));
  try {
    const args = ['-i', `HOME=${path.join(root, 'home')}`, `CLAUDE_CONFIG_DIR=${path.join(root, 'claude')}`, `PATH=${path.join(root, 'bin')}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`, `TMPDIR=${path.join(root, 'tmp')}`, 'LANG=en_US.UTF-8', timeoutRunner, '240', process.execPath, '--test', `desktop/renderer/test/${item.test}.test.mjs`];
    const run = spawnSync('/usr/bin/env', args, { cwd: root, encoding: 'utf8', timeout: 270000, maxBuffer: 4 * 1024 * 1024 });
    const log = (run.stdout || '') + (run.stderr || ''); writeFileSync(path.join(output, item.name + '.log'), log);
    const verified = !run.error && (item.pass ? run.status === 0 : run.status === 1 && item.expected.test(log));
    results.push({ name: item.name, file: item.file, status: run.status, verified, expected: item.pass ? 'pass' : item.expected.source, command: '/usr/bin/env ' + args.join(' ') });
    console.log(item.name + ': ' + (verified ? item.pass ? 'baseline/negative control passed' : 'expected assertion rejected mutation' : 'UNEXPECTED RESULT'));
    if (!verified) throw Error(`Mutation ${item.name} missed its expected assertion; see ${path.join(output, item.name + '.log')}`);
  } finally {
    writeFileSync(file, original);
    writeFileSync(path.join(output, 'results.json'), JSON.stringify({ root, results }, null, 2));
  }
}
console.log(`Verified ${results.length} baseline/mutation/negative-control cases; original working tree untouched.`);
