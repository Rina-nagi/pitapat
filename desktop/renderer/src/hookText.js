export const hookManifestPath = '.agents/hooks.json';

export const hookEvents = Object.freeze([
  ['SessionStart', '开窗'], ['UserPromptSubmit', '收到消息'], ['PreToolUse', '调工具前'], ['PostToolUse', '调工具后'], ['Stop', '一轮收尾'],
]);

const otherEvents = { PostToolUseFailure: '调工具失败后', StopFailure: '收尾失败后', SessionEnd: '会话结束', Notification: '发通知时' };

export function hookEventName(event) {
  return hookEvents.find(([key]) => key === event)?.[1] || otherEvents[event] || event;
}

export function hookMatcherText(matcher) {
  return !matcher || matcher === '*' ? '—' : matcher;
}

export function hookTimeoutText(timeout) {
  return timeout === null || timeout === undefined ? '默认' : `${timeout} 秒`;
}

export function hookStayingReason(why, brand) {
  return {
    not_command: '让 AI 判的那种，App 只跑命令',
    event: 'App 只接五个时机，这个不在里面',
    claude_only_tool: `只有 ${brand} 有这个工具，别家上永远不会响`,
    reads_transcript: `脚本在收尾以外的时机读 ${brand} 的会话记录，别家窗口只在收尾时有这一轮的记录`,
    script_unreadable: '脚本读不了，App 判断不了它在别家能不能跑',
  }[why] || why;
}

export function groupHooksByEvent(items) {
  const known = hookEvents.map(([event]) => event);
  const order = [...known, ...items.map(item => item.event).filter(event => !known.includes(event))];
  return [...new Set(order)].map(event => ({ event, name: hookEventName(event), items: items.filter(item => item.event === event) })).filter(group => group.items.length);
}

function tooLongText({ manifestChars, limits } = {}) {
  const limit = Math.min(...(limits || []).map(item => item.limit).filter(Number.isFinite));
  return Number.isFinite(manifestChars) && Number.isFinite(limit)
    ? `搬完的清单有 ${manifestChars} 字，超过了上限 ${limit} 字，没有搬。` : '搬完的清单超过了上限，没有搬。';
}

export function hookMoveErrorText(error, { freshPreview = false } = {}) {
  const line = error.details?.line;
  if (error.code === 'windows_busy') {
    return `有 Claude 窗口正在干活（${error.details.windows.map(window => window.displayName).join('、')}），等它们停下再搬。`;
  }
  return {
    changed_since_preview: freshPreview ? '文件刚被改过，已经重新读了一遍，看一眼再搬。' : '文件刚被改过。',
    move_in_progress: '正在搬，等一下。',
    symlink_refused: '这几份文件里有链接，App 不碰，请手动搬。',
    manifest_invalid: `${hookManifestPath} ${Number.isInteger(line) ? `第 ${line} 行` : ''}坏了，先修好。`,
    manifest_too_long: tooLongText(error.details),
    nothing_to_move: '没有能搬的。',
    rolled_back: '没搬成，已经恢复原样。',
    restore_failed: '没搬成，恢复也失败了。原文件的备份在：',
  }[error.code] || error.message || '没搬成，请再试一次。';
}
