const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const { builtinModules } = require('node:module');
const { loadServerProcess, child: fakeChild } = require('./server-process-fixture.cjs');
const vm = require('node:vm');

const REPOSITORY_ROOT = path.join(__dirname, '..');
const FIXTURES = path.join(__dirname, 'fixtures', 'desktop-architecture');
const BUILT_INS = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

function sourceFiles(directory) {
  if (!fs.existsSync(directory)) return [];
  const found = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const target = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...sourceFiles(target));
    else if (/\.(?:c|m)?[jt]sx?$/.test(entry.name)) found.push(target);
  }
  return found;
}

// 判的是 JS 真拿到的那个说明符，不是源码原文：源码里 `'\.\/close-button\.css'` 当字符串读出来的值是
// `./close-button.css`（一条相对路径，测试里断言构建产物用的），而一条真的 Windows 绝对路径导入，
// 源码里必然写成 `'\\outside\\runtime.cjs'`，值是 `\outside\runtime.cjs`。所以取到引号之间的原文以后，
// 按 JS 自己解字符串字面量的规则求值——`\\`、`\xHH`、`\uHHHH`、`\u{…}`、单字符转义、反斜杠接换行都算进去——
// 再交给后面的判法；绝对路径的判法（`local`、`resolvesInside`）一个字都不用收窄。
// 抓出来的原文里不含引号（pattern 是 `([^'"]+)`），包回同一种引号只能是一个字符串字面量；求值报错说明
// 原文本来就不是合法字符串字面量（比如落在正则里的半截），那用原文，等同 main 的行为。
function unescapeSpecifier(raw, quote = "'") {
  try {
    return vm.runInThisContext(`${quote}${raw}${quote}`);
  } catch {
    return raw;
  }
}

