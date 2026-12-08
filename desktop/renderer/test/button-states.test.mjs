import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { buildSync, transformSync } from 'esbuild';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { testElectron, testElectronEnv } from './test-electron.mjs';

const require = createRequire(import.meta.url);
const { parse } = createRequire(import.meta.resolve('vite'))('postcss');
const source = fileURLToPath(new URL('../src/', import.meta.url));
const buttonStyles = ['button.css', 'icon-button.css'];
const cssSyntax = { 'css-syntax-error': 'error' };

function renderControl(Component, props, name) {
  const markup = renderToStaticMarkup(React.createElement(Component, { ...props, 'data-test-control': name }, '示例'));
  assert.match(markup, /^<button\b/, `${name} 没有渲染按钮`);
  for (const [key, value] of Object.entries(props)) {
    const attribute = key === 'variant' || key === 'size' ? `data-${key}` : key;
    assert.ok(markup.includes(`${attribute}="${value}"`), `${name} 没有渲染 ${attribute}`);
  }
  return markup;
}

function optionName(size, selected) {
  return `Button menu/${size} option aria-selected=${selected}`;
}

function renderMenuOptions(Button, size) {
  const options = [false, true].map(selected => renderControl(Button, { size, variant: 'menu', role: 'option', 'aria-selected': selected }, optionName(size, selected)));
  return `<div role="listbox" aria-label="示例选项">${options.join('')}</div>`;
}

function loadControls() {
  try {
    const { outputFiles } = buildSync({
      stdin: {
        contents: 'export { default as Button, buttonVariants, buttonSizes } from "./Button.jsx"; export { default as IconButton } from "./IconButton.jsx";',
        resolveDir: source,
      }, bundle: true, platform: 'node', format: 'cjs', outdir: 'button-states', write: false, external: ['react'], logOverride: cssSyntax, logLevel: 'silent',
    });
    const bundle = outputFiles.find(file => file.path.endsWith('.js'));
    const css = outputFiles.find(file => file.path.endsWith('.css'))?.text ?? '';
    const module = { exports: {} };
    runInNewContext(bundle.text, { module, exports: module.exports, require });
    const { Button, IconButton, buttonVariants, buttonSizes } = module.exports;
    for (const list of [buttonVariants, buttonSizes]) {
      assert.ok(Array.isArray(list) && list.length && new Set(list).size === list.length && list.every(value => typeof value === 'string' && /^[a-z][\w-]*$/.test(value)), '类型或尺寸无效');
    }
    const markup = buttonSizes.flatMap(size => [
      ...buttonVariants.flatMap(variant => [
        renderControl(Button, { size, variant }, `Button ${variant}/${size}`),
        ...(variant === 'menu' ? [renderMenuOptions(Button, size)] : []),
      ]),
      renderControl(IconButton, { size }, `IconButton ${size}`),
    ]).join('\n');
    return { markup, css, buttonSizes, buttonVariants };
  } catch (error) {
    const badStyle = error.errors?.find(item => item.id === 'css-syntax-error');
    if (badStyle) throw styleReadError(badStyle.location.file, error);
    throw Error(`按钮类型读坏：${error.message}`, { cause: error });
  }
}

function styleReadError(file, error) {
  return Error(`${path.basename(file)} 样式读坏：${error.message}`, { cause: error });
}

function readStyle(file) {
  try {
    const css = readFileSync(file, 'utf8');
    const ast = parse(css, { from: file });
    assert.ok(ast.nodes.some(node => node.type !== 'comment'), '样式为空');
    ast.walkDecls(declaration => assert.ok(declaration.value.trim(), `${declaration.prop} 没有值`));
    transformSync(css, { loader: 'css', sourcefile: file, logOverride: cssSyntax, logLevel: 'silent' });
    return css;
  } catch (error) {
    throw styleReadError(file, error);
  }
}

