import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderRemainingDialogs } from './remaining-dialog-samples.mjs';

const before = JSON.parse(readFileSync(new URL('./remaining-dialog-before.json', import.meta.url), 'utf8'));
const kept = before.scenes.filter(scene => scene.kind !== 'preview');
test('remaining dialogs preserve measured wording, focus and busy guards under real application CSS', { timeout: 240000 }, async () => {
  const output = mkdtempSync(path.join(tmpdir(), 'remaining-dialog-check-'));
  let report;
  try {
    report = await renderRemainingDialogs(fileURLToPath(new URL('../../..', import.meta.url)), output, 'after', false, 'all');
    assert.equal(report.base, before.base);
    assert.deepEqual(report.console.filter(entry => ['warning', 'error'].includes(entry.level)), []);
    assert.equal(report.scenes.some(scene => scene.kind === 'preview'), false, 'the English preview placeholder dialog is gone on desktop and phone');
    for (const original of kept) {
      const label = `${original.platform}/${original.kind}`;
      const matches = report.scenes.filter(scene => scene.platform === original.platform && scene.kind === original.kind);
      assert.equal(matches.length, 1, `one real scene for ${label}`);
      const scene = matches[0];
      for (const phase of ['initial', 'before', 'error'].filter(key => original[key])) {
        const current = scene[phase], expected = original[phase];
        // App 改名 Pitapat：这份 before 快照保留原样，改名算一条写明的差异。
        const renamed = value => value
          .replace('允许壳子管理手机入口吗？', '允许 Pitapat 管理手机入口吗？')
          .replace('。壳子不会安装', '。Pitapat 不会安装')
          .replace('以后每次打开壳子', '以后每次打开 Pitapat');
        assert.equal(current.title[0], renamed(expected.title), `original title ${label}/${phase}`);
        const reasoning = original.platform === 'desktop' && original.kind === 'provider';
        let expectedText = reasoning ? expected.text.replace('不填时按 128,000 tokens 使用（pi 默认）。', '不填时按 128,000 tokens 使用（pi 默认）。会思考打开后，窗口里设的思考档位会发给这个模型；对方不认这个参数会报错，关掉就好。能看图打开后，窗口里读到的图片会发给这个模型；对方不收图会报错，关掉就好。') : expected.text;
        let expectedButtons = reasoning ? expected.buttons.flatMap(button => button === '保存修改' ? ['', '', button] : [button]) : expected.buttons;
        if (['settings', 'settings-busy'].includes(original.kind)) {
          assert.deepEqual(current.buttons.slice(1, 5).map(button => button.text), ['模型', '工具服务', '会话', '自主唤醒']);
          assert.match(current.text, /用工具前先问我.*交接模式.*闲时叫醒.*叫醒时说的话/);
          assert.doesNotMatch(current.text, /过日子|保存叫醒话/);
          assert.ok(current.buttons.some(button => button.text === '保存'));
          if (phase === 'error') assert.match(current.text, /失败/);
          continue;
        }
        if (original.kind === 'history') {
          expectedText = expectedText.replace('保留。', '保留。搜索');
          expectedButtons = [...expectedButtons, '搜索'];
        }
        if (original.kind === 'group') {
          expectedText = expectedText.replace('工作群@唤醒对应AI，仅@消息可见会议室轮次讨论，无需@，接收所有群消息群聊名称讨论主题群成员示例助手默认工作群包含所有窗口；新工作群可自行选择成员。至少选择一个窗口。新建工作群即将支持取消新建',
            '会议室名称开场白参会成员 · 按勾选顺序示例助手由你直接开会，开场白发出后按勾选顺序轮流说话。取消开会');
          expectedButtons = expectedButtons.filter(button => !button.startsWith('工作群') && !button.startsWith('会议室')).map(button => button === '新建' ? '开会' : button);
        }
        if (original.kind === 'agent-restart') {
          expectedText = expectedText.replace('重启会打断它正在跑的这一轮，确定吗？取消确认重启', '是否现在重启？重启后接着原来的会话。取消确认');
          expectedButtons = expectedButtons.map(button => button === '确认重启' ? '确认' : button);
        }
        assert.equal(current.text, renamed(expectedText), `visible text with the workgroup option removed ${label}/${phase}`);
        assert.deepEqual(current.buttons.map(button => button.label || button.text), expectedButtons, `original action wording ${label}/${phase}`);
      }
      if (original.kind === 'history') {
        assert.equal(scene.initial.focus.label, '搜索会话记录', 'history opens on the search input');
        assert.equal(scene.escape.open, false);
        assert.equal(scene.escape.focus.label, '会话菜单');
        assert.equal(scene.closeButton.focus.label, '会话菜单');
      } else if (original.kind.endsWith('-busy')) {
        assert.equal(scene.escape.open, true, `${label}: busy Escape blocked`);
        if (scene.closeButton) assert.equal(scene.closeButton.open, true, `${label}: busy close disabled`);
        assert.equal(scene.afterError.open, false, `${label}: failure releases close guard`);
        assert.equal(scene.afterError.returned, true, `${label}: returns after failure`);
      } else {
        const focus = scene.initial.focus;
        assert.deepEqual({ tag: focus.tag, name: focus.label || focus.text }, original.initial.focus, `retains initial focus ${label}`);
        assert.equal(scene.initial.focusInside, true, `${label}: focus inside`);
        assert.equal(scene.escape.open, false, `${label}: Escape closes`);
        assert.equal(scene.escape.returned, true, `${label}: returns to opener`);
        assert.equal(scene.initial.headingSize, scene.initial.headingExpected, `${label}: shared title role survives parent CSS`);
        if (scene.closeButton) { assert.equal(scene.closeButton.open, false); assert.equal(scene.closeButton.returned, true); }
      }
      assert.equal(scene.backdrop.open, true, `${label}: backdrop does not close`);
    }
    assert.deepEqual(report.deviceHeadings, before.deviceHeadings.filter(heading => heading.text !== '小机').map(heading => ({ ...heading, color: report.deviceHeadingColor })), 'retained device page headings keep wording and size; 小机 moved to Console');
    assert.deepEqual(report.headingRoles, before.headingRoles, 'private and group titles retain original roles');
    assert.equal(report.parents.length, 3);
    for (const parent of report.parents) {
      assert.equal(parent.font, parent.expected, `${parent.kind}: title survives real parent styles`);
      for (const item of parent.contrasts) assert.ok(item.ratio >= 4.5, `${parent.kind}: rendered contrast ${item.ratio}`);
      for (const button of parent.buttons) {
        assert.equal(button.marker, 'button', `${parent.kind}: shared action`);
        assert.equal(button.font, button.expected, `${parent.kind}: shared action font survives parent`);
      }
    }
    assert.equal(report.retries.length, 4);
    for (const retry of report.retries) {
      assert.equal(retry.initial.marker, 'button', `${retry.kind}: shared retry control`);
      assert.equal(retry.initial.copyMarker, undefined, `${retry.kind}: code+copy stays native`);
      assert.equal(retry.initial.font, retry.initial.expected, `${retry.kind}: shared retry font`);
      assert.ok(retry.initial.height >= 32, `${retry.kind}: shared retry height`);
      assert.equal(retry.contrasts.length, 1);
      for (const item of retry.contrasts) assert.ok(item.ratio >= 4.5, `${retry.kind}: rendered retry contrast ${item.ratio}`);
    }
    assert.ok(report.safeArea.top >= 47 && report.safeArea.contentBottom <= report.safeArea.viewport - 34, `mobile settings content stays outside real safe-area insets: ${JSON.stringify(report.safeArea)}`);
    assert.equal(report.contrasts.length, kept.length, 'every measured dialog state has rendered contrast evidence');
    for (const frame of report.contrasts) {
      const role = ['settings', 'settings-error'].includes(frame.context.split('/')[1]) ? 'selected tab' : 'title';
      assert.ok(frame.contrasts.some(item => item.role === role), `${frame.context}: ${role} color sampled`);
      for (const item of frame.contrasts) assert.ok(item.ratio >= 4.5, `${frame.context}/${item.role}: ${item.ratio.toFixed(2)} < 4.5: ${item.text}`);
    }
    const avatar = report.scenes.find(scene => scene.kind === 'avatar');
    assert.equal(avatar.fileDisplay, 'none');
    assert.equal(avatar.afterFileFocus.focus.label, '关闭头像编辑', 'hidden file control cannot steal focus');
    assert.ok(avatar.initial.regions.some(item => item.tag === 'INPUT'), 'real avatar slider sampled');
    for (const item of avatar.initial.regions) assert.equal(item.region, 'no-drag', `avatar hit surface ${item.tag}/${item.label}`);
  } finally {
    rmSync(output, { recursive: true, force: true });
    if (report?.scene) rmSync(report.scene, { recursive: true, force: true });
  }
});
