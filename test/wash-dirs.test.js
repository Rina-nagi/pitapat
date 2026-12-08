const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const washDirectories = require('../kit/core/wash-dirs/washDirectories');
const insideWashDirs = require('../kit/core/wash-dirs/insideWashDirs');
const mkdirPArg = require('../kit/core/wash-dirs/mkdirPArg');

// A path spliced into a bash command has to look the way bash will read it: on Windows
// the native `D:\…` spelling loses its backslashes to bash escapes, so the command really
// names a different place. The assertions stay as they were; only the spelling changes.
const inCommand = value => value.replace(/\\/g, '/');

function washFixture(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mousecrew-wash-dirs-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const workDir = path.join(root, 'work');
  const dirs = washDirectories(workDir, 'mouse');
  for (const directory of [dirs.handoff, dirs.compact]) fs.mkdirSync(directory, { recursive: true });
  return { root, workDir, dirs };
}

test('washDirectories computes the three wash directories of one window, and nowhere else', () => {
  const dirs = washDirectories('some/where', 'mouse');
  assert.deepEqual(dirs, {
    workDir: path.resolve('some/where'),
    handoff: path.join(path.resolve('some/where'), '.mousecrew', 'handoff', 'mouse'),
    compact: path.join(path.resolve('some/where'), '.mousecrew', 'compact', 'mouse'),
    handoffPrewrite: path.join(path.resolve('some/where'), '.mousecrew', 'handoff-prewrite', 'mouse'),
  });
});

test('insideWashDirs: only this window’s own two directories, resolved all the way down', (t) => {
  const { workDir, dirs } = washFixture(t);
  assert.equal(insideWashDirs(path.join(dirs.handoff, '2026-10-16.md'), dirs), true, 'own handoff file');
  assert.equal(insideWashDirs(path.join(dirs.compact, 'block.md'), dirs), true, 'own compact file');
  assert.equal(insideWashDirs(dirs.handoff, dirs), true, 'the directory itself (mkdir target)');
  assert.equal(insideWashDirs(path.join(dirs.handoff, 'sub', 'deep.md'), dirs), true, 'nested inside');

  assert.equal(insideWashDirs(path.join(dirs.handoff, '..', 'x.md'), dirs), false, '".." escapes stay out');
  assert.equal(insideWashDirs(washDirectories(workDir, 'other-window').handoff, dirs), false,
    'another window’s handoff directory still asks');
  assert.equal(insideWashDirs(path.join(workDir, 'notes.md'), dirs), false, 'elsewhere in the workspace asks');
  assert.equal(insideWashDirs('/tmp/elsewhere.md', dirs), false, 'outside the workspace asks');

  const linkOut = path.join(dirs.handoff, 'linked-out');
  fs.symlinkSync(os.tmpdir(), linkOut);
  assert.equal(insideWashDirs(path.join(linkOut, 'x.md'), dirs), false,
    'a symlink inside the directory pointing outside means outside');

  const linkIn = path.join(workDir, 'linked-in');
  fs.symlinkSync(dirs.handoff, linkIn);
  assert.equal(insideWashDirs(path.join(linkIn, 'x.md'), dirs), true,
    'a symlink resolving into the directory means inside');

  assert.equal(insideWashDirs(path.join('.mousecrew', 'handoff', 'mouse', 'rel.md'), dirs), true,
    'a relative candidate resolves against the window’s workDir');
  assert.equal(insideWashDirs('rel.md', dirs), false, 'relative elsewhere stays out');
  assert.equal(insideWashDirs('', dirs), false);
  assert.equal(insideWashDirs(undefined, dirs), false);
  assert.equal(insideWashDirs(path.join(dirs.handoff, 'x.md'), null), false);
});

