import assert from 'node:assert/strict';
import { cpSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, realpathSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
const repo = fileURLToPath(new URL('../../..', import.meta.url)), output = process.argv[2];
if (!path.isAbsolute(output || '')) throw Error('Pass an absolute mutation evidence directory');
mkdirSync(output, { recursive: true });
const root = mkdtempSync(path.join(tmpdir(), 'side-identity-mutations-'));
for (const name of ['desktop', 'kit', 'home', 'claude', 'tmp']) mkdirSync(path.join(root, name));
cpSync(path.join(repo, 'desktop/renderer'), path.join(root, 'desktop/renderer'), { recursive: true, filter: file => !['dist', 'dist-mobile'].includes(path.basename(file)) });
cpSync(path.join(repo, 'kit/launch-options.mjs'), path.join(root, 'kit/launch-options.mjs'));
const links = ['desktop/node_modules', 'node_modules'];
for (const name of links) symlinkSync(realpathSync(path.join(repo, name)), path.join(root, name));
const replace = (text, old, next) => {
  assert.equal(text.split(old).length, 2, 'Mutation anchor must be unique: ' + old);
  return text.replace(old, next);
};
const cases = [
  { name: 'unchanged-control', tests: ['side-window-presentation', 'side-identity-renderer', 'theme-contract'], expected: /fail 0/, pass: true },
  { name: 'fallback-shrinks-name', file: 'src/sideWindowPresentation.js', change: text => replace(text, ': { name, thread: undefined }', ": { name: '错误鼠名', thread: undefined }"), tests: ['side-window-presentation'], expected: /side presentation id \/ legacy/ },
  { name: 'parent-instead-of-mouse', file: 'src/sideWindowPresentation.js', change: text => replace(text, 'name: side.mouseName', 'name: sides.find(item => item.id === side.side?.parent)?.displayName || name'), tests: ['side-window-presentation'], expected: /display is independent of the full-name prefix/ },
  { name: 'split-full-name', file: 'src/sideWindowPresentation.js', change: text => replace(text, 'name: side.mouseName, thread: side.side?.parentThread', "name: side.displayName.split(' · ')[0], thread: side.displayName.split(' · ')[1]"), tests: ['side-window-presentation'], expected: /side presentation name \/ present/ },
  { name: 'remove-name-lookup', file: 'src/sideWindowPresentation.js', change: text => replace(text, 'id === undefined ? item.displayName === name : item.id === id', 'item.id === id'), tests: ['side-window-presentation'], expected: /side presentation name \/ present/ },
  { name: 'sidebar-restores-full-display', file: 'src/main.jsx', change: text => replace(text, 'displayName={sideWindowPresentation(crew.sideWindows, { id, name: displayName }).name}', 'displayName={displayName}'), tests: ['side-identity-renderer'], expected: /sidebar visible mouse/ },
  { name: 'header-restores-full-display', file: 'src/main.jsx', change: text => replace(text, 'const presentation = sideWindowPresentation(crew.sideWindows, { id: selected, name });', 'const presentation = { name, thread: undefined };'), tests: ['side-identity-renderer'], expected: /desktop title visible identity/ },
  { name: 'phone-list-restores-full-display', file: 'mobile/MobileWindows.jsx', change: text => replace(text, '<strong>{presentation.name}</strong>', '<strong>{name}</strong>'), tests: ['side-identity-renderer'], expected: /phone list visible mouse/ },
  { name: 'phone-title-restores-full-display', file: 'mobile/MobileApp.jsx', change: text => replace(text, '<span className="mobile-private-name"><strong>{presentation.name}</strong>', '<span className="mobile-private-name"><strong>{name}</strong>'), tests: ['side-identity-renderer'], expected: /phone title visible identity/ },
  { name: 'home-speaker-restores-full-display', file: 'src/HomeGroupMessage.jsx', change: text => replace(text, '<strong>{presentation.name}</strong>{presentation.thread', '<strong>{name}</strong>{presentation.thread'), tests: ['side-identity-renderer'], expected: /home speaker matched by complete name/ },
  { name: 'avatar-restores-full-name', file: 'src/main.jsx', change: text => replace(text, 'avatarFor(id, undefined, shown)', 'avatarFor(id, undefined, displayName)'), tests: ['side-identity-renderer'], expected: /sidebar avatar is the mouse name initial/ },
  { name: 'remove-thread-font-role', file: 'mobile/mobile.css', change: text => replace(text, '.mobile-window small.mobile-window-thread { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink-muted); font: var(--font-aux)/var(--line-aux) var(--ui); }', '.mobile-window small.mobile-window-thread { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink-muted); }'), tests: ['side-identity-renderer'], expected: /thread font below auxiliary role/ },
  { name: 'thread-literal-color', file: 'mobile/mobile.css', change: text => text + '\n.mobile-window small.mobile-window-thread{color:#123456}\n', tests: ['theme-contract'], expected: /mobile\/mobile.css:\d+.*color:#123456/ },
  { name: 'remove-phone-thread-clipping', file: 'mobile/mobile.css', change: text => replace(text, '.mobile-window small.mobile-window-thread { display: block; overflow: hidden;', '.mobile-window small.mobile-window-thread { display: block;'), tests: ['side-identity-renderer'], expected: /visible text escapes its column/ },
];
const results = [];
try {
  for (const item of cases) {
    const file = item.file && path.join(root, 'desktop/renderer', item.file), original = file && readFileSync(file, 'utf8');
    if (file) writeFileSync(file, item.change(original));
    try {
      const args = ['-i', `HOME=${path.join(root, 'home')}`, `CLAUDE_CONFIG_DIR=${path.join(root, 'claude')}`, 'PATH=/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin', `TMPDIR=${path.join(root, 'tmp')}`, 'LANG=en_US.UTF-8', process.execPath, '--test', ...item.tests.map(name => `desktop/renderer/test/${name}.test.mjs`)];
      const run = spawnSync('/usr/bin/env', args, { cwd: root, encoding: 'utf8', timeout: 190000, maxBuffer: 4 * 1024 * 1024 });
      const log = (run.stdout || '') + (run.stderr || ''); writeFileSync(path.join(output, item.name + '.log'), log);
      const matched = !run.error && run.status === (item.pass ? 0 : 1) && item.expected.test(item.pass ? log : log.slice(log.indexOf('✖ failing tests:')));
      results.push({ name: item.name, file: item.file, status: run.status, matched, expected: item.expected.source, command: '/usr/bin/env ' + args.join(' ') });
      console.log(item.name + ': ' + (matched ? item.pass ? 'unchanged control passed' : 'expected assertion rejected mutation' : 'UNEXPECTED RESULT'));
      if (!matched) throw Error(`Mutation ${item.name} did not hit its expected assertion; see ${path.join(output, item.name + '.log')}`);
    } finally {
      if (file) { writeFileSync(file, original); assert.equal(readFileSync(file, 'utf8'), original, 'mutation fully restored'); }
      writeFileSync(path.join(output, 'results.json'), JSON.stringify({ root, results }, null, 2));
    }
  }
} finally { for (const name of links) unlinkSync(path.join(root, name)); }
console.log(`All ${cases.filter(item => !item.pass).length} real-file mutations rejected and unchanged control passed; original working tree untouched.`);
