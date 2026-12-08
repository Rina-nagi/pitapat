import { mkdtempSync, cpSync, mkdirSync, symlinkSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
const repo = fileURLToPath(new URL('../../..', import.meta.url));
const output = process.argv[2]; assert.ok(path.isAbsolute(output || '')); mkdirSync(output, { recursive: true });
const copy = mkdtempSync(path.join(tmpdir(), 'mou392-mutations-')); mkdirSync(path.join(copy, 'desktop'));
cpSync(path.join(repo, 'desktop/renderer'), path.join(copy, 'desktop/renderer'), { recursive: true }); cpSync(path.join(repo, 'kit'), path.join(copy, 'kit'), { recursive: true });
symlinkSync(path.join(repo, 'node_modules'), path.join(copy, 'node_modules')); symlinkSync(path.join(repo, 'desktop/node_modules'), path.join(copy, 'desktop/node_modules'));
const cases = [
  ["restore-window-list", "src/LoginDialog.jsx", "        {flow.workspace() && !lockedMouse && <section>", "        {flow.workspace() && !lockedMouse && <section><h3 className=\"login-description\">选择窗口</h3><div className=\"login-options login-scroll-options\"><button className=\"login-option\" aria-pressed={!state.windowId} onClick={() => flow.chooseWindow('')}><span>新建窗口<small>在这个工作区再开一只鼠</small></span><span className=\"login-radio\">{!state.windowId && <i />}</span></button>{flow.workspace().windows.filter(id => state.windows[id]).map(id => <button className=\"login-option\" key={id} aria-pressed={state.windowId === id} onClick={() => flow.chooseWindow(id)}><span>{state.windows[id].displayName || id}<small>{state.windows[id].model || state.windows[id].runner} · 更换模型</small></span><span className=\"login-radio\">{state.windowId === id && <i />}</span></button>)}</div>", "new entry omits existing windows"],
  ["no-preselected-window", "src/LoginFlow.js", "      this.chooseWindow(windowId);", "", "replacement entry preselects step one"],
  ["always-filter", "src/LoginDialog.jsx", "{state.topicMode === 'existing' && <>", "{true && <>", "topic modes show exclusive fields"],
  ["restore-gate-notes", "src/LoginDialog.jsx", "              {opening.isSide() && <>", "              {['main', 'side'].filter(kind => !state.openingOptions.canOpen[kind].ok).map(kind => <p key={kind} className=\"login-opening-note\" role=\"note\">{kind === 'main' ? loginCopy.mainWindow : loginCopy.sideWindow}：{state.openingOptions.canOpen[kind].error}</p>)}\n              {opening.isSide() && <>", "only selected opening problem survives main=false side=true"],
  ["clear-topic-on-switch", "src/LoginWindowOpening.js", "    flow.update({ [field]: value, error: '' });", "    if (field === 'topicMode') flow.update({ topic: '' });\n    flow.update({ [field]: value, error: '' });", "topic modes show exclusive fields"],
  ['no-topic', 'src/LoginWindowOpening.js', 'topic: this.topic(), ', '', 'opening matrix no main: new topic'],
  ['no-project', 'src/LoginWindowOpening.js', "...(this.newTopic() && this.flow.state.topicProject ? { project: this.flow.state.topicProject } : {})", '', 'opening matrix no main: new topic'],
  ['no-existing-shortcut', 'src/LoginFlow.js', 'if (this.opening.existing()) return this.opening.goToExisting();', '', 'existing side collected=false'],
  ['no-resume-prop', 'src/main.jsx', ' onResumeSideWindow={crew.resumeSideWindow}', '', 'C-001 wiring'],
  ['duplicate-resume-owner', 'src/LoginDialog.jsx', "const examples =", "const duplicateResume = client => client.api('/api/side-windows/id/resume', { method: 'POST' });\nconst examples =", 'C-001 wiring'],
  ['missing-aux-role', 'src/login.css', '.login-opening-note{margin:0;color:var(--ink-muted);font:var(--font-aux)/var(--line-aux) var(--ui);overflow-wrap:anywhere}', '.login-opening-note{margin:0;color:var(--ink-muted);overflow-wrap:anywhere}', 'opening true components and CSS'],
];
const results = [];
for (const [name, file, from, to, failure] of cases) {
  const target = path.join(copy, 'desktop/renderer', file), original = readFileSync(target, 'utf8');
  assert.equal(original.split(from).length, 2, name + ' unique mutation'); writeFileSync(target, original.replace(from, to));
  try {
    const test = name === 'missing-aux-role' ? 'login-opening-render.test.mjs' : 'login-window-opening.test.mjs';
    const result = spawnSync(process.execPath, ['--test', path.join(copy, 'desktop/renderer/test', test)], { encoding: 'utf8', timeout: 190000, maxBuffer: 4 * 1024 * 1024 });
    const text = result.stdout + result.stderr; writeFileSync(path.join(output, name + '.log'), text);
    assert.equal(result.status, 1, name + ' must fail tests'); const red = text.split('\n').find(line => /^(?:not ok|✖)/.test(line.trim()) && line.includes(failure)); assert.ok(red, name + ' expected assertion must be the failing test');
    results.push({ name, rejected: true, assertion: failure, red: red.trim() }); console.log(name + ': ' + red.trim());
  } finally { writeFileSync(target, original); }
}
writeFileSync(path.join(output, 'results.json'), JSON.stringify({ copy, results }, null, 2));