test('insideWashDirs: anything the tools reinterpret goes to the human (contract rev 3)', (t) => {
  const { root, workDir, dirs } = washFixture(t);
  // `..` — ANY `..` segment asks, even the innocent ones: the pi write/edit
  // tools string-fold `..` without following symlinks while bash mkdir walks
  // the real components, so no single judgement matches both writers. The
  // wash flow never needs `..` (the shell dirs are created upfront).
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(outside, 'child'), { recursive: true });
  fs.symlinkSync(path.join(outside, 'child'), path.join(dirs.handoff, 'link'));
  // Raw strings, deliberately NOT path.join'ed — join/resolve would fold the
  // `..` before the gate ever sees it.
  assert.equal(insideWashDirs(dirs.handoff + '/link/../escaped', dirs), false,
    '`..` after an outward symlink asks');
  assert.equal(insideWashDirs(dirs.handoff + '/link/../../x', dirs), false,
    'doubled `..` asks');
  fs.mkdirSync(path.join(dirs.handoff, 'real-sub'));
  assert.equal(insideWashDirs(dirs.handoff + '/real-sub/../ok.md', dirs), false,
    'even a harmless-looking `..` after a plain directory asks');
  fs.symlinkSync(path.join(dirs.handoff, 'real-sub'), path.join(workDir, 'up-link'));
  assert.equal(insideWashDirs('up-link/../ok.md', dirs), false,
    'relative candidate with `..` asks too');
  // `<workDir>/out/lnk/../file` with lnk pointing INTO the wash dir: the tools
  // would string-fold this to <workDir>/out/file — outside, while the kernel
  // would land inside. Judged neither: it asks. (architect probe, verbatim.)
  fs.mkdirSync(path.join(workDir, 'out'));
  fs.symlinkSync(path.join(dirs.handoff, 'real-sub'), path.join(workDir, 'out', 'lnk'));
  assert.equal(insideWashDirs(workDir + '/out/lnk/../file', dirs), false,
    'the fold-vs-walk disagreement case asks');
  // A segment merely CONTAINING '..' is not a `..` segment.
  assert.equal(insideWashDirs(dirs.handoff + '/x..y/z.md', dirs), true,
    'a `..` substring inside a segment is harmless');

  // Backslash separators: on Windows `\` is the separator, so a `..` between
  // backslashes is a real traversal segment; on Mac a literal backslash in the
  // string is ambiguous enough that the safe side is asking. Raw strings, NOT
  // path.join'ed — join would fold the `..` before the gate ever sees it.
  assert.equal(insideWashDirs(dirs.handoff + '/child\\..\\gate.md', dirs), false,
    'a `..` segment between backslashes asks');
  assert.equal(insideWashDirs(dirs.handoff + '/child\\..\\..\\x', dirs), false,
    'doubled `..` between backslashes asks');
  assert.equal(insideWashDirs('.mousecrew/handoff/mouse/sub\\..\\ok.md', dirs), false,
    'a relative candidate landing inside with a backslash `..` asks too');
  assert.equal(insideWashDirs(dirs.handoff + '/x\\..y\\z.md', dirs), true,
    'a `..` substring inside a backslash-joined segment is harmless');

  // Tool-rewritten prefixes ask (the tools would rewrite them before judging):
  assert.equal(insideWashDirs('~/../.mousecrew/handoff/mouse/x', dirs), false,
    '`~` asks (architect probe, verbatim)');
  assert.equal(insideWashDirs('~/x.md', dirs), false, '`~` alone asks');
  assert.equal(insideWashDirs('@' + path.join(dirs.handoff, 'x.md'), dirs), false, '`@` asks');
  assert.equal(insideWashDirs('file://' + dirs.handoff + '/x.md', dirs), false, '`file:` asks');

  // No `..`, no special prefix: the raw string is resolved through the nearest
  // existing ancestor (symlinks followed) with the remainder joined back.
  const linkIn = path.join(workDir, 'linked-in');
  fs.symlinkSync(dirs.handoff, linkIn);
  assert.equal(insideWashDirs(path.join(linkIn, 'x.md'), dirs), true,
    'a symlink resolving into the directory still means inside');
  // A dangling symlink cannot confirm its landing point: ask, do not guess.
  fs.symlinkSync(path.join(root, 'gone', 'child'), path.join(dirs.handoff, 'dangling'));
  assert.equal(insideWashDirs(dirs.handoff + '/dangling/x.md', dirs), false,
    'unconfirmable landing point means ask');
});

