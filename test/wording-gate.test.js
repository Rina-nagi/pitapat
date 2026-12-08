'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const COLLOQUIAL = /脑子|换脑/;
const TEST_CODE = /(?:^|\/)(?:test|tests|fixtures)\/|\.test\./;
const AGENT_ONLY = ['src/lib/crew-tool-definitions.js', 'src/lib/crew-search-keywords.json', 'src/ARCHITECTURE.md', 'kit/seat/'];

const exemptBy = (entry, file) => (entry.endsWith('/') ? file.startsWith(entry) : file === entry);
const exempt = file => AGENT_ONLY.some(entry => exemptBy(entry, file));

function isText(root, file) {
  const full = path.join(root, file);
  return fs.statSync(full, { throwIfNoEntry: false })?.isFile() === true && !fs.readFileSync(full).includes(0);
}

function checkedFiles(root) {
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', 'src', 'kit', 'bin', 'desktop'],
    { cwd: root, encoding: 'utf8', maxBuffer: 1 << 26 });
  return [...new Set(listed.split('\0'))]
    .filter(file => file && !TEST_CODE.test(file) && !file.includes('node_modules/') && isText(root, file))
    .sort();
}

function findColloquial(sources) {
  return sources.flatMap(({ file, source }) => source.split('\n').flatMap((line, index) => {
    const hit = line.match(COLLOQUIAL);
    return hit ? [`${file}:${index + 1} 写「模型」，不写「${hit[0]}」`] : [];
  }));
}

const read = file => ({ file, source: fs.readFileSync(path.join(ROOT, file), 'utf8') });

test('every text file the app ships says 模型, not 脑子', () => {
  const issues = findColloquial(checkedFiles(ROOT).filter(file => !exempt(file)).map(read));
  assert.deepEqual(issues, [], issues.join('\n'));
});

test('the wording gate scans code, styles, scripts and in-app guides, and skips binaries and tests', () => {
  const files = checkedFiles(ROOT);
  for (const file of ['desktop/renderer/src/LoginDialog.jsx', 'desktop/renderer/src/guides/usage.md',
    'desktop/renderer/mobile/mobile-files.css', 'desktop/renderer/index.html', 'desktop/build/installer.nsh',
    'desktop/scripts/win-session-task.ps1', 'kit/tools/clg.py', 'bin/mousecrew-tool',
    'src/lib/quota-swap-message.js', 'src/routes/side-windows.js']) assert.ok(files.includes(file), file);
  assert.ok(files.some(file => file.startsWith('desktop/renderer/src/') && file.endsWith('.css')));
  assert.ok(!files.includes('desktop/build/icon.png'));
  assert.ok(!files.some(file => TEST_CODE.test(file) || file.includes('node_modules/')));
});

test('the wording gate reports the file and line of each colloquial word', () => {
  const sources = [
    { file: 'desktop/renderer/src/New.jsx', source: "const a = 1;\nconst label = '当前脑子';" },
    { file: 'src/lib/new.js', source: "say('warn', '换脑那一下没成');" },
  ];
  assert.deepEqual(findColloquial(sources), [
    'desktop/renderer/src/New.jsx:2 写「模型」，不写「脑子」',
    'src/lib/new.js:1 写「模型」，不写「换脑」',
  ]);
});

test('every agent-only exemption still holds the word it is exempted for', () => {
  const files = checkedFiles(ROOT);
  for (const entry of AGENT_ONLY) {
    const covered = files.filter(file => exemptBy(entry, file));
    assert.notDeepEqual(findColloquial(covered.map(read)), [], `${entry} 已经没有「脑子」，从 AGENT_ONLY 删掉`);
  }
});
