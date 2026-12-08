const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const PackageApp = require('./package-app.cjs');
const { recallCommand } = require('./package-fake-model.cjs');

async function capture(app, name) {
  const image = await app.renderer.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  fs.writeFileSync(path.join(app.evidence, `${name}.png`), Buffer.from(image.data, 'base64'), { flag: 'wx', mode: 0o600 });
}

async function selectWindow(app, id) {
  const selector = `[data-window="${id}"]`;
  await PackageApp.until(() => app.renderer.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), 'factory window appears in the real sidebar', 15_000);
  await app.renderer.evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); true`);
  await PackageApp.until(() => app.renderer.evaluate(`document.querySelector(${JSON.stringify(selector)}).classList.contains('selected')`), 'factory window is selected', 10_000);
}

async function approveRecall(app, nonce, answered) {
  const pending = await app.renderer.evaluate(`(() => {
    const card = document.querySelector('[data-approval-pending]');
    const button = card && [...card.querySelectorAll('.approval-actions button')].find(node => node.textContent === '允许' && !node.disabled);
    return button && { id: card.dataset.approval, request: JSON.parse(card.querySelector('pre').textContent) };
  })()`);
  if (!pending || answered.has(pending.id)) return;
  assert.equal(pending.request.tool, 'bash');
  const input = JSON.parse(pending.request.input);
  assert.equal(input.command, recallCommand(nonce), 'Do not approve an unrelated command.');
  answered.add(pending.id);
  await app.renderer.evaluate(`(() => { const card = document.querySelector('[data-approval="' + ${JSON.stringify(pending.id)} + '"]');
    [...card.querySelectorAll('.approval-actions button')].find(node => node.textContent === '允许').click(); return true; })()`);
}

async function markdown(app, id) {
  await selectWindow(app, id);
  await PackageApp.until(() => app.renderer.evaluate(`Boolean([...document.querySelectorAll('[data-message-file]')].find(node => node.textContent === 'package-proof.md'))`), 'real Pi reply has a file link', 15_000);
  await app.renderer.evaluate(`([...document.querySelectorAll('[data-message-file]')].find(node => node.textContent === 'package-proof.md')).click(); true`);
  await PackageApp.until(() => app.renderer.evaluate(`Boolean(document.querySelector('.file-preview-mode'))`), 'existing file preview loads Markdown', 15_000);
  await app.renderer.evaluate(`(() => { const button = document.querySelector('.file-preview-mode'); if (button.getAttribute('aria-pressed') === 'true') button.click(); return true; })()`);
  const rendered = await PackageApp.until(() => app.renderer.evaluate(`(() => {
    const diagram = document.querySelector('svg[aria-label="Mermaid 图"]');
    const table = document.querySelector('.document-markdown table');
    const icon = document.querySelector('[aria-label="全局设置"] svg');
    return diagram && table && icon && { diagram: diagram.textContent, table: table.textContent, iconVisible: icon.getBoundingClientRect().width > 0, errors: [...document.querySelectorAll('.diagram-error')].map(node => node.textContent) };
  })()`), 'bundled marked, Mermaid and Phosphor render in the official App', 30_000);
  assert.equal(rendered.iconVisible, true);
  assert.deepEqual(rendered.errors, []);
  assert.ok(rendered.diagram.includes('Bundled Pi'));
  app.save('markdown-rendered.json', rendered);
  await app.renderer.evaluate(`document.querySelector('svg[aria-label="Mermaid 图"]').scrollIntoView({ block: 'center' }); true`);
  await capture(app, 'markdown');
}

async function closeFile(app, name) {
  const selector = `[aria-label="关闭 ${name}"]`;
  await app.renderer.evaluate(`document.querySelector(${JSON.stringify(selector)}).click(); true`);
  await PackageApp.until(() => app.renderer.evaluate(`!document.querySelector(${JSON.stringify(selector)})`), `${name} tab is closed`, 10_000);
}

async function terminal(app) {
  await app.renderer.evaluate(`(() => { window.__packageTerminal = { output: '', id: null }; window.mousecrew.onTerminalEvent(event => {
    if (event.type === 'data') { window.__packageTerminal.output += event.data; window.__packageTerminal.id = event.id; }
  }); document.querySelector('[aria-label="连接菜单"]').click(); return true; })()`);
  await PackageApp.until(() => app.renderer.evaluate(`Boolean(document.querySelector('[data-connection-device="local"] .connection-device-name'))`), 'own local device menu', 10_000);
  await app.renderer.evaluate(`document.querySelector('[data-connection-device="local"] .connection-device-name').click(); true`);
  await PackageApp.until(() => app.renderer.evaluate(`Boolean([...document.querySelectorAll('.device-backend-actions button')].find(node => node.textContent === '终端' && !node.disabled))`), 'existing device terminal action', 15_000);
  await app.renderer.evaluate(`[...document.querySelectorAll('.device-backend-actions button')].find(node => node.textContent === '终端').click(); true`);
  const id = await PackageApp.until(() => app.renderer.evaluate('window.__packageTerminal.id'), 'real node-pty terminal starts', 15_000);
  const nonce = `PACKAGECHECK_TERMINAL_${randomUUID()}`;
  const command = `printf 'PACKAGECHECK_TERMINAL_HOME=%s\\n' "$HOME"; printf '${nonce}\\n'\n`;
  await app.renderer.evaluate(`window.mousecrew.writeTerminal(${JSON.stringify(id)}, ${JSON.stringify(command)})`);
  const output = await PackageApp.until(() => app.renderer.evaluate('window.__packageTerminal.output').then(value => {
    const home = value.match(/(?:^|\r?\n)PACKAGECHECK_TERMINAL_HOME=([^\r\n]+)\r?\n/);
    if (!home || !new RegExp(`(?:^|\\r?\\n)${nonce}\\r?\\n`).test(value)) return null;
    assert.equal(fs.realpathSync(home[1]), app.home);
    return value;
  }), 'real terminal returns this run nonce and fake HOME', 15_000);
  await PackageApp.until(() => app.renderer.evaluate('Boolean(document.querySelector(".xterm-screen"))'), 'real xterm screen mounts', 10_000);
  app.save('terminal.json', { id, nonce, output });
  await capture(app, 'terminal');
  await app.renderer.evaluate('document.querySelector(".terminal-close").click(); true');
  await PackageApp.until(() => app.renderer.evaluate('!document.querySelector(".xterm-screen")'), 'own terminal closes through the product', 10_000);
}

async function version(app, expected) {
  await app.renderer.evaluate('document.querySelector("[aria-label=全局设置]").click(); true');
  const visible = await PackageApp.until(() => app.renderer.evaluate(`(() => {
    const row = [...document.querySelectorAll('.settings-note')].find(node => node.textContent.trim().startsWith(${JSON.stringify(`版本 ${expected}`)}) && node.querySelector('button'));
    if (!row) return null;
    row.scrollIntoView({ block: 'center' });
    return row.innerText;
  })()`), 'existing global settings shows the backend version and the update button', 20_000);
  app.save('settings-version.json', { version: expected, visible });
  await capture(app, 'settings-version');
}

function consoleReport(app) {
  const serialized = JSON.stringify(app.renderer.messages, null, 2).replaceAll(app.token, '[local-token-omitted]');
  fs.writeFileSync(path.join(app.evidence, 'console.json'), `${serialized}\n`, { flag: 'wx', mode: 0o600 });
  const errors = app.renderer.messages.filter(message => message.method === 'Runtime.exceptionThrown'
    || (message.method === 'Log.entryAdded' && message.params.entry.level === 'error')
    || (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error'));
  return errors.map(message => {
    const params = message.params;
    let type, text;
    if (message.method === 'Log.entryAdded') {
      type = `${message.method}:${params.entry.source}:${params.entry.level}`;
      text = params.entry.text;
    } else if (message.method === 'Runtime.consoleAPICalled') {
      type = `${message.method}:${params.type}`;
      text = params.args.map(arg => arg.value !== undefined ? JSON.stringify(arg.value) : arg.unserializableValue ?? arg.description ?? arg.type).join(' ');
    } else {
      const details = params.exceptionDetails;
      type = `${message.method}:${details.exception?.className ?? ''}`;
      text = `${details.text} ${details.exception?.description?.split('\n')[0] ?? ''}`;
    }
    return { type, text: text.replace(/nonce-[A-Za-z0-9+/=.-]+/g, 'nonce-[omitted]').replace(/\b\d+(?:\.\d+)?\b/g, '[number]') };
  }).sort((a, b) => a.type.localeCompare(b.type) || a.text.localeCompare(b.text));
}

function compareConsole(source, packaged) {
  assert.deepEqual(packaged, source, 'The official renderer Console differs from source; both complete event logs are retained.');
  return { sourceErrors: source.length, packagedErrors: packaged.length, matches: true };
}

module.exports = { selectWindow, approveRecall, markdown, closeFile, terminal, version, consoleReport, compareConsole };