test('insideWashDirs: a symlink loop asks without throwing', (t) => {
  const { dirs } = washFixture(t);
  fs.symlinkSync('loop', path.join(dirs.handoff, 'loop'));
  const target = path.join(dirs.handoff, 'loop', 'handoff.md');
  assert.throws(() => fs.realpathSync(target), { code: 'ELOOP' });
  assert.equal(insideWashDirs(target, dirs), false);
});

test('insideWashDirs: an unreadable directory asks without throwing', {
  skip: process.platform === 'win32' || process.getuid?.() === 0,
}, (t) => {
  const { dirs } = washFixture(t);
  const locked = path.join(dirs.handoff, 'locked');
  fs.mkdirSync(locked);
  const target = path.join(locked, 'handoff.md');
  fs.chmodSync(locked, 0o000);
  try {
    assert.throws(() => fs.realpathSync(target), { code: 'EACCES' });
    assert.equal(insideWashDirs(target, dirs), false);
  } finally {
    fs.chmodSync(locked, 0o700);
  }
});

test('the wash bash gate: a separator glued to the path never rides along', (t) => {
  const { dirs } = washFixture(t);
  const handoff = process.platform === 'win32' ? dirs.handoff.replace(/\\/g, '/') : dirs.handoff;
  const allow = (command) => {
    const arg = mkdirPArg(command);
    return arg !== null && insideWashDirs(arg, dirs);
  };
  assert.equal(allow(`mkdir -p ${handoff}`), true);
  assert.equal(allow(`mkdir -p "${handoff}/sub dir"`), true, 'quoted space still fine');
  assert.equal(allow(`mkdir -p ${handoff}/x;{touch,/tmp/PWNED}`), false);
  assert.equal(allow(`mkdir -p ${handoff}/x;pwd`), false);
  assert.equal(allow(`mkdir -p ${handoff}/x&&pwd`), false);
  assert.equal(allow(`mkdir -p ${handoff}/x|cat`), false);
  assert.equal(allow(`mkdir -p ${handoff}/{a,b}`), false);
  assert.equal(allow(`mkdir -p ${handoff}/x>/tmp/o`), false);
  assert.equal(allow(`mkdir -p\n${handoff}/probe`), false,
    'a newline is a command terminator to the shell, not whitespace');
  assert.equal(allow(`mkdir -p ${handoff}/x\npwd`), false,
    'a second command after a newline asks');
  assert.equal(allow(`mkdir -p "${handoff}/a\nb"`), false,
    'a newline inside quotes still asks (one line only)');
  assert.equal(allow(`mkdir\t-p\t${handoff}/sub`), true,
    'tab-separated tokens still pass');
});

for (const [name, candidate, expected] of [
  ['native write stays inside', dirs => dirs.handoff + '\\h.md', true],
  ['backslash traversal write asks', dirs => dirs.handoff + '\\..\\..\\x.md', false],
  ['mixed separator traversal write asks', dirs => dirs.handoff + '/sub\\..\\..\\..\\x.md', false],
  ['MSYS write path asks', dirs => '/' + dirs.handoff[0].toLowerCase() + dirs.handoff.slice(2).replace(/\\/g, '/') + '/h.md', false],
  ['another drive write asks', dirs => (dirs.handoff[0].toUpperCase() === 'D' ? 'C' : 'D') + dirs.handoff.slice(1) + '\\h.md', false],
  ['drive relative write asks', dirs => dirs.handoff[0] + ':x.md', false],
]) {
  test(`Windows wash gate: ${name}`, { skip: process.platform !== 'win32' && 'requires native Windows path resolution' }, t => {
    const { dirs } = washFixture(t);
    assert.equal(insideWashDirs(candidate(dirs), dirs), expected);
  });
}

