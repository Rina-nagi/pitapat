'use strict';

const path = require('node:path');
const insideWashDirs = require('./insideWashDirs');

// The only recall form a wash round may auto-allow: a single-line
// `mousecrew-recall …` whose term and every path token is a plain word or a
// matching single/double-quoted string, whose options are only --mine / --record /
// --open <n> / --page <n> in front of the term, and whose paths all land inside
// the workspace's handoff or compaction-block PARENT directory (the parent itself
// counts, and so does a window's own directory under it). Grammar and path
// judgement live in this one function, because the Pi approval extension, the
// Claude runner and the backend round check all need the same answer and the
// parents must be derived from washDirectories here — not re-derived by each
// caller. Every path is judged by insideWashDirs and nothing else: it does the
// resolving (raw, no folding of `..`, symlinks followed, unreadable => ask), so
// this file never normalises or resolves a path itself.
// Word characters are the mkdirPArg set: a shell separator glued to a word
// (`;pwd`, `|x`, `>f`, `(`, `{a,b}`, `~`, `#`, `!`, `$`, backticks, backslashes,
// Unicode spaces, zero-width characters) must not parse as part of it — anything
// that does not scan asks the human. Separators are `[ \t]+` only: `\r`/`\n`
// anywhere TERMINATES a shell command, so a two-line command is never allowed — and
// every token after the first must have one in front of it (see `scan`).
const MAX_COMMAND = 1000;
const WORD = /[\p{L}\p{N}_./@%+=:,-]+/uy;
const QUOTED = /"([^"]*)"|'([^']*)'/uy;
const NUMBER = /^[1-9][0-9]*$/;
const OPTIONS = new Set(['--mine', '--record', '--open', '--page']);
const VALUED = new Set(['--open', '--page']);

function scan(command) {
  const tokens = [];
  let index = 0;
  let afterSeparator = false;
  while (index < command.length) {
    if (command[index] === ' ' || command[index] === '\t') {
      index += 1;
      afterSeparator = true;
      continue;
    }
    // The shell splits arguments at unquoted whitespace only. Anything glued to what
    // came before is ONE argument to the shell, whatever it looks like here:
    // `mousecrew-recall"词"`, `a/handoff"b/compact"`, `'a'b`, `"a""b"`. So apart from
    // the first token, a token with no separator in front ends the scan: the command
    // is not this shape. One rule, checked here, for every boundary at once.
    if (tokens.length && !afterSeparator) return null;
    QUOTED.lastIndex = index;
    const quoted = QUOTED.exec(command);
    if (quoted) {
      const value = quoted[1] ?? quoted[2] ?? '';
      if (/[$`\\]/.test(value)) return null;
      tokens.push({ value, quoted: true });
      index = QUOTED.lastIndex;
      afterSeparator = false;
      continue;
    }
    WORD.lastIndex = index;
    const word = WORD.exec(command);
    if (!word) return null;
    tokens.push({ value: word[0], quoted: false });
    index = WORD.lastIndex;
    afterSeparator = false;
  }
  return tokens;
}

// The two PARENT directories of this workspace (the form the manual teaches:
// `mousecrew-recall <词> .mousecrew/handoff .mousecrew/compact`), passed to
// insideWashDirs as its own dirs so that one function judges every path.
function scopeOf(dirs) {
  return {
    workDir: dirs.workDir,
    handoff: path.dirname(dirs.handoff),
    compact: path.dirname(dirs.compact),
  };
}

module.exports = function allowedRecall(command, dirs, fsImpl) {
  if (typeof command !== 'string') return false;
  const trimmed = command.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_COMMAND) return false;
  if (/[\r\n]/.test(trimmed)) return false;
  if (!dirs || typeof dirs.handoff !== 'string' || typeof dirs.compact !== 'string'
      || typeof dirs.workDir !== 'string') return false;
  const tokens = scan(trimmed);
  if (!tokens || tokens.length < 2) return false;
  const [head, ...rest] = tokens;
  if (head.quoted || head.value !== 'mousecrew-recall') return false;
  const scope = scopeOf(dirs);
  let index = 0;
  while (index < rest.length && !rest[index].quoted && rest[index].value.startsWith('--')) {
    const option = rest[index].value;
    index += 1;
    if (!OPTIONS.has(option)) return false;
    if (!VALUED.has(option)) continue;
    const value = rest[index];
    if (!value || value.quoted || !NUMBER.test(value.value)) return false;
    index += 1;
  }
  const term = rest[index];
  if (!term || term.value.length === 0 || term.value.startsWith('-')) return false;
  for (const entry of rest.slice(index + 1)) {
    if (entry.value.startsWith('-')) return false;
    if (!insideWashDirs(entry.value, scope, fsImpl)) return false;
  }
  return true;
};