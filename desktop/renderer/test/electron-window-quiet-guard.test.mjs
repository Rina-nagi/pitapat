import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { testElectron, testElectronEnv } from './test-electron.mjs';

// A test window that is shown the moment it is built lights up on her screen and takes the keyboard
// before the quiet preload can reach it, so every window built under this directory starts hidden.
// Exemptions are whole relative paths from this directory; nothing written inside a file exempts it.
const EXEMPT = new Map([
  ['electron-background.test.mjs', 'checks the quiet preload fallback: builds a window with show: true on purpose'],
  ['quiet-test-electron-window-driver.cjs', 'the quiet preload itself: its comments quote the show: true call it guards against'],
  ['windows-focus-main-window-driver.cjs', 'Windows focus test: the cover window must really take focus; the whole test skips off Windows'],
  ['electron-window-quiet-guard.test.mjs', 'this guard: its samples build bad windows on purpose'],
]);

// Every mention of the name, in code, comments and strings alike, has to be one of the spellings the drivers
// here actually use; anything else (an alias, Reflect.construct, electron.BrowserWindow, handing the class
// around) is reported instead of guessed at, so a new way of building a window cannot slip past unread.
//   built     new BrowserWindow( { ... } ) with only blanks or comments between the tokens: the options are checked
//   imported  const { ..., BrowserWindow, ... } = require('electron'): every driver takes the class this way
//   lookup    BrowserWindow.getAllWindows( / .getFocusedWindow(: read-only lookups, they build nothing
const NAME = /(?<![\w$])BrowserWindow(?![\w$])/g;
const NEW = /(?<![\w$.])new(?![\w$])/g;
const LOOKUPS = new Set(['getAllWindows', 'getFocusedWindow']);
const IMPORT_HEAD = /(?<![\w$.])(?:const|let|var)\s*$/;
const IMPORT_TAIL = /^\s*=\s*require\s*\(\s*(['"])electron\1\s*\)/;
const ESCAPED = /(?:[\w$]|\\u\{[0-9a-fA-F]+\}|\\u[0-9a-fA-F]{4}|\\x[0-9a-fA-F]{2})+/g;
const KEY = /^(?:([A-Za-z_$][\w$]*)|'([^'\\\n\r\u2028\u2029]*)'|"([^"\\\n\r\u2028\u2029]*)"|(\d[\w.]*))/;
const SOURCE = /\.(?:[cm]?jsx?|tsx?)$/;
// JS ends a line at any of these four (\r\n counts once); line comments and line numbers go by all of them.
const LINE_BREAK = /\r\n|[\n\r\u2028\u2029]/;
// After one of these words a / opens a regex; after any other word, a number, a literal, ) ] } or ++ / --, it divides.
const BEFORE_REGEX = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'extends']);
const WORD = /[\w$\\#]|[^\x00-\x7f]/;
const PUNCT = new Set('{}[](),:.?!&|=+-*%<>~^;');
const COULD_NOT_READ = 'could not read the options object';

function files(root, dir = root) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : files(root, full);
    return SOURCE.test(entry.name) ? [path.relative(root, full).split(path.sep).join('/')] : [];
  });
}

function isBreak(ch) {
  return ch === '\n' || ch === '\r' || ch === '\u2028' || ch === '\u2029';
}

function lineEnd(text, at) {
  while (at < text.length && !isBreak(text[at])) at++;
  return at;
}

function skipBlank(text, at) {
  for (;;) {
    while (at < text.length && /\s/.test(text[at])) at++;
    if (text.startsWith('//', at)) { at = lineEnd(text, at); continue; }
    if (text.startsWith('/*', at)) { const end = text.indexOf('*/', at + 2); if (end < 0) return -1; at = end + 2; continue; }
    return at;
  }
}

// Index of the quote closing the string that opens at `at`, or -1. A backslash carries the next character,
// a line break included (a line continuation); a bare \n or \r ends the line with the string still open.
function quoted(text, at) {
  for (let i = at + 1; i < text.length; i++) {
    if (text[i] === '\\') { if (text.startsWith('\r\n', i + 1)) i++; i++; continue; }
    if (text[i] === text[at]) return i;
    if (text[i] === '\n' || text[i] === '\r') return -1;
  }
  return -1;
}

// Index just past the regex literal (and its flags) opening at `at`, or -1 when a line ends first.
function skipRegex(text, at) {
  let inClass = false;
  for (let i = at + 1; i < text.length; i++) {
    const ch = text[i];
    if (isBreak(ch)) return -1;
    if (ch === '\\') { if (isBreak(text[i + 1] ?? '')) return -1; i++; continue; }
    if (ch === '[') inClass = true;
    else if (ch === ']') inClass = false;
    else if (ch === '/' && !inClass) {
      i++;
      while (i < text.length && /[\w$]/.test(text[i])) i++;
      return i;
    }
  }
  return -1;
}

// Every comment, string and template literal in the file as [start, end, kind], end being where it closes,
// plus the code inside each ${ } as a 'code' span, so a call quoted inside one has to close before it does.
// Null when the file cannot be read. Where a / could go either way it is read as a division: guessing wrong
// that way reads a regex body as code, which can only add literals and narrow the span a call is read in,
// while the other wrong guess would skip code and widen it.
function literals(text) {
  const spans = [];
  const tpl = at => {
    const start = at - 1;
    while (at < text.length) {
      if (text[at] === '\\') { at += 2; continue; }
      if (text[at] === '`') { spans.push([start, at, 'template']); return at + 1; }
      if (text.startsWith('${', at)) {
        const from = at + 2;
        at = code(from, true);
        if (at < 0) return -1;
        spans.push([from, at - 1, 'code']);
        continue;
      }
      at++;
    }
    return -1;
  };
  const code = (at, inside) => {
    let depth = 0, operand = false, lineStart = !inside;
    if (!inside && text.startsWith('#!')) { at = lineEnd(text, 0); spans.push([0, at, 'comment']); }
    while (at < text.length) {
      const ch = text[at];
      if (isBreak(ch)) { lineStart = true; at++; continue; }
      if (/\s/.test(ch)) { at++; continue; }
      // In a script (.cjs, .js) <!-- anywhere and --> first on a line open line comments too; reading them that
      // way in a module as well only narrows the span.
      if (text.startsWith('//', at) || text.startsWith('<!--', at) || (lineStart && text.startsWith('-->', at))) {
        const end = lineEnd(text, at);
        spans.push([at, end, 'comment']);
        at = end;
        continue;
      }
      if (text.startsWith('/*', at)) {
        const end = text.indexOf('*/', at + 2);
        if (end < 0) return -1;
        if (LINE_BREAK.test(text.slice(at, end))) lineStart = true;
        spans.push([at, end, 'comment']);
        at = end + 2;
        continue;
      }
      lineStart = false;
      if (ch === '"' || ch === "'") {
        const end = quoted(text, at);
        if (end < 0) return -1;
        spans.push([at, end, 'string']); at = end + 1; operand = true; continue;
      }
      if (ch === '`') { at = tpl(at + 1); if (at < 0) return -1; operand = true; continue; }
      if (ch === '/') {
        if (operand) { at++; operand = false; continue; }
        at = skipRegex(text, at);
        if (at < 0) return -1;
        operand = true; continue;
      }
      if (text.startsWith('++', at) || text.startsWith('--', at)) { at += 2; operand = true; continue; }
      if (WORD.test(ch)) {
        let end = at + 1;
        while (end < text.length && WORD.test(text[end]) && !isBreak(text[end])) end++;
        operand = !BEFORE_REGEX.has(text.slice(at, end));
        at = end; continue;
      }
      if (ch === '{') depth++;
      if (ch === '}') { if (inside && depth === 0) return at + 1; depth--; }
      operand = ch === ')' || ch === ']' || ch === '}';
      at++;
    }
    return inside ? -1 : at;
  };
  return code(0, false) < 0 ? null : spans;
}

// The innermost span holding `at`: where a call there has to close by, and what it is quoted in.
function enclosing(spans, at, end) {
  let start = -1, kind = 'code';
  for (const [from, to, what] of spans) if (from <= at && at < to && from > start) { start = from; end = to; kind = what; }
  return { end, kind };
}

function imported(text, at) {
  let from = at;
  while (from > 0 && /[\s\w$,]/.test(text[from - 1])) from--;
  let to = at + 'BrowserWindow'.length;
  while (to < text.length && /[\s\w$,]/.test(text[to])) to++;
  return text[from - 1] === '{' && text[to] === '}'
    && IMPORT_HEAD.test(text.slice(Math.max(0, from - 41), from - 1))
    && IMPORT_TAIL.test(text.slice(to + 1, to + 60));
}

function lookedUp(text, at) {
  const call = /^\s*\.\s*([\w$]+)\s*\(/.exec(text.slice(at + 'BrowserWindow'.length, at + 60));
  return !!call && LOOKUPS.has(call[1]) && text[at - 1] !== '.';
}

function unreadable(what) {
  return { why: `unreadable in the call: ${what}` };
}

// The call's own text is read strictly: a wrong guess here could hide an entry, so anything that would need
// one (a / that does not open a comment, <!-- or -->, a line break inside a string, a stray backslash, an
// unknown character) is reported instead. Walks one bracketed region from `at` (just past `opener`) and calls
// onTop(at) where each entry at depth 1 starts. Returns { end } (index past the close) or { why }.
//   A template literal of the call's own (`p-${x}`) may interpolate: what it splices in only ever becomes part
//   of that string's value and cannot add a key (a computed [key] is reported on its own); its ${ } is read by
//   these same rules, to any depth.
//   A call that is itself quoted in a template literal (a driver written out as source) may have that outer
//   template splice in ${JSON.stringify(...)} at the second level or deeper: JSON.stringify writes one balanced
//   value, so below the top level it cannot open, close or add a top-level key. Any other outer ${ }, and any
//   at the top level, is reported: what it splices in cannot be read from the file.
function strict(text, at, opener, { onTop, outer = false, shallowest = 1 } = {}) {
  const stack = [opener];
  let entryStart = !!onTop;
  while (at < text.length) {
    const top = stack.length === 1;
    if (top && entryStart) {
      const start = skipBlank(text, at);
      if (start < 0) return { why: COULD_NOT_READ };
      at = start;
      onTop(at);
      entryStart = false;
      continue;
    }
    const ch = text[at];
    if (/\s/.test(ch)) { at++; continue; }
    if (text.startsWith('//', at) || text.startsWith('/*', at)) { at = skipBlank(text, at); if (at < 0) return { why: COULD_NOT_READ }; continue; }
    if (text.startsWith('<!--', at) || text.startsWith('-->', at)) return unreadable('<!-- or -->');
    if (ch === '/') return unreadable('a / that does not open a comment');
    if (ch === '"' || ch === "'" || ch === '`') {
      const end = strictString(text, at);
      if (end.why) return end;
      at = end.end; continue;
    }
    if (text.startsWith('${', at)) {
      const end = spliced(text, at, stack.length, outer, shallowest);
      if (end.why) return end;
      at = end.end; continue;
    }
    if (/[\w$]/.test(ch)) { at++; while (at < text.length && /[\w$]/.test(text[at])) at++; continue; }
    if ('{[('.includes(ch)) { stack.push(ch); at++; continue; }
    if ('}])'.includes(ch)) {
      if ({ '}': '{', ']': '[', ')': '(' }[ch] !== stack.pop()) return { why: COULD_NOT_READ };
      at++;
      if (!stack.length) return { end: at };
      continue;
    }
    if (ch === ',' && top && onTop) { entryStart = true; at++; continue; }
    if (PUNCT.has(ch)) { at++; continue; }
    return unreadable(ch === '\\' ? 'a backslash outside a string' : `the character ${JSON.stringify(ch)}`);
  }
  return { why: COULD_NOT_READ };
}

// One string of the call's own, quote at `at`. Returns { end } or { why }.
function strictString(text, at) {
  const quote = text[at];
  for (let i = at + 1; i < text.length; i++) {
    const ch = text[i];
    if (isBreak(ch) || (ch === '\\' && isBreak(text[i + 1] ?? ''))) return unreadable('a line break inside a string');
    if (ch === '\\') { i++; continue; }
    if (ch === quote) return { end: i + 1 };
    if (quote === '`' && text.startsWith('${', i)) {
      const inner = strict(text, i + 2, '{');
      if (inner.why) return inner;
      i = inner.end - 1;
    }
  }
  return { why: COULD_NOT_READ };
}

// A ${ met outside the call's own strings: only an outer template's ${JSON.stringify(...)} below the top level.
function spliced(text, at, depth, outer, shallowest) {
  if (!outer) return unreadable('a ${ that is not an interpolation');
  if (depth < shallowest) return unreadable('an outer ${ } at the top level of the options');
  const other = unreadable('an outer ${ } other than ${JSON.stringify(...)}');
  const head = /^\$\{\s*JSON\s*\.\s*stringify\s*\(/.exec(text.slice(at, at + 40));
  if (!head) return other;
  const args = strict(text, at + head[0].length, '(');
  if (args.why) return args;
  const close = skipBlank(text, args.end);
  return close >= 0 && text[close] === '}' ? { end: close + 1 } : other;
}

function keyName(match) {
  return match[1] ?? match[2] ?? match[3] ?? match[4];
}

// What one top-level entry of the options object is: 'show: false', 'spread', 'other', or the reason it fails.
function entryKind(text, at) {
  if (text[at] === '}') return 'other';
  if (text.startsWith('...', at)) return 'spread';
  if (text[at] === '[') return 'computed top-level key';
  const key = KEY.exec(text.slice(at, at + 200));
  if (!key) return 'unreadable top-level key';
  const name = keyName(key);
  const next = skipBlank(text, at + key[0].length);
  if (next < 0) return 'could not read the options object';
  if (key[1] && /^(?:get|set|async)$/.test(name) && !',:(}'.includes(text[next] ?? ',')) {
    const real = KEY.exec(text.slice(next, next + 200));
    if (!real) return 'unreadable top-level key';
    return keyName(real) === 'show' ? 'show is an accessor or method' : 'other';
  }
  if (text[next] === ':') {
    if (name !== 'show') return 'other';
    const value = skipBlank(text, next + 1);
    if (value < 0 || !/^false(?![\w$])/.test(text.slice(value, value + 6))) return 'show is not the literal false';
    const end = skipBlank(text, value + 'false'.length);
    return end >= 0 && end < text.length && ',}'.includes(text[end]) ? 'show: false' : 'show is not the literal false';
  }
  if (name === 'show') return text[next] === '(' ? 'show is an accessor or method' : 'show is not the literal false';
  return next < text.length && ',}('.includes(text[next]) ? 'other' : 'unreadable top-level entry';
}

// `text` ends where the span holding the call closes; `outer` says that span is a template literal.
// Returns why the window may be shown, or null.
function construction(text, at, outer) {
  const open = skipBlank(text, at + 'BrowserWindow'.length);
  if (open < 0 || open >= text.length) return 'the call is not closed';
  if (text[open] !== '(') return 'unrecognized use of BrowserWindow';
  const first = skipBlank(text, open + 1);
  if (first < 0 || first >= text.length) return 'the call is not closed';
  if (text[first] !== '{') return 'first argument is not an object literal';
  const entries = [];
  const options = strict(text, first + 1, '{', { onTop: entry => entries.push(entry), outer, shallowest: 2 });
  if (options.why) return options.why;
  const after = skipBlank(text, options.end);
  if (after < 0 || after >= text.length) return 'the call is not closed';
  if (text[after] === ',') {
    const rest = strict(text, after + 1, '(', { outer });
    if (rest.why) return rest.why === COULD_NOT_READ ? 'the call is not closed' : rest.why;
  } else if (text[after] === ';') return 'the call is not closed';
  else if (text[after] !== ')') return 'first argument is not an object literal';
  let lastShow = -1, lastSpread = -1;
  for (const [n, entry] of entries.entries()) {
    const kind = entryKind(text, entry);
    if (kind === 'spread') lastSpread = n;
    else if (kind === 'show: false') lastShow = n;
    else if (kind !== 'other') return kind;
  }
  if (lastShow < 0) return 'no top-level show: false';
  if (lastSpread > lastShow) return 'a spread after the last show: false can turn it back on';
  return null;
}

function built(text) {
  const sites = new Set();
  for (const word of text.matchAll(NEW)) {
    const at = skipBlank(text, word.index + 'new'.length);
    if (at >= 0 && text.startsWith('BrowserWindow', at) && !/[\w$]/.test(text[at + 'BrowserWindow'.length] ?? '')) sites.add(at);
  }
  return sites;
}

// The name written with \u or \x escapes (in an identifier or a string) reads as BrowserWindow to JS but not to NAME.
function escapedNames(text) {
  const lines = [];
  for (const run of text.matchAll(ESCAPED)) {
    if (!run[0].includes('\\')) continue;
    const decoded = run[0].replace(/\\u\{([0-9a-fA-F]+)\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})/g, (_, a, b, c) => {
      const code = parseInt(a ?? b ?? c, 16);
      return code > 0x10ffff ? '' : String.fromCodePoint(code);
    });
    if (/(?<![\w$])BrowserWindow(?![\w$])/.test(decoded)) lines.push(lineOf(text, run.index));
  }
  return lines;
}

function lineOf(text, at) {
  return text.slice(0, at).split(LINE_BREAK).length;
}

function problems(text) {
  const found = escapedNames(text).map(line => ({ line, why: 'BrowserWindow spelled with escapes' }));
  const sites = built(text);
  let spans;
  for (const mention of text.matchAll(NAME)) {
    const at = mention.index;
    let why = null;
    if (sites.has(at)) {
      if (spans === undefined) spans = literals(text);
      if (!spans) why = 'could not read the file';
      else {
        const { end, kind } = enclosing(spans, at, text.length);
        why = construction(text.slice(0, end), at, kind === 'template');
      }
    } else if (!imported(text, at) && !lookedUp(text, at)) why = 'unrecognized use of BrowserWindow';
    if (why) found.push({ line: lineOf(text, at), why });
  }
  return found;
}

function check(root, exempt = EXEMPT) {
  const bad = [];
  let windows = 0;
  for (const file of files(root)) {
    const text = readFileSync(path.join(root, file), 'utf8');
    windows += built(text).size;
    if (exempt.has(file)) continue;
    for (const p of problems(text)) bad.push(`${file}:${p.line} ${p.why}`);
  }
  return { windows, bad };
}

function sample(t, files) {
  const dir = mkdtempSync(path.join(tmpdir(), 'quiet-window-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

test('every BrowserWindow built under renderer/test starts hidden unless its file is on the exemption list', () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const { windows, bad } = check(here);
  for (const file of EXEMPT.keys()) assert.ok(files(here).includes(file), `exempt file is gone, drop it from the list: ${file}`);
  assert.ok(windows > 0, 'no BrowserWindow found: the scanner is reading the wrong directory');
  assert.deepEqual(bad, [], 'test windows must be built with a top-level show: false:\n' + bad.join('\n'));
  console.log('BrowserWindow construction sites: ' + windows);
});

test('hidden windows pass in every legal spelling', t => {
  const dir = sample(t, {
    'one-line.cjs': 'const w = new BrowserWindow({ width: 1, show: false });',
    'spread.mjs': 'const w = new BrowserWindow({ ...options, show: false });',
    'noisy.mjs': [
      "const { app, BrowserWindow, session } = require ( 'electron' );",
      'const w = new /* hidden */ BrowserWindow( // options follow',
      '  {',
      "    title: 'a}b, show: true', /* show: true } */",
      '    label: `x ${ { a: 1 }.a } }`,',
      '    webPreferences: { show: true, preload: f(1, [2, 3]) },',
      "    'show': false,",
      '    "show": /* still */ false /* hidden */,',
      '  }, extra);',
    ].join('\n'),
    'string-driver.mjs': 'const src = "const w = new BrowserWindow({ show: false, width: 3 });";',
    // an outer template may splice ${JSON.stringify(...)} in below the top level
    'raw-driver.mjs': "const DRIVER = String.raw`const {app,BrowserWindow}=require('electron');app.whenReady().then(()=>{const w=new BrowserWindow({show:false,webPreferences:{preload:${JSON.stringify(p)}}});console.log(BrowserWindow.getAllWindows().length)})`;",
    // the call's own template literals may interpolate, nested too
    'own-template.cjs': 'new BrowserWindow({ show: false, partition: `p-${sample}`, title: `a ${ `b ${n} c` } d` });',
    'crlf.cjs': 'const { app, BrowserWindow } = require("electron");\r\nconst w = new\r\n  BrowserWindow({\r\n    show: false,\r\n  });\r\n',
    'lookups.cjs': 'const a = BrowserWindow.getFocusedWindow();\nconst b = BrowserWindow .getAllWindows ();',
    'chained.cjs': "new BrowserWindow({ show: false }).loadURL('about:blank');",
    // each line break ends a line comment, so the call goes on as code on the next line
    'line-ends.cjs': [
      '// a\rnew BrowserWindow({ show: false }\n, 1);',
      '// b\u2028new BrowserWindow({ show: false }\n, 2);',
      '// c\u2029new BrowserWindow({ show: false }\n, 3);',
      '// d\r\nnew BrowserWindow({ show: false }\n, 4);',
    ].join('\n'),
    // the file around the call is read right: a misread here would end in an unclosed string
    'continued-strings.cjs': "const s = 'a\\\nb', t = 'c\\\r\nd';\nnew BrowserWindow({ show: false });",
    'hashbang.cjs': "#!/usr/bin/env node --title='x\nconst d = 'new BrowserWindow({ show: false })';",
    'regex-after-keyword.cjs': 'function f(s) { return /"/.test(s); }\nconst d = "new BrowserWindow({ show: false })";',
    'regex-class.cjs': "const re = /[//']/, d = 'new BrowserWindow({ show: false })';",
    'divide-word.cjs': "x = a / 2; s = 'a/b'; d = 'new BrowserWindow({ show: false })';",
    'divide-paren.cjs': "x = f(1) / 2; s = 'a/b'; d = 'new BrowserWindow({ show: false })';",
    'divide-bracket.cjs': "x = y[0] / 2; s = 'a/b'; d = 'new BrowserWindow({ show: false })';",
    'divide-brace.cjs': "x = {} / 2; s = 'a/b'; d = 'new BrowserWindow({ show: false })';",
    'divide-inc.cjs': "x = n++ / 2; s = 'a/b'; d = 'new BrowserWindow({ show: false })';",
    'divide-dec.cjs': "x = n-- / 2; s = 'a/b'; d = 'new BrowserWindow({ show: false })';",
    'comment-slash-star-slash.cjs': "/*/ 'x */ new BrowserWindow({ show: false });",
  });
  assert.deepEqual(check(dir, new Map()).bad, []);
});

test('each way a shown window slips through is reported with its file and line', t => {
  const SLASH = 'unreadable in the call: a / that does not open a comment';
  const BREAK = 'unreadable in the call: a line break inside a string';
  const HTML = 'unreadable in the call: <!-- or -->';
  const cases = {
    'no-show.cjs': ['\nconst w = new BrowserWindow({ width: 1 });', 2, 'no top-level show: false'],
    'shown.cjs': ['const w = new BrowserWindow({ show: true });', 1, 'show is not the literal false'],
    'nested.cjs': ['const w = new BrowserWindow({ webPreferences: { show: false } });', 1, 'no top-level show: false'],
    'nested-later.cjs': ['const w = new BrowserWindow({ width: 1, webPreferences: { sandbox: true, show: false } });', 1, 'no top-level show: false'],
    'variable.cjs': ['const options = { show: false };\nconst w = new BrowserWindow(options);', 2, 'first argument is not an object literal'],
    'shorthand.cjs': ['const show = false;\nconst w = new BrowserWindow({ show });', 2, 'show is not the literal false'],
    'string-true.cjs': ['const src = `new BrowserWindow({ show: true })`;', 1, 'show is not the literal false'],
    'comment.cjs': ['// new BrowserWindow({ width: 2 })', 1, 'no top-level show: false'],
    'broken.cjs': ['const w = new BrowserWindow({ show: false, title: "x\n });', 1, 'could not read the file'],
    'marked.cjs': ['// electron-quiet-allowed\nconst ok = new BrowserWindow({ show: false });\nconst w = new BrowserWindow({ width: 1 });', 3, 'no top-level show: false'],
    'sub/electron-background.test.mjs': ['const w = new BrowserWindow({ show: true });', 1, 'show is not the literal false'],
    // the value Electron finally reads has to be the literal false
    'or-true.cjs': ['new BrowserWindow({ show: false || true });', 1, 'show is not the literal false'],
    'shown-later.cjs': ['new BrowserWindow({ show: false, width: 1,\n  show: true });', 1, 'show is not the literal false'],
    'ternary.cjs': ['new BrowserWindow({ show: false ? 0 : 1 });', 1, 'show is not the literal false'],
    'not-one.cjs': ['new BrowserWindow({ show: !1 });', 1, 'show is not the literal false'],
    'template-nested.cjs': ['const d = `x ${ new BrowserWindow({ show: true }) } y`;', 1, 'show is not the literal false'],
    'template-in-template.cjs': ["const d = `a ${ `b ${ 'new BrowserWindow({ show: true })' } c` } d`;", 1, 'show is not the literal false'],
    'spread-after.cjs': ['new BrowserWindow({ show: false, ...options });', 1, 'a spread after the last show: false can turn it back on'],
    'computed.cjs': ["new BrowserWindow({ show: false, ['show']: true });", 1, 'computed top-level key'],
    'getter.cjs': ['new BrowserWindow({ show: false, get show() { return true; } });', 1, 'show is an accessor or method'],
    'method.cjs': ['new BrowserWindow({ show: false, show() {} });', 1, 'show is an accessor or method'],
    'escaped-key.cjs': ["new BrowserWindow({ show: false, 'sh\\u006fw': true });", 1, 'unreadable top-level key'],
    'escaped-name.cjs': ['new BrowserWindow({ show: false, sh\\u006fw: true });', 1, 'unreadable in the call: a backslash outside a string'],
    // the first argument is the object literal itself and the call is read to its end
    'member.cjs': ['new BrowserWindow({ show: false }.options);', 1, 'first argument is not an object literal'],
    'spread-arg.cjs': ['new BrowserWindow(...[{ show: true }]);', 1, 'first argument is not an object literal'],
    'unclosed-template.cjs': ['const driver = `new BrowserWindow({ show: false }`;', 1, 'the call is not closed'],
    'unclosed-string.cjs': ["const driver = 'new BrowserWindow({ show: false }, extra';", 1, 'the call is not closed'],
    'unclosed-comment.cjs': ['// new BrowserWindow({ show: false,\n//   width: 1 })', 1, 'could not read the options object'],
    'unclosed-semicolon.cjs': ['new BrowserWindow({ show: false };', 1, 'the call is not closed'],
    'unclosed-eof.cjs': ['new BrowserWindow({ show: false }', 1, 'the call is not closed'],
    'no-call.cjs': ['const w = new BrowserWindow;', 1, 'unrecognized use of BrowserWindow'],
    // blanks between the tokens do not hide a construction
    'comment-between.cjs': ['new /* fixture */ BrowserWindow({ show: true });', 1, 'show is not the literal false'],
    'line-comment-between.cjs': ['new // fixture\n  BrowserWindow({ width: 1 });', 2, 'no top-level show: false'],
    'crlf-bad.cjs': ['const a = 1;\r\nconst w = new BrowserWindow({\r\n  width: 1,\r\n});\r\n', 2, 'no top-level show: false'],
    // the call's own text is never guessed at: a / that is no comment is reported, whatever stands before it
    'divide-after-inc.cjs': ['new BrowserWindow({ show: false, width: n++ / 2, show: true, height: n / 2 });', 1, SLASH],
    'divide-after-dec.cjs': ['new BrowserWindow({ show: false, width: n-- / 2, show: true, height: n / 2 });', 1, SLASH],
    'divide-after-paren.cjs': ['new BrowserWindow({ show: false, width: f(1) / 2, show: true, h: n / 2 });', 1, SLASH],
    'divide-after-bracket.cjs': ['new BrowserWindow({ show: false, width: a[0] / 2, show: true, h: n / 2 });', 1, SLASH],
    'divide-after-brace.cjs': ['new BrowserWindow({ show: false, width: {} / 2, show: true, h: n / 2 });', 1, SLASH],
    'regex-in-call.cjs': ['new BrowserWindow({ show: false, f() { return /x/; }, show: true });', 1, SLASH],
    'comment-closed-twice.cjs': ['new BrowserWindow({ show: false, /* a */ show: true */ 2 / 1 });', 1, SLASH],
    'own-template-divide.cjs': ['new BrowserWindow({ show: false, partition: `p-${ n / 2 }` });', 1, SLASH],
    // every line break ends a line comment, so whatever follows it is read
    'comment-ends-cr.cjs': ['new BrowserWindow({ show: false, // options\rshow: true\n});', 1, 'show is not the literal false'],
    'comment-ends-ls.cjs': ['new BrowserWindow({ show: false, // options\u2028show: true\n});', 1, 'show is not the literal false'],
    'comment-ends-ps.cjs': ['new BrowserWindow({ show: false, // options\u2029show: true\n});', 1, 'show is not the literal false'],
    'comment-ends-crlf.cjs': ['new BrowserWindow({ show: false, // options\r\nshow: true\n});', 1, 'show is not the literal false'],
    'comments-around.cjs': ['new BrowserWindow({ show: false /* x */ , /* y */ show: true /* z */ });', 1, 'show is not the literal false'],
    'line-comment-close.cjs': ['// */ new BrowserWindow({ show: true })', 1, 'show is not the literal false'],
    'empty-comment.cjs': ['/**/ new BrowserWindow({ show: true });', 1, 'show is not the literal false'],
    'line-number-cr.cjs': ['const a = 1;\rconst w = new BrowserWindow({ width: 1 });', 2, 'no top-level show: false'],
    'line-number-ls-ps.cjs': ['const a = 1;\u2028\u2029new BrowserWindow({ width: 1 });', 3, 'no top-level show: false'],
    'hashbang-bad.cjs': ["#!/usr/bin/env node --title='x\nnew BrowserWindow({ width: 1 });", 2, 'no top-level show: false'],
    'regex-after-keyword-bad.cjs': ['function f(s) { return /"/.test(s); }\nconst d = "new BrowserWindow({ show: true })";', 2, 'show is not the literal false'],
    // a line break inside one of the call's strings, escaped or not
    'string-continued.cjs': ["new BrowserWindow({ show: false, title: 'a\\\nb' });", 1, BREAK],
    'string-continued-crlf.cjs': ['new BrowserWindow({ show: false, title: "a\\\r\nb" });', 1, BREAK],
    'template-break.cjs': ['new BrowserWindow({ show: false, title: `a\nb` });', 1, BREAK],
    // HTML-like comments hide the rest of a line in a script
    'html-open.cjs': ['new BrowserWindow({ show: false, <!-- x\n show: true });', 1, HTML],
    'html-close.cjs': ['new BrowserWindow({ show: false,\n--> show: true\n});', 1, HTML],
    'html-open-outside.cjs': ['<!-- new BrowserWindow({ show: false,\n  width: 1 });', 1, 'could not read the options object'],
    'html-close-outside.cjs': ['x = 1;\n--> new BrowserWindow({ show: false,\n  width: 1 });', 2, 'could not read the options object'],
    // ${ } in the call: an outer template only splices ${JSON.stringify(...)}, and only below the top level
    'template-value.cjs': ['const d = `new BrowserWindow({ show: ${flag} })`;', 1, 'unreadable in the call: an outer ${ } at the top level of the options'],
    'outer-top-level.cjs': ['const d = `new BrowserWindow({ show: false, x: ${JSON.stringify(v)} })`;', 1, 'unreadable in the call: an outer ${ } at the top level of the options'],
    'outer-bare.cjs': ['const d = `new BrowserWindow({ show: false, webPreferences: { preload: ${preload} } })`;', 1, 'unreadable in the call: an outer ${ } other than ${JSON.stringify(...)}'],
    'outer-stringify-divide.cjs': ['const d = `new BrowserWindow({ show: false, w: { a: ${JSON.stringify(a / b)} } })`;', 1, SLASH],
    'outer-in-string.cjs': ['const d = "new BrowserWindow({ show: false, w: { a: ${JSON.stringify(1)} } })";', 1, 'unreadable in the call: a ${ that is not an interpolation'],
    'own-template-splice.cjs': ['new BrowserWindow({ show: false, partition: `p-${ ${x} }` });', 1, 'unreadable in the call: a ${ that is not an interpolation'],
    // any other mention of the name is reported instead of guessed at
    'alias.cjs': ['const { BrowserWindow } = require("electron");\nconst BW = BrowserWindow;\nnew BW({ show: true });', 2, 'unrecognized use of BrowserWindow'],
    'reflect.cjs': ['Reflect.construct(BrowserWindow, [{ show: true }]);', 1, 'unrecognized use of BrowserWindow'],
    'dotted.cjs': ['new electron.BrowserWindow({ show: true });', 1, 'unrecognized use of BrowserWindow'],
    'renamed.cjs': ["const { BrowserWindow: Win } = require('electron');", 1, 'unrecognized use of BrowserWindow'],
    'other-module.cjs': ["const { BrowserWindow } = require('./fake-electron');", 1, 'unrecognized use of BrowserWindow'],
    'prototype.cjs': ['BrowserWindow.prototype.show = function () {};', 1, 'unrecognized use of BrowserWindow'],
    'regex.cjs': ['const re = /new BrowserWindow\\(/;', 1, 'unrecognized use of BrowserWindow'],
    'html-between.cjs': ['new <!-- x\nBrowserWindow({ show: true });', 2, 'unrecognized use of BrowserWindow'],
    'escaped-class.cjs': ['new Browser\\u0057indow({ show: true });', 1, 'BrowserWindow spelled with escapes'],
    'escaped-string.cjs': ["new electron['Browser\\x57indow']({ show: true });", 1, 'BrowserWindow spelled with escapes'],
  };
  const dir = sample(t, Object.fromEntries(Object.entries(cases).map(([name, [text]]) => [name, text])));
  const { bad } = check(dir, new Map([['electron-background.test.mjs', 'top-level only']]));
  assert.deepEqual(bad.sort(), Object.entries(cases).map(([name, [, line, why]]) => `${name}:${line} ${why}`).sort());
});

test('the real backend utility stays alive with the quiet preload inherited', { skip: process.platform !== 'darwin', timeout: 30000 }, t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'quiet-backend-utility-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home'), userData = path.join(dir, 'user-data');
  for (const directory of [home, userData]) mkdirSync(directory);
  const root = fileURLToPath(new URL('../../../', import.meta.url));
  const driver = path.join(dir, 'driver.cjs'), launcher = testElectron();
  writeFileSync(driver, `const { app, utilityProcess } = require('electron');
const fs = require('node:fs'), path = require('node:path'), assert = require('node:assert/strict');
const root = ${JSON.stringify(root)}, userData = ${JSON.stringify(userData)};
app.setPath('home', ${JSON.stringify(home)}); app.setPath('userData', userData);
app.whenReady().then(async () => {
  const port = await require(path.join(root, 'desktop/main/findOpenPort'))();
  const configFile = path.join(userData, 'config.json'), agentsFile = path.join(userData, 'agents.json');
  require(path.join(root, 'desktop/main/writeAppConfig'))({ userData, configFile, tokenFile: path.join(userData, 'auth.json'), telegramFile: path.join(userData, 'telegram.json'), port });
  fs.writeFileSync(agentsFile, JSON.stringify({ workspaces: [{ id: 'quiet-backend', displayName: 'Quiet backend', workDir: process.env.HOME }], agents: [] }));
  const child = utilityProcess.fork(path.join(root, 'src/server.js'), [], {
    cwd: root, env: { ...process.env, MOUSECREW_CONFIG: configFile, MOUSECREW_AGENTS: agentsFile }, serviceName: 'quiet-backend-probe', stdio: 'pipe',
  });
  let exited = false, errors = '';
  child.stdout.on('data', () => {});
  child.stderr.on('data', chunk => { errors += chunk; });
  child.once('exit', () => { exited = true; });
  try {
    const deadline = Date.now() + 15000;
    let health;
    while (!health && Date.now() < deadline) {
      assert.equal(exited, false, 'Backend utility exited before healthy: ' + errors);
      try {
        const response = await fetch('http://127.0.0.1:' + port + '/healthz', { signal: AbortSignal.timeout(500) });
        if (response.ok) health = await response.json();
      } catch {}
      if (!health) await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(health && health.ok, 'Backend utility never became healthy: ' + errors);
    assert.equal(exited, false, errors);
    console.log('UTILITY_READY ' + JSON.stringify({ pid: child.pid, healthy: health.ok }));
  } finally { child.kill(); }
  app.quit();
}).catch(error => { console.error(error.stack); app.exit(1); });`);
  const result = spawnSync(launcher, [driver], {
    env: testElectronEnv({ home, claudeConfig: home, tmp: dir, searchPath: process.env.PATH }), encoding: 'utf8', timeout: 25000,
  });
  assert.equal(result.status, 0, String(result.error || '') + result.stdout + result.stderr);
  const line = result.stdout.split('\n').find(value => value.startsWith('UTILITY_READY '));
  assert.ok(line, result.stdout + result.stderr);
  const report = JSON.parse(line.slice('UTILITY_READY '.length));
  assert.equal(report.healthy, true);
  const pids = readFileSync(path.join(path.dirname(launcher), 'pids'), 'utf8').trim().split('\n').map(Number);
  assert.ok(pids.includes(report.pid), 'The quiet preload must record the backend utility pid too');
  console.log('BACKEND_UTILITY healthy=' + report.healthy + ' preloadRecorded=true');
});
