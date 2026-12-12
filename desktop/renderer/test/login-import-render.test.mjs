import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderLoginImport } from './login-import-samples.mjs';
import { loginImportScenes } from './login-import-scenes.mjs';
import { handoffModes } from '../src/handoffModes.js';
const handoffCopy = '交接模式' + handoffModes.map(mode => mode.label + mode.description).join('');
const before = JSON.parse(readFileSync(new URL('./login-import-before.json', import.meta.url), 'utf8'));
export function checkLoginImportReport(report) {
  assert.equal(before.base, '932d7d0'); assert.equal(report.samples.length, 120); assert.equal(before.samples.length, 111);
  assert.equal(report.storage.length, 120); assert.ok(report.storage.every(row => row.removed));
  assert.deepEqual(report.failures, []); assert.deepEqual(report.console.filter(row => ['warning', 'error'].includes(row.level)), []);
  const borrowed = ['key', 'provider', 'workspace-error', 'history', 'history-enabled', 'mobile-setup'];
  assert.equal(report.samples.some(s => s.kind === 'preview'), false, 'the English preview placeholder dialog is gone');
  for (const original of before.samples.filter(s => s.kind !== 'preview')) {
    const matches = report.samples.filter(s => s.context === original.context); assert.equal(matches.length, 1, original.context);
    const current = matches[0];
    const reasoning = ['api-settings', 'api-error', 'api-probe-error', 'provider'].includes(original.kind);
    let expectedText = reasoning ? original.text.replace('不填时按 128,000 tokens 使用（pi 默认）。', '不填时按 128,000 tokens 使用（pi 默认）。会思考打开后，窗口里设的思考档位会发给这个模型；对方不认这个参数会报错，关掉就好。能看图打开后，窗口里读到的图片会发给这个模型；对方不收图会报错，关掉就好。') : original.text;
    let expectedButtons = reasoning ? original.buttons.flatMap(button => ['测试并保存', '保存修改'].includes(button) ? ['', '', button] : [button]) : original.buttons;
    if (original.kind === 'mobile-setup') {
      expectedText = expectedText.replace('Read the user guide before signing in or getting started.Mobile setup · preview', '').replace('User guideGuides and original tutorials.', '用户指南使用指南 · 常见问题 · 搬家').replace('手机扫码配对、查看配过的手机和收回访问。', '记忆库导入、记忆条目与召回监控。手机配对选设备、扫码配对或管理已配对的手机。');
      expectedButtons = expectedButtons.filter(button => button !== 'Mobile setup · preview').flatMap(button => button === 'User guideGuides and original tutorials.' ? ['用户指南使用指南 · 常见问题 · 搬家'] : button.startsWith('手机扫码配对') ? ['记忆库导入、记忆条目与召回监控。', '手机配对选设备、扫码配对或管理已配对的手机。'] : [button]);
    }
    if (original.kind === 'import-source') {
      const renamed = [['Claude 网页版导出选择导出的会话 JSON 文件。', '网页版聊天记录'], ['这台电脑上的 Claude Code查找选中 Claude 窗口能读取的会话。', 'Claude Code'], ['这台电脑上的 Codex查看本机会话，暂不支持导入。', 'Codex']];
      for (const [old, name] of renamed) expectedText = expectedText.replace(old, name);
      expectedText = expectedText.replace('暂不支持其他来源。导入格式由选中的窗口决定。', 'pi部分来源可能不兼容。');
      expectedButtons = expectedButtons.map(button => renamed.find(([old]) => old === button)?.[1] ?? button);
      expectedButtons = [...expectedButtons.slice(0, 4), 'pi', ...expectedButtons.slice(4)];
    }
    if (original.kind === 'import-file') expectedText = expectedText.replace('Claude 网页版导出 · JSON', '网页版聊天记录');
    if (original.kind === 'import-radio') expectedText = expectedText.replace('已显示 1 / 6 条会话 · 已选 1 条', '已显示 2 / 6 条会话 · 已选 2 条').replace('2 KB显示更多', '2 KB另一条合成会话2026/10/27 00:00:00 · 2 KB显示更多');
    if (original.kind === 'import-consent') expectedText = expectedText.replaceAll('这个 Claude 账号', '这扇窗口所用模型');
    if (original.kind === 'swap') expectedText = expectedText.replaceAll('更换脑子', '更换模型').replace('只更换 runner、服务商和型号。', '只更换连接方式、服务商和型号。');
    if (original.kind === 'side') expectedText = expectedText.replace('请选择项目合成项目已选最近用的项目，可以更换。', '不选项目合成项目新建项目不选也行，先放在「未分组」，立项时再挂。已选最近用的项目，可以更换或清掉。');
    if (original.kind === 'connection') expectedText = expectedText.replace('选怎么连', '选怎么连模型用工作区默认模型自己选模型这个工作区还没设默认模型（可以让主 agent 替你设）');
    if (['launch', 'launch-manual', 'launch-error', 'auth-url', 'auth-code'].includes(original.kind)) {
      expectedText = expectedText.replace(' 审批由应用管理。', ' 审批由应用管理。' + handoffCopy + '开窗时带上这些文件 可选不带额外文件选文件不填，跳过');
      expectedButtons = expectedButtons.flatMap(button => button === '选择工作文件夹' ? [button, '选文件', '不填，跳过'] : [button]);
    }
    if (original.kind.startsWith('history')) {
      expectedText = expectedText.replace('保留。', '保留。搜索').replace('记录claude', '记录当前 · claude').replace('记录pi', '记录当前 · pi') + '查看切换到头了';
      expectedButtons = ['关闭会话记录', '搜索', '查看', '切换'];
    }
    assert.equal(current.text, expectedText, original.context + ' measured text');
    assert.deepEqual(current.buttons, expectedButtons, original.context + ' button wording');
    assert.deepEqual(current.actions, original.actions, original.context + ' footer order');
    assert.deepEqual(current.initialFocus || { tag: current.focus.tag, name: current.focus.name }, original.kind.startsWith('history') ? { tag: 'INPUT', name: '搜索会话记录' } : original.focus.name === 'Open side panel' ? { ...original.focus, name: '展开右侧栏' } : original.focus, original.context + ' initial focus');
    assert.equal(current.name, borrowed.includes(current.kind) ? original.name : current.kind.startsWith('import-') ? '导入对话' : current.kind === 'relogin' ? '重新登录' : current.kind === 'create' ? '开新窗口' : '登录', original.context + ' AX name');
    if (!borrowed.includes(current.kind)) assert.equal(current.returned, true, current.context + ' return focus');
  }
  for (const kind of loginImportScenes) assert.equal(report.samples.filter(s => s.kind === kind).length, 3, kind);
  for (const sample of report.samples.filter(s => s.kind.startsWith('claude-'))) {
    assert.ok(sample.text.includes('用这台已有的登录') && sample.text.includes('用别的账号登录'), sample.context + ' account choices');
    assert.equal(sample.text.includes('sample-one@example.test'), sample.kind !== 'claude-empty', sample.context + ' stored accounts');
    assert.ok(sample.contrast.length > 0 && sample.contrast.every(row => row.ratio >= 4.5), sample.context + ' account text contrast');
  }
  const launch = report.samples.find(s => s.context === '1100-1000-launch');
  assert.ok(launch.disabled.some(row => row.class.includes('ui-field-control')), 'disabled Field measured');
  assert.ok(report.samples.find(s => s.context === '1100-1000-side').disabled.some(row => row.class.includes('ui-button')), 'disabled Button measured');
  for (const kind of ['login','connection','providers','api-settings','launch','auth-code','import-conversations','import-consent','import-compressing','key','provider','history-enabled']) {
    const sample = report.samples.find(s => s.context === `1100-1000-${kind}`); assert.ok(sample.fonts.length > 0, kind + ' aux measured'); assert.ok(sample.contrast.length > 0, kind + ' contrast measured');
  }
  for (const sample of report.samples.filter(s => s.kind === 'history-enabled')) assert.ok(sample.contrast.length > 0 && sample.contrast.every(row => row.ratio >= 4.5), sample.context + ' enabled history contrast measured');
  for (const sample of report.samples.filter(s => s.kind === 'import-conversations')) assert.ok(sample.overflow?.scrolled.list.scrollTop > 0, sample.context + ' long-list scrolling measured');
  assert.ok(report.samples.some(s => s.contrast.some(c => c.role === 'placeholder')), 'placeholder paint measured');
  for (const sample of report.samples) for (const row of sample.contrast.filter(c => c.role === 'placeholder')) assert.equal(row.layers[0].opacity, 1, sample.context + ' placeholder opacity');
  assert.ok(report.samples.find(s => s.context === '1100-1000-workspace-error').contrast.some(c => c.text.includes('合成的保存失败')), 'borrowed login-error measured');
}
test('login/import measured text, focus, roles, disabled controls and geometry survive real App CSS', { timeout: 660000 }, async () => {
  const output = mkdtempSync(path.join(tmpdir(), 'login-import-check-'));
  try { checkLoginImportReport(await renderLoginImport(fileURLToPath(new URL('../../..', import.meta.url)), output, 'after', false)); }
  finally { rmSync(output, { recursive: true, force: true }); }
});