for (const quoted of [false, true]) {
  test(`Windows wash gate: ${quoted ? 'quoted' : 'unquoted'} backslash mkdir asks`, {
    skip: process.platform !== 'win32' && 'requires native Windows paths and Git Bash spelling',
  }, t => {
    const { dirs } = washFixture(t);
    // Git Bash eats unquoted backslashes as escapes; quoting does not make the gate accept them.
    const command = quoted ? `mkdir -p "${dirs.handoff}"` : `mkdir -p ${dirs.handoff}`;
    const argument = mkdirPArg(command);
    assert.equal(argument !== null && insideWashDirs(argument, dirs), false);
  });
}

test('mkdirPArg: the whole command must be exactly mkdir -p with one path', () => {
  assert.equal(mkdirPArg('mkdir -p /tmp/x'), '/tmp/x');
  assert.equal(mkdirPArg('mkdir -p "/tmp/some where"'), '/tmp/some where');
  assert.equal(mkdirPArg("mkdir -p '/tmp/some where'"), '/tmp/some where');
  assert.equal(mkdirPArg('  mkdir -p /tmp/x  '), '/tmp/x', 'surrounding whitespace is fine');

  assert.equal(mkdirPArg('mkdir -p /tmp/x-%a,%b:1@2=3+4'), '/tmp/x-%a,%b:1@2=3+4',
    'every unquoted character in the allow-list passes');
  assert.equal(mkdirPArg('mkdir\t-p\t/tmp/x'), '/tmp/x',
    'tabs are legal word separators (contract rev 4)');

  for (const command of [
    'mkdir -p /tmp/x;pwd',
    'mkdir -p\n/tmp/x',
    'mkdir\n-p /tmp/x',
    'mkdir -p\r\n/tmp/x',
    'mkdir -p "/tmp/a\nb"',
    "mkdir -p '/tmp/a\nb'",
    'mkdir -p /tmp/x\npwd',
    'mkdir -p /tmp/x;{touch,/tmp/y}',
    'mkdir -p /tmp/x&&rm -rf y',
    'mkdir -p /tmp/x || true',
    'mkdir -p /tmp/x|cat',
    'mkdir -p /tmp/x/{a,b}',
    'mkdir -p /tmp/x>/tmp/o',
    'mkdir -p /tmp/x</tmp/i',
    'mkdir -p /tmp/(x)',
    'mkdir -p ~/x',
    'mkdir -p /tmp/x~',
    'mkdir -p /tmp/x!',
    'mkdir -p /tmp/x y',
    'mkdir -p /tmp/x && rm -rf y',
    'mkdir -p /tmp/x; rm -rf y',
    'mkdir -p /tmp/x | cat',
    'mkdir -p /tmp/x /tmp/y',
    'mkdir -p $(echo /tmp/x)',
    'mkdir -p `echo /tmp/x`',
    'mkdir -p "/tmp/$(echo x)"',
    'mkdir -p /tmp/x\\',
    'mkdir /tmp/x',
    'mkdir -pv /tmp/x',
    'mkdir -p',
    'sudo mkdir -p /tmp/x',
    'mkdir -p /tmp/x\nls',
  ]) {
    assert.equal(mkdirPArg(command), null, JSON.stringify(command));
  }
});