function dependencies(file) {
  const source = fs.readFileSync(file, 'utf8');
  const found = [];
  const patterns = [
    /\brequire\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
    /\bimport\s+(?:[^'";]+?\s+from\s+)?(['"])([^'"]+)\1/g,
    /\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g,
    /\bexport\s+(?:type\s+)?(?:\*\s*(?:as\s+[A-Za-z_$][\w$]*\s*)?|\{[^}]*\}\s*)from\s*(['"])([^'"]+)\1/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) found.push(unescapeSpecifier(match[2], match[1]));
  }
  return found;
}

function resolvesInside(file, specifier, directory) {
  if (!specifier.startsWith('.') && !path.isAbsolute(specifier)) return false;
  const target = path.isAbsolute(specifier) ? specifier : path.resolve(path.dirname(file), specifier);
  const relative = path.relative(directory, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function sourceTarget(file, specifier, files) {
  if (!specifier.startsWith('.')) return null;
  const target = path.resolve(path.dirname(file), specifier);
  const candidates = path.extname(target)
    ? [target]
    : [target + '.js', target + '.ts', path.join(target, 'index.js'), path.join(target, 'index.ts')];
  return candidates.find((candidate) => files.has(candidate)) || null;
}

function mainCycleErrors(main, root) {
  const files = new Set(sourceFiles(main));
  const graph = new Map([...files].map((file) => [
    file,
    dependencies(file).map((specifier) => sourceTarget(file, specifier, files)).filter(Boolean),
  ]));
  const active = [];
  const activeSet = new Set();
  const visited = new Set();
  const errors = [];

  function visit(file) {
    if (activeSet.has(file)) {
      const start = active.indexOf(file);
      const cycle = [...active.slice(start), file]
        .map((entry) => path.relative(root, entry).split(path.sep).join('/'));
      errors.push(`desktop/main dependency cycle: ${cycle.join(' -> ')}`);
      return;
    }
    if (visited.has(file)) return;
    visited.add(file);
    active.push(file);
    activeSet.add(file);
    for (const dependency of graph.get(file)) visit(dependency);
    active.pop();
    activeSet.delete(file);
  }

  for (const file of files) visit(file);
  return errors;
}

function withoutComments(source) {
  let result = '';
  let quote = null;
  let lineComment = false;
  let blockComment = false;

  for (let index = 0; index < source.length; index += 1) {
    const current = source[index];
    const next = source[index + 1];
    if (lineComment) {
      if (current === '\n') {
        lineComment = false;
        result += current;
      } else {
        result += ' ';
      }
      continue;
    }
    if (blockComment) {
      if (current === '*' && next === '/') {
        result += '  ';
        index += 1;
        blockComment = false;
      } else {
        result += current === '\n' ? '\n' : ' ';
      }
      continue;
    }
    if (quote) {
      result += current;
      if (current === '\\') {
        result += next || '';
        index += 1;
      } else if (current === quote) {
        quote = null;
      }
      continue;
    }
    if (current === '/' && next === '/') {
      result += '  ';
      index += 1;
      lineComment = true;
    } else if (current === '/' && next === '*') {
      result += '  ';
      index += 1;
      blockComment = true;
    } else {
      result += current;
      if (current === "'" || current === '"' || current === '`') quote = current;
    }
  }
  return result;
}

function topLevelParts(source) {
  const parts = [];
  const depths = { '(': 0, '[': 0, '{': 0 };
  const closing = { ')': '(', ']': '[', '}': '{' };
  let quote = null;
  let start = 0;

  for (let index = 0; index < source.length; index += 1) {
    const current = source[index];
    if (quote) {
      if (current === '\\') index += 1;
      else if (current === quote) quote = null;
      continue;
    }
    if (current === "'" || current === '"' || current === '`') {
      quote = current;
      continue;
    }
    if (Object.hasOwn(depths, current)) depths[current] += 1;
    else if (Object.hasOwn(closing, current)) depths[closing[current]] -= 1;
    else if (current === ',' && Object.values(depths).every((depth) => depth === 0)) {
      parts.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(source.slice(start).trim());
  return parts.filter(Boolean);
}

function statementBody(source, start) {
  const depths = { '(': 0, '[': 0, '{': 0 };
  const closing = { ')': '(', ']': '[', '}': '{' };
  let quote = null;
  for (let index = start; index < source.length; index += 1) {
    const current = source[index];
    if (quote) {
      if (current === '\\') index += 1;
      else if (current === quote) quote = null;
      continue;
    }
    if (current === "'" || current === '"' || current === '`') quote = current;
    else if (Object.hasOwn(depths, current)) depths[current] += 1;
    else if (Object.hasOwn(closing, current)) depths[closing[current]] -= 1;
    else if (current === ';' && Object.values(depths).every((depth) => depth === 0)) {
      return source.slice(start, index);
    }
  }
  return source.slice(start);
}

function exportedNames(file) {
  const source = withoutComments(fs.readFileSync(file, 'utf8'));
  const names = [];
  for (const match of source.matchAll(/\b(?:module\.)?exports\.([A-Za-z_$][\w$]*)\s*=/g)) {
    names.push(match[1]);
  }
  for (const match of source.matchAll(/\bmodule\.exports\s*=\s*(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/g)) {
    names.push(match[1]);
  }
  for (const match of source.matchAll(/\bmodule\.exports\s*=\s*([A-Za-z_$][\w$]*)\s*;/g)) {
    if (match[1] !== 'function' && match[1] !== 'class') names.push(match[1]);
  }
  for (const match of source.matchAll(/\bmodule\.exports\s*=\s*\{([^}]*)\}/g)) {
    for (const property of match[1].split(',').map((part) => part.trim()).filter(Boolean)) {
      names.push(property.split(/[:(]/, 1)[0].trim());
    }
  }
  for (const match of source.matchAll(/\bexport\s+default\s+(?:(?:async\s+)?(?:function|class)\s+)?([A-Za-z_$][\w$]*)/g)) {
    names.push(match[1]);
  }
  for (const match of source.matchAll(/\bexport\s+(?:async\s+)?(?:function|class)\s+([A-Za-z_$][\w$]*)/g)) {
    names.push(match[1]);
  }
  for (const match of source.matchAll(/\bexport\s+(?:const|let|var)\s+/g)) {
    const declarations = topLevelParts(statementBody(source, match.index + match[0].length));
    for (const declaration of declarations) {
      const name = declaration.match(/^([A-Za-z_$][\w$]*)/);
      if (name) names.push(name[1]);
      else names.push('*', '*');
    }
  }
  for (const match of source.matchAll(/\bexport\s*\{([^}]*)\}/g)) {
    for (const item of topLevelParts(match[1])) {
      names.push(item.split(/\s+as\s+/).at(-1));
    }
  }
  for (const match of source.matchAll(/\bexport\s*\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\b/g)) {
    names.push(match[1]);
  }
  if (/\bexport\s*\*(?!\s+as\b)/.test(source)) names.push('*', '*');
  return names;
}

function mainExportErrors(main, root) {
  const errors = [];
  for (const file of sourceFiles(main)) {
    const expected = path.basename(file, path.extname(file));
    const names = exportedNames(file);
    if (expected === 'index') {
      if (names.length > 0) errors.push(`${path.relative(root, file)} must not export ${names.join(', ')}`);
    } else if (names.length !== 1 || names[0] !== expected) {
      errors.push(`${path.relative(root, file)} must export only ${expected}; found ${names.join(', ') || 'none'}`);
    }
  }
  return errors;
}

function validateArchitecture(root) {
  const errors = [];
  const desktop = path.join(root, 'desktop');
  const main = path.join(desktop, 'main');
  const preload = path.join(desktop, 'preload');
  const renderer = path.join(desktop, 'renderer');
  const imports = path.join(root, 'kit', 'import');
  const privateFiles = path.join(root, 'kit', 'core', 'private-file');
  const tailnet = path.join(root, 'kit', 'core', 'tailnet');
  const startup = path.join(root, 'kit', 'core', 'startup');
  const runCommand = path.join(root, 'kit', 'core', 'command', 'runCommand');
  const memoryMove = ['MemoryMoveTransfer', 'memoryMoveReason'].flatMap(name => {
    const file = path.join(root, 'kit', 'core', 'memory', name);
    return [file, file + '.js'];
  });
  const avatarPng = path.join(root, 'kit', 'avatarPng');
  const profile = path.join(root, 'kit', 'profile');
  const launchOptions = path.join(root, 'kit', 'launch-options.mjs');
  const sharedTestHelpers = ['permission-fixture.js', 'shell-quote.js'].map(name => path.join(root, 'test', name));
  // kit/acp-providers.mjs is the per-family fact table launch-options reads; both stay
  // free of every other import (test/acp-provider-names-gate scans the family names).
  const acpProviders = path.join(root, 'kit', 'acp-providers.mjs');
  if (fs.existsSync(launchOptions) && dependencies(launchOptions)
      .some((specifier) => path.resolve(path.dirname(launchOptions), specifier) !== acpProviders)) {
    errors.push('kit/launch-options.mjs must remain dependency-free');
  }
  if (fs.existsSync(acpProviders) && dependencies(acpProviders).length) {
    errors.push('kit/acp-providers.mjs must remain dependency-free');
  }
  const replyBlocks = path.join(root, 'kit', 'reply-blocks.mjs');
  if (fs.existsSync(replyBlocks) && dependencies(replyBlocks).length) {
    errors.push('kit/reply-blocks.mjs must remain dependency-free');
  }

  for (const file of sourceFiles(main)) {
    for (const specifier of dependencies(file)) {
      if (specifier === 'electron' || specifier === '@earendil-works/pi-coding-agent'
          || specifier === 'electron-updater'
          || specifier === 'node-pty'
          || specifier === 'node-pty/package.json'
          || BUILT_INS.has(specifier)
          || resolvesInside(file, specifier, main) || resolvesInside(file, specifier, imports)
          || resolvesInside(file, specifier, privateFiles)
          || resolvesInside(file, specifier, tailnet)
          || resolvesInside(file, specifier, startup)
          || path.resolve(path.dirname(file), specifier) === runCommand
          || memoryMove.includes(path.resolve(path.dirname(file), specifier))
          || path.resolve(path.dirname(file), specifier) === avatarPng
          || path.resolve(path.dirname(file), specifier) === profile
          || path.resolve(path.dirname(file), specifier) === launchOptions) continue;
      errors.push(`desktop/main may not import ${specifier}`);
    }
  }
  errors.push(...mainCycleErrors(main, root));
  errors.push(...mainExportErrors(main, root));

  for (const file of sourceFiles(preload)) {
    for (const specifier of dependencies(file)) {
      if (specifier !== 'electron') errors.push(`desktop/preload may not import ${specifier}`);
    }
  }

  for (const file of sourceFiles(renderer)) {
    for (const specifier of dependencies(file)) {
      if (file.startsWith(path.join(renderer, 'src') + path.sep) && (BUILT_INS.has(specifier) || specifier === 'electron')) {
        errors.push(`desktop/renderer runtime may not import ${specifier}`);
      }
      const local = specifier.startsWith('.') || path.isAbsolute(specifier) || specifier.startsWith('file:');
      // A renderer test may use the helpers the root tests share, so both sides run one copy:
      // the permission fixture (it denies reads on Windows, which chmod cannot) and shellQuote
      // (the quoting the shell-quote gate accepts). Those files only, reached from
      // desktop/renderer/test only — the runtime and every other renderer file stay inside
      // desktop/renderer.
      const resolved = path.resolve(path.dirname(file), specifier);
      const testOnlyHelper = file.startsWith(path.join(renderer, 'test') + path.sep) && sharedTestHelpers.includes(resolved);
      if (local && !resolvesInside(file, specifier, renderer) && !testOnlyHelper
          && resolved !== launchOptions && resolved !== acpProviders && resolved !== replyBlocks
          && resolved !== path.join(root, 'kit', 'default-profile-name.json')) {
        errors.push(`desktop/renderer may not import ${specifier}`);
      }
    }
  }

  for (const directory of [path.join(root, 'src'), path.join(root, 'kit')]) {
    for (const file of sourceFiles(directory)) {
      for (const specifier of dependencies(file)) {
        if (resolvesInside(file, specifier, desktop)) {
          errors.push(`${path.relative(root, file).split(path.sep).join('/')} may not import ${specifier}`);
        }
      }
    }
  }
  return errors;
}

test('desktop dependencies follow the four process boundaries', () => {
  assert.deepEqual(validateArchitecture(REPOSITORY_ROOT), []);
});

test('desktop health deadline aborts a request that never responds', async (t) => {
  let now = 0;
  let deadlineCallback;
  let requestSignal;
  let acceptRequest;
  const requestAccepted = new Promise((resolve) => { acceptRequest = resolve; });
  const hangingServer = http.createServer(() => acceptRequest());
  await new Promise((resolve) => hangingServer.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    hangingServer.closeAllConnections();
    return new Promise((resolve) => hangingServer.close(resolve));
  });
  const state = loadServerProcess({
    performanceImpl: { now: () => now },
    fetchImpl: (url, { signal }) => {
      requestSignal = signal;
      return fetch(url, { signal });
    },
    clearTimer() {},
    setTimer: (callback, delay) => {
      assert.equal(delay, state.BackendStartup.MAX_WAIT_MS);
      deadlineCallback = callback;
      return callback;
    },
  });
  const server = new state.ServerProcess({ attachWindow() {}, detachWindow() {} });
  const child = fakeChild(4242);
  child.kills = 0;
  child.kill = () => { child.kills += 1; };
  server.port = hangingServer.address().port;
  server.process = child;

  const waiting = server.waitForHealth(child);
  await requestAccepted;
  assert.equal(requestSignal.aborted, false);
  assert.equal(child.kills, 0);

  now = state.BackendStartup.MAX_WAIT_MS;
  deadlineCallback();
  await waiting;
  assert.equal(requestSignal.aborted, true);
  assert.equal(child.kills, 1);
});

test('desktop main dependencies stay acyclic', () => {
  const errors = validateArchitecture(path.join(FIXTURES, 'main-cycle'));
  assert.match(errors.join('\n'), /desktop\/main dependency cycle/);
});

test('desktop main files expose one matching export', () => {
  const errors = validateArchitecture(path.join(FIXTURES, 'main-multiple-exports'));
  assert.match(errors.join('\n'), /bad\.js must export only bad; found first, second/);
});

test('desktop main files count every binding in one export declaration', () => {
  const errors = validateArchitecture(path.join(FIXTURES, 'main-multiple-declaration'));
  assert.match(errors.join('\n'), /one\.mjs must export only one; found one, two/);
});

test('desktop main files reject export-star when the names cannot be counted locally', () => {
  const errors = validateArchitecture(path.join(FIXTURES, 'main-star-reexport'));
  assert.match(errors.join('\n'), /one\.mjs must export only one; found one, \*, \*/);
});

test('desktop main shares only the two memory move protocol leaves', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-move-architecture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const main = path.join(root, 'desktop', 'main');
  fs.mkdirSync(main, { recursive: true });
  for (const [specifier, allowed] of [
    ['../../kit/core/memory/MemoryMoveTransfer', true],
    ['../../kit/core/memory/MemoryMoveTransfer.js', true],
    ['../../kit/core/memory/memoryMoveReason', true],
    ['../../kit/core/memory/memoryMoveReason.js', true],
    ['../../kit/core/memory/contentHash', false],
    ['../../kit/core/memory/MemoryMoveTransfer/other', false],
  ]) {
    fs.writeFileSync(path.join(main, 'memory.js'), `require(${JSON.stringify(specifier)});\nfunction memory() {}\nmodule.exports = memory;\n`);
    const errors = validateArchitecture(root);
    if (allowed) assert.deepEqual(errors, [], specifier);
    else assert.match(errors.join('\n'), /desktop\/main may not import/, specifier);
  }
});

for (const [fixture, expected] of [
  ['main-to-src', /desktop\/main may not import/],
  ['preload-to-node', /desktop\/preload may not import/],
  ['renderer-to-kit', /desktop\/renderer may not import/],
  ['renderer-to-main', /desktop\/renderer may not import/],
  ['renderer-to-preload', /desktop\/renderer may not import/],
  ['renderer-src-to-permission-fixture', /desktop\/renderer may not import/],  ['host-to-desktop', /src\/bad\.js may not import/],
  ['host-reexport-desktop', /src\/bad\.mjs may not import/],
]) {
  test(`desktop dependency guard rejects ${fixture}`, () => {
    assert.match(validateArchitecture(path.join(FIXTURES, fixture)).join('\n'), expected);
  });
}

test('desktop renderer loading keeps production strict and scopes Vite CSP to its origin', () => {
  const source = fs.readFileSync(path.join(REPOSITORY_ROOT, 'desktop', 'main', 'createMainWindow.js'), 'utf8');
  const load = (platform, env, isPackaged = false) => {
    let instance;
    class Window {
      constructor(options) {
        instance = this; this.options = options;
        this.webContents = { id: 7, session: { async clearCache() {}, webRequest: { onHeadersReceived: fn => { this.headers = fn; } } }, setWindowOpenHandler() {}, once() {}, on() {} };
      }
      on() {}
      getBounds() { return { x: 0, y: 0, width: 1280, height: 745 }; }
      getContentBounds() { return this.getBounds(); }
      loadURL(url) { this.url = url; }
      loadFile(file) { this.file = file; }
    }
    const context = { URL, process: { env, platform }, __dirname: path.join(REPOSITORY_ROOT, 'desktop', 'main'), module: { exports: {} }, require: name => name === 'electron' ? { app: { isPackaged, on() {}, removeListener() {} }, BrowserWindow: Window, screen: { getAllDisplays: () => [], getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 745 } }) } } : name.startsWith('.') ? require(path.join(REPOSITORY_ROOT, 'desktop', 'main', name)) : require(name) };
    vm.runInNewContext(source, context);
    context.module.exports({ port: 12345, onLoaded() {}, onClosed() {}, beforeReload() {}, isStopping: () => false });
    instance.headers({ responseHeaders: {}, url: 'file:///app/index.html', webContentsId: 7, method: 'GET' }, result => { instance.csp = result.responseHeaders['Content-Security-Policy'][0]; });
    return instance;
  };
  const production = load('darwin', {});
  for (const platform of ['darwin', 'linux', 'win32']) {
    const window = load(platform, {});
    assert.equal(window.options.titleBarStyle, platform === 'darwin' ? 'hiddenInset' : undefined);
    if (platform === 'darwin') {
      assert.equal(window.options.trafficLightPosition.x, 14);
      assert.equal(window.options.trafficLightPosition.y, 15);
    } else {
      assert.equal(window.options.trafficLightPosition, undefined);
    }
    assert.equal(window.options.frame, undefined, 'native window controls are not replaced');
    assert.equal(window.options.autoHideMenuBar, platform === 'darwin' ? undefined : true, 'the menu bar starts hidden where it hangs off the window');
  }
  assert.equal(production.file, path.join(REPOSITORY_ROOT, 'desktop', 'renderer', 'dist', 'index.html'));
  assert.equal(production.url, undefined);
  const normalized = window => window.csp.replace(/style-src 'self' 'nonce-[A-Za-z0-9+/=]+';/, "style-src 'self';");
  assert.equal(normalized(production), "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob: data:; connect-src http://127.0.0.1:* ws://127.0.0.1:*; frame-src http://127.0.0.1:*");
  const nonce = production.csp.match(/style-src 'self' 'nonce-([A-Za-z0-9+/=]+)';/)?.[1];
  assert.ok(nonce);
  assert.ok(Buffer.from(nonce, 'base64').length >= 16);
  assert.deepEqual(Array.from(production.options.webPreferences.additionalArguments), [`--mousecrew-style-nonce=${nonce}`]);
  assert.notEqual(load('darwin', {}).csp, production.csp);
  assert.doesNotMatch(production.csp.replace(/(http|ws):\/\/127\.0\.0\.1:\*/g, ''), /unsafe-inline|unsafe-eval|sha256|sha384|sha512|\*/);
  assert.equal(production.options.webPreferences.sandbox, true);
  assert.equal(production.options.webPreferences.nodeIntegration, false);
  assert.equal(production.options.webPreferences.contextIsolation, true);
  const dev = load('darwin', { MOUSECREW_RENDERER_URL: 'http://127.0.0.1:5173' });
  assert.equal(dev.url, 'http://127.0.0.1:5173/');
  assert.match(dev.csp, /connect-src http:\/\/127\.0\.0\.1:\* ws:\/\/127\.0\.0\.1:\* http:\/\/127\.0\.0\.1:5173 ws:\/\/127\.0\.0\.1:5173; frame-src http:\/\/127\.0\.0\.1:\*$/);
  assert.match(dev.csp, /nonce-mousecrew-dev-style/);
  assert.match(dev.csp, /img-src 'self' blob: data:/);
  assert.doesNotMatch(dev.csp.replace(/(http|ws):\/\/127\.0\.0\.1:\*/g, ''), /unsafe-inline|unsafe-eval|\*/);
  const headers = (window, url, method = 'GET', webContentsId = 7) => {
    let result;
    window.headers({ responseHeaders: {}, url, method, webContentsId }, value => { result = value; });
    return result;
  };
  const cors = headers(dev, 'http://127.0.0.1:12345/api/agents/status', 'OPTIONS');
  assert.equal(cors.statusLine, 'HTTP/1.1 204 No Content');
  assert.equal(cors.responseHeaders['Access-Control-Allow-Origin'][0], 'http://127.0.0.1:5173');
  assert.equal(cors.responseHeaders['Access-Control-Allow-Headers'][0], 'Authorization, Content-Type');
  const allowedMethods = new Set(cors.responseHeaders['Access-Control-Allow-Methods'][0].split(/,\s*/));
  const routedMethods = new Set(sourceFiles(path.join(REPOSITORY_ROOT, 'src', 'routes')).flatMap(file =>
    [...fs.readFileSync(file, 'utf8').matchAll(/\brouter\.([a-z]+)\s*\(/g)]
      .map(match => match[1].toUpperCase()).filter(method => method !== 'USE')));
  assert.deepEqual([...routedMethods].filter(method => !allowedMethods.has(method)), []);
  assert.equal(headers(dev, 'http://127.0.0.1:12346/api/status', 'OPTIONS')
    .responseHeaders['Access-Control-Allow-Origin'][0], 'http://127.0.0.1:5173');
  const packaged = load('darwin', { MOUSECREW_RENDERER_URL: 'http://127.0.0.1:5173' }, true);
  assert.equal(packaged.url, undefined);
  assert.equal(normalized(packaged), normalized(production));
  assert.notEqual(packaged.csp, production.csp);
  for (const window of [production, packaged]) {
    assert.equal(Object.keys(headers(window, 'http://127.0.0.1:12345/api/status', 'OPTIONS').responseHeaders).some(key => key.startsWith('Access-Control-')), false);
  }
  for (const url of ['http://127.0.0.1:12345/healthz', 'http://localhost:12345/api/status', 'https://example.com/api/status']) {
    assert.equal(headers(dev, url, 'OPTIONS').responseHeaders['Access-Control-Allow-Origin'], undefined);
  }
  assert.equal(headers(dev, 'http://127.0.0.1:12345/api/status', 'OPTIONS', 8).responseHeaders['Access-Control-Allow-Origin'], undefined);
  assert.equal(headers(dev, 'http://127.0.0.1:12345/api/status').statusLine, undefined);
  for (const url of ['file:///tmp/page.html', 'http://user:secret@127.0.0.1:5173']) assert.throws(() => load('darwin', { MOUSECREW_RENDERER_URL: url }), /HTTP\(S\).*without credentials/);
});