function browserDriver(config) {
  const fs = require('node:fs');
  const stage = message => fs.appendFileSync(config.log, message + '\n');
  const { app, BrowserWindow } = require('electron');
  stage('started');
  app.setPath('home', config.home);
  app.setPath('appData', config.appData);
  app.setPath('userData', config.userData);
  stage('paths ' + app.getPath('home') + ' / ' + app.getPath('appData') + ' / ' + app.getPath('userData'));
  app.whenReady().then(async () => {
    stage('ready');
    const window = new BrowserWindow({ show: false, webPreferences: { sandbox: true, backgroundThrottling: false } });
    stage('window-created');
    await window.loadFile(config.page);
    stage('page-loaded');
    const contents = window.webContents;
    const debug = contents.debugger;
    debug.attach('1.3');
    await debug.sendCommand('DOM.enable');
    await debug.sendCommand('CSS.enable');
    const { root } = await debug.sendCommand('DOM.getDocument');
    const { nodeIds } = await debug.sendCommand('DOM.querySelectorAll', { nodeId: root.nodeId, selector: '[data-test-control]' });
    if (!nodeIds.length) throw Error('按钮类型读坏：页面没有待检查的按钮');
    stage('controls-found');
    const snapshot = () => contents.executeJavaScript(`Array.from(document.querySelectorAll('[data-test-control]'), el => {
      const style = getComputedStyle(el);
      const visual = [style.background, style.color, style.border, style.boxShadow, style.outline, style.opacity, style.textDecoration, style.filter, style.transform, style.scale, style.translate, style.rotate, style.fontWeight];
      return [el.dataset.testControl, visual];
    })`);
    const force = async forcedPseudoClasses => {
      for (const nodeId of nodeIds) await debug.sendCommand('CSS.forcePseudoState', { nodeId, forcedPseudoClasses });
      return snapshot();
    };
    const rest = await snapshot();
    const hover = await force(['hover']);
    const active = await force(['hover', 'active']);
    stage('states-read');
    console.log(JSON.stringify({ rest, hover, active }));
    app.exit(0);
  }).catch(error => { stage('failed ' + String((error && error.stack) || error)); console.error(error); app.exit(1); });
}

function readBrowserStates(markup, styles) {
  const directory = mkdtempSync(path.join(tmpdir(), 'button-states-'));
  try {
    const home = path.join(directory, 'home');
    const userData = path.join(directory, 'user-data');
    const appData = path.join(directory, 'app-data');
    const driver = path.join(directory, 'driver.cjs');
    const html = path.join(directory, 'buttons.html');
    const log = path.join(directory, 'driver.log');
    mkdirSync(home);
    mkdirSync(appData);
    mkdirSync(userData);
    writeFileSync(html, `<!doctype html><meta charset="utf-8"><style>${styles.join('\n')}</style>${markup}`);
    writeFileSync(driver, `(${browserDriver.toString()})(${JSON.stringify({ page: html, log, home, userData, appData })});`);
    const stages = () => {
      try { return readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).join(' / ') || '一行没写'; } catch { return '一行没写'; }
    };
    let output;
    try {
      output = execFileSync(testElectron(), [driver], {
        env: testElectronEnv({ home, tmp: directory }), encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
    } catch (error) {
      throw Error(`按钮状态读不出来（驱动停在：${stages()}）`, { cause: error });
    }
    try {
      return JSON.parse(output);
    } catch (error) {
      throw Error(`按钮状态读坏：驱动停在 ${stages()}，输出 ${JSON.stringify(output).slice(0, 400)}`, { cause: error });
    }
  } finally {
    rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}

test('共用按钮各类型和尺寸有真正的悬停和按下样式', { timeout: 30000 }, () => {
  const theme = readStyle(path.join(source, 'theme.css'));
  buttonStyles.forEach(file => readStyle(path.join(source, file)));
  const { markup, css, buttonSizes, buttonVariants } = loadControls();
  const { rest, hover, active } = readBrowserStates(markup, [theme, css]);
  const missing = [];
  for (const [index, [name, style]] of rest.entries()) {
    const hovered = JSON.stringify(hover[index][1]);
    const pressed = JSON.stringify(active[index][1]);
    if (hovered === JSON.stringify(style)) missing.push(`${name} 缺悬停`);
    if (pressed === hovered) missing.push(`${name} 缺按下`);
  }
  assert.deepEqual(missing, [], missing.join('\n'));
  if (buttonVariants.includes('menu')) for (const size of buttonSizes) {
    for (const [state, samples] of Object.entries({ 静止: rest, 悬停: hover, 按下: active })) {
      const styles = new Map(samples);
      assert.notDeepEqual(styles.get(optionName(size, false)), styles.get(optionName(size, true)), `Button menu/${size} ${state}时丢失选中提示`);
    }
  }
});

test('样式丢失时明确报哪一份读坏', () => {
  assert.throws(() => readStyle(path.join(source, 'missing-button.css')), /missing-button.css 样式读坏/);
});

test('样式选择器写坏即点名拒绝，而不是等状态样式恰好消失', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'button-style-'));
  try {
    const file = path.join(dir, 'button.css');
    for (const selector of ['[data-variant==card]', ':is([data-variant = ], [data-variant=link])']) {
      writeFileSync(file, `button.ui-button${selector}{display:grid}`);
      assert.throws(() => readStyle(file), /button\.css 样式读坏/);
    }
    const valid = 'button.ui-button:is([data-variant = card], [data-variant=link]){display:grid}';
    writeFileSync(file, valid);
    assert.equal(readStyle(file), valid);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