test('allowedRecall: the single recall form a wash round may auto-allow, and nothing beside it', (t) => {
  const { workDir, dirs } = washFixture(t);
  const allowedRecall = require('../kit/core/wash-dirs/recallArg');
  const handoffFile = path.join(dirs.handoff, '2026-11-13T01-00-00-000Z.md');
  const allow = (command) => allowedRecall(command, dirs);
  const deny = (command) => allowedRecall(command, dirs) === false;

  // The forms the wash skill and the manual teach: a word, then the directories
  // (or one file inside them), the two parents themselves included.
  assert.equal(allow('mousecrew-recall 口令 .mousecrew/handoff'), true, 'relative parent');
  assert.equal(allow('mousecrew-recall 口令 .mousecrew/handoff .mousecrew/compact'), true, 'both parents');
  assert.equal(allow(`mousecrew-recall 口令 ${inCommand(handoffFile)}`), true, 'one file inside the handoff dir');
  assert.equal(allow(`mousecrew-recall 写交接 ${inCommand(dirs.handoff)}`), true, 'the directory itself, CJK term');
  assert.equal(allow(`mousecrew-recall 口令 ${inCommand(washDirectories(workDir, 'other-window').handoff)}`), true,
    'another window under the same workspace parents is inside them (C-005)');
  assert.equal(allow('mousecrew-recall 口令 .mousecrew/handoff/neighbour/x.md'), true,
    'a path through the parent into a neighbour still lands inside the parents');
  assert.equal(allow(`mousecrew-recall 口令 ${inCommand(dirs.compact)}`), true, 'the compaction-block directory itself');
  assert.equal(allow('mousecrew-recall "口令" \'.mousecrew/handoff\''), true, 'quoted term and quoted path');
  assert.equal(allow('mousecrew-recall 口令'), true, 'no paths at all is the ordinary recall');
  assert.equal(allow('mousecrew-recall --mine 口令'), true, '--mine before the term');
  assert.equal(allow('mousecrew-recall --record 口令 .mousecrew/compact'), true, '--record before the term');
  assert.equal(allow('mousecrew-recall --open 3 口令'), true, '--open before the term');
  assert.equal(allow('mousecrew-recall --open 2 --page 1 口令'), true, '--open with --page');
  assert.equal(allow('mousecrew-recall\t口令\t.mousecrew/handoff'), true, 'tab-separated tokens');

  // Options after the term are not options to the tool either: it would search for
  // them and treat them as paths, so they never ride along through the allowance.
  assert.equal(deny('mousecrew-recall 口令 --mine'), true, 'an option after the term asks');
  assert.equal(deny('mousecrew-recall 口令 --open 3'), true, '--open after the term asks');
  assert.equal(deny('mousecrew-recall --evil 口令'), true, 'an unknown option asks');
  assert.equal(deny('mousecrew-recall --open x 口令'), true, 'a non-numeric page asks');
  assert.equal(deny('mousecrew-recall --open 0 口令'), true, 'page 0 asks');

  // Anything that is not the bare command: another command around it, or a path to it.
  assert.equal(deny('echo mousecrew-recall 口令'), true, 'a prefix command asks');
  assert.equal(deny('/usr/bin/mousecrew-recall 口令'), true, 'an absolute path to the binary asks');
  assert.equal(deny('mousecrew-recall'), true, 'no term asks');
  assert.equal(deny('mousecrew-recall ""'), true, 'an empty term asks');

  // Shell separators glued to a word: the shell would split there, so the token
  // must not parse as one word (mkdirPArg's rule, same set).
  for (const command of [
    'mousecrew-recall 口令;x', 'mousecrew-recall 口令|x', 'mousecrew-recall 口令>x',
    'mousecrew-recall 口令&&ls', 'mousecrew-recall 口令(x)', 'mousecrew-recall 口令{a,b}',
    'mousecrew-recall 口令*', 'mousecrew-recall $(id)', 'mousecrew-recall `id`',
    'mousecrew-recall 口令#x', 'mousecrew-recall 口令!x', 'mousecrew-recall 口令$HOME',
    'mousecrew-recall 口令\\x', 'mousecrew-recall 口令\u3000x', 'mousecrew-recall 口令\u200b',
    'mousecrew-recall 口令\nls', 'mousecrew-recall 口令\r\nls',
    'mousecrew-recall \'$HOME\' .mousecrew/handoff', 'mousecrew-recall "a\\\\b" .mousecrew/handoff',
    'mousecrew-recall "unmatched .mousecrew/handoff',
    'mousecrew-recall"口令"',
    'mousecrew-recall 口令 .mousecrew/handoff".mousecrew/compact"',
    'mousecrew-recall 口令"x"', "mousecrew-recall 口令 'a'b", 'mousecrew-recall 口令 "a""b"',
    'mousecrew-recall --mine"口令"', 'mousecrew-recall 口令"--mine"',
    "mousecrew-recall 口令 .mousecrew/handoff'.mousecrew/compact'",
    'mousecrew-recall "--evil"', 'mousecrew-recall 口令 < f', 'mousecrew-recall 口令?',
    'FOO=1 mousecrew-recall 口令', './mousecrew-recall 口令', 'mousecrew-recallx 口令',
  ]) assert.equal(deny(command), true, `asks: ${JSON.stringify(command)}`);
  assert.equal(deny(`mousecrew-recall ${'a'.repeat(1001)}`), true, 'an over-long command asks');

  // Paths: only this window's own two parents — tools rewrote prefixes, `..`,
  // another window's workspace, and the rest of the machine all ask.
  assert.equal(deny(`mousecrew-recall 口令 ${path.join(workDir, 'notes.md')}`), true, 'elsewhere in the workspace asks');
  assert.equal(deny('mousecrew-recall 口令 /tmp/elsewhere.md'), true, 'outside the workspace asks');
  assert.equal(deny(`mousecrew-recall 口令 ${dirs.handoff}/../x.md`), true, '`..` asks');
  assert.equal(deny('mousecrew-recall 口令 .mousecrew/handoff/../../x'), true, 'a relative `..` asks');
  assert.equal(deny('mousecrew-recall 口令 ~/.ssh/id_rsa'), true, '`~` asks (it does not even scan)');
  assert.equal(deny(`mousecrew-recall 口令 .mousecrew/handoff/../x.md`), true, 'a literal `..` segment asks');
  assert.equal(deny(`mousecrew-recall 口令 ${path.join(path.dirname(workDir), 'elsewhere', '.mousecrew', 'handoff')}`), true,
    'a real other workspace asks');
  assert.equal(deny('mousecrew-recall 口令 ../elsewhere/.mousecrew/handoff'), true,
    'a relative path into another workspace asks');
  assert.equal(deny(`mousecrew-recall 口令 @"${handoffFile}"`), true, '`@` asks');
  assert.equal(deny(`mousecrew-recall 口令 file://${handoffFile}`), true, '`file:` asks');


  fs.symlinkSync('loop', path.join(dirs.handoff, 'loop'));
  assert.equal(deny(`mousecrew-recall 口令 ${path.join(dirs.handoff, 'loop', 'x.md')}`), true,
    'an unresolvable (looping) landing point asks');

  const linkOut = path.join(dirs.handoff, 'linked-out');
  fs.symlinkSync(os.tmpdir(), linkOut);
  assert.equal(deny(`mousecrew-recall 口令 ${path.join(linkOut, 'x.md')}`), true,
    'a symlink inside pointing outside asks');
  const linkIn = path.join(workDir, 'linked-in');
  fs.symlinkSync(dirs.handoff, linkIn);
  assert.equal(allow(`mousecrew-recall 口令 ${inCommand(path.join(linkIn, 'x.md'))}`), true,
    'a symlink resolving into the directory is inside');

  const locked = path.join(dirs.handoff, 'locked');
  fs.mkdirSync(locked);
  fs.chmodSync(locked, 0o000);
  assert.equal(deny(`mousecrew-recall 口令 ${path.join(locked, 'x.md')}`), true,
    'an unreadable landing point asks');
  fs.chmodSync(locked, 0o700);

  assert.equal(allowedRecall(undefined, dirs), false);
  assert.equal(allowedRecall('mousecrew-recall 口令', null), false);
  assert.equal(allowedRecall('mousecrew-recall 口令', washDirectories(workDir, 'mouse')), true,
    'a fresh washDirectories works the same as the fixture’s');
});
