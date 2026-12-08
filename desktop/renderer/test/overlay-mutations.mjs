import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const repo = fileURLToPath(new URL('../../..', import.meta.url)), output = process.argv[2], fromCase = process.argv[3];
if (!path.isAbsolute(output || '')) throw Error('Pass an absolute mutation evidence directory');
const replace = (text, old, next) => {
  if (text.split(old).length !== 2) throw Error('Mutation needs one exact anchor: ' + old);
  return text.replace(old, next);
};
const cases = [
  { name: 'pending-escape-closes', file: 'src/Dialog.jsx', change: text => replace(text, 'onCancel={event => { event.preventDefault(); onCloseRequest(); }}', 'onCancel={() => { onCloseRequest(); }}'), test: 'overlay-render', expected: /rename: pending Escape stays/ },
  { name: 'unmount-loses-return-focus', file: 'src/useOverlayDismiss.js', change: text => replace(text, '(target?.isConnected ? target : fallback)?.focus({ preventScroll: true });', 'void target;'), test: 'overlay-render', expected: /rename: Escape returns focus/ },
  { name: 'reply-backdrop-does-not-close', file: 'src/board/AskReplyDialog.jsx', change: text => replace(text, 'onCloseRequest={close} closeOnBackdrop actions=', 'onCloseRequest={close} actions='), test: 'overlay-render', expected: /ask-reply: idle backdrop closes/ },
  { name: 'rename-backdrop-closes', file: 'src/RenameDialog.jsx', change: text => replace(text, '<Dialog className="rename-dialog"', '<Dialog closeOnBackdrop className="rename-dialog"'), test: 'overlay-render', expected: /rename: idle backdrop stays/ },
  { name: 'menu-scroll-does-not-close', file: 'src/ContextMenu.jsx', change: text => replace(text, "    document.addEventListener('scroll', dismissOutside, true);", ''), test: 'overlay-render', expected: /window-menu: outside scroll closes/ },
  { name: 'dialog-literal-color', file: 'src/dialog.css', change: text => text + '\n.ui-dialog{color:#123456}', test: 'overlay-contract', expected: /src\/dialog\.css:\d+.*color:#123456/ },
  { name: 'reply-literal-font', file: 'src/board.css', change: text => text + '\n.ask-reply-field{font-size:11px}', test: 'overlay-contract', expected: /src\/board\.css:\d+.*font-size:11px/ },
  { name: 'menu-inline-literal-color', file: 'src/ContextMenu.jsx', change: text => replace(text, '<div ref={menu}', '<div style={{color:"#123456"}} ref={menu}'), test: 'overlay-contract', expected: /ContextMenu\.jsx: inline colors cannot bypass theme CSS/ },
  { name: 'menu-literal-layer', file: 'src/context-menu.css', change: text => text + '\n.ui-context-menu{z-index:9999}', test: 'overlay-contract', expected: /src\/context-menu\.css \.ui-context-menu uses a theme layer/ },
  { name: 'remove-small-type-role', file: 'src/board/project-management.css', change: text => replace(text, '.project-dialog small, .project-dialog .muted {', '.project-dialog .muted {'), test: 'overlay-render', expected: /auxiliary font role/ },
];
const start = cases.findIndex(item => item.name === fromCase);
if (start < 0) throw Error('Pass a starting case name; use pending-escape-closes for all cases');
mkdirSync(output, { recursive: true });
const root = mkdtempSync(path.join(tmpdir(), 'mou360-mutations-'));
mkdirSync(path.join(root, 'desktop')); mkdirSync(path.join(root, 'kit')); mkdirSync(path.join(root, 'home'));
cpSync(path.join(repo, 'desktop/renderer'), path.join(root, 'desktop/renderer'), { recursive: true, filter: file => !['dist', 'dist-mobile'].includes(path.basename(file)) });
cpSync(path.join(repo, 'kit/launch-options.mjs'), path.join(root, 'kit/launch-options.mjs'));
symlinkSync(realpathSync(path.join(repo, 'desktop/node_modules')), path.join(root, 'desktop/node_modules'));
const results = [];
for (const item of cases.slice(start)) {
  const file = path.join(root, 'desktop/renderer', item.file), original = readFileSync(file, 'utf8');
  writeFileSync(file, item.change(original));
  try {
    const args = ['-i', `HOME=${path.join(root, 'home')}`, 'PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', 'TMPDIR=/tmp', 'LANG=en_US.UTF-8', process.execPath, '--test', `desktop/renderer/test/${item.test}.test.mjs`];
    const run = spawnSync('/usr/bin/env', args, { cwd: root, encoding: 'utf8', timeout: 210000, maxBuffer: 4 * 1024 * 1024 });
    const log = (run.stdout || '') + (run.stderr || ''); writeFileSync(path.join(output, item.name + '.log'), log);
    const rejected = !run.error && run.status === 1 && item.expected.test(log);
    results.push({ name: item.name, file: item.file, status: run.status, rejected, expected: item.expected.source, command: '/usr/bin/env ' + args.join(' ') });
    console.log(item.name + ': ' + (rejected ? 'expected assertion rejected mutation' : 'UNEXPECTED RESULT'));
    if (!rejected) throw Error(`Mutation ${item.name} did not hit the expected assertion; see ${path.join(output, item.name + '.log')}`);
  } finally { writeFileSync(file, original); writeFileSync(path.join(output, 'results.json'), JSON.stringify({ root, results }, null, 2)); }
}
console.log(`All ${results.length} real-file mutations rejected; original working tree untouched.`);
