const value = number => number == null ? '—' : String(number);

const isMac = platform => platform === undefined || platform === 'darwin';
const isWindows = platform => platform === 'win32';

export function launchdStatus(result = {}) {
  switch (result.state) {
    case 'running':
      return { label: '在跑', detail: [result.pid == null ? '' : `pid ${result.pid}`, result.runs == null ? '' : `已启动 ${result.runs} 次`].filter(Boolean).join(' · ') };
    case 'not_running':
      return { label: '没在跑', detail: [result.lastExitCode == null ? '' : `上次退出码 ${result.lastExitCode}`, 'launchd 会照自己的规则重起'].filter(Boolean).join(' · ') };
    case 'not_loaded': return { label: 'launchd 里找不到', detail: '不能在这里重启' };
    case 'other_platform': return { label: '这台上没有它登记的那种常驻方式', detail: '仍可看健康检查和日志' };
    case 'unsupported': return { label: '这台没有 launchd', detail: '仍可看健康检查和日志' };
    case 'unknown': return { label: '认不出', detail: result.raw ? `launchd 原话：${result.raw}` : 'launchd 没回出能认的状态' };
    default: return { label: '认不出', detail: 'launchd 没回出能认的状态' };
  }
}

// 计划任务的「上次结果」不全是程序的退出码：还在跑、从没跑过时回的是计划任务自己的特殊值，
// 照实说人话，剩下的照原样把码显示出来，不当成退出码。
export function lastResultText(code) {
  switch (code) {
    case '0x00000000': return '上次跑成功了';
    case '0x00041301': return '上次那一份还在跑';
    case '0x00041303': return '还没跑过';
    case '0x00041306': return '上次被停了';
    default: return code ? `上次结果 ${code}` : '';
  }
}

export function scheduledTaskStatus(result = {}) {
  switch (result.state) {
    case 'running':
      return { label: '在跑', detail: [result.pid == null ? '' : `pid ${result.pid}`, lastResultText(result.lastResult)].filter(Boolean).join(' · ') };
    case 'not_running':
      return { label: '没在跑', detail: [lastResultText(result.lastResult), '这是这次查到的状态，Pitapat 不管它的起停'].filter(Boolean).join(' · ') };
    case 'not_found': return { label: '计划任务里找不到', detail: '不能在这里重启' };
    case 'disabled': return { label: '计划任务里被停用了', detail: '在计划任务里启用以后才能重启' };
    // 只认当前用户的计划任务：登记的名字在别人名下时，看得到但不动它。
    case 'not_current_user': return { label: '这份计划任务不归当前用户', detail: 'Pitapat 不会动别人的任务' };
    case 'owner_unknown': return { label: '认不出这份计划任务归谁', detail: '认不出归属就不动它' };
    case 'other_platform': return { label: '这台上没有它登记的那种常驻方式', detail: '仍可看健康检查和日志' };
    case 'unsupported': return { label: '这台认不了计划任务', detail: '仍可看健康检查和日志' };
    case 'unknown': return { label: '认不出', detail: result.raw ? `计划任务原话：${result.raw}` : '计划任务没回出能认的状态' };
    default: return { label: '认不出', detail: '计划任务没回出能认的状态' };
  }
}

const UNSUPPORTED_PLATFORM = { label: '这一版不支持', detail: '这台系统这一版不支持看和重启常驻服务' };

// 抬头和这一格的话都跟着这台是什么系统说；回话里没有 platform 的是还没升级的后台，照 Mac 的样子说。
export function serviceStatus(service = {}, platform) {
  if (isWindows(platform)) return { title: '计划任务', value: scheduledTaskStatus(service.scheduledTask) };
  if (isMac(platform)) return { title: 'launchd', value: launchdStatus(service.launchd) };
  return { title: '系统常驻', value: UNSUPPORTED_PLATFORM };
}

export function healthStatus(result = {}) {
  switch (result.state) {
    case 'ok': return { label: '通', detail: `${result.status ?? 200} · ${value(result.ms)} ms` };
    case 'http_error': return { label: '不通', detail: `${value(result.status)} · ${value(result.ms)} ms` };
    case 'refused': return { label: '连不上', detail: '本机端口没有应答' };
    case 'timeout': return { label: '超时', detail: '超过 3 秒' };
    case 'key_unreadable': return { label: '钥匙读不到', detail: '未读取或显示钥匙内容' };
    case 'none': return { label: '没配', detail: '没有健康检查' };
    default: return { label: '认不出', detail: '健康检查没回出能认的状态' };
  }
}

export function checkedTime(checkedAt) {
  const date = new Date(checkedAt);
  return Number.isFinite(date.getTime()) ? date.toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '—';
}

export function logFileName(path) {
  return typeof path === 'string' ? path.split(/[\\/]/).filter(Boolean).at(-1) || '日志' : '日志';
}

export function canRestartService(service, platform) {
  if (isWindows(platform)) {
    return Boolean(service?.scheduledTask)
      && !['unknown', 'not_found', 'not_current_user', 'owner_unknown', 'disabled', 'other_platform', 'unsupported'].includes(service.scheduledTask.state);
  }
  if (isMac(platform)) return !['not_loaded', 'unsupported', 'other_platform'].includes(service?.launchd?.state);
  return false;
}

export function restartConfirmation(name, platform) {
  if (isWindows(platform)) {
    return {
      title: `重启“${name}”？`,
      scheduledTask: '计划任务会停掉现在的那一份，再按原来的任务设置起一份。',
      warning: '这可能打断正在使用它的请求。Pitapat 不会新建、删除或改它的计划任务，也不会启用或停用它。',
    };
  }
  return {
    title: `重启“${name}”？`,
    launchd: 'launchd 会停掉现在的进程，再按原来的服务配置把它起起来。',
    warning: '这可能打断正在使用它的请求。Pitapat 不会安装、删除或改它的 launchd 配置。',
  };
}

export function restartResultText(service, result, platform) {
  if (!result?.confirmed) {
    return isWindows(platform)
      ? `已请计划任务重启“${service.name}”，但 5 秒内没确认到新的一份。`
      : `已请 launchd 重启“${service.name}”，但 5 秒内没确认到新进程。`;
  }
  if (isWindows(platform)) {
    const times = result.before?.lastRunTime && result.after?.lastRunTime
      ? ` · 上次运行 ${result.before.lastRunTime} → ${result.after.lastRunTime}` : '';
    return `已重启“${service.name}” · 进程 ${value(result.before?.pid)} → ${value(result.after?.pid)}${times}`;
  }
  return `已重启“${service.name}” · 进程 ${value(result.before?.pid)} → ${value(result.after?.pid)} · 启动次数 ${value(result.before?.runs)} → ${value(result.after?.runs)}`;
}

export function restartErrorText(service, error, platform) {
  const code = error?.code || error?.message;
  if (error?.status === 409 && code === 'not_loaded') return `“${service.name}”在 launchd 里找不到，不能重启。`;
  if (error?.status === 409 && code === 'not_found') return `“${service.name}”在计划任务里找不到，不能重启。`;
  if (error?.status === 409 && code === 'disabled') return `“${service.name}”在计划任务里被停用了，先到计划任务里启用再重启。`;
  if (error?.status === 409 && code === 'not_current_user') return `“${service.name}”登记的这份计划任务不归当前用户，Pitapat 不会动别人的任务。`;
  if (error?.status === 409 && code === 'owner_unknown') return `认不出“${service.name}”登记的这份计划任务归谁，不动它。`;
  if (error?.status === 409 && code === 'unknown') return `读不出“${service.name}”这条计划任务现在是什么状态（查询超时或回话认不出），先不动它，过一会儿再试。`;
  if (error?.status === 409 && code === 'other_platform') return `这台上没有“${service.name}”登记的那种常驻方式，不能重启。`;
  if (error?.status === 409 && code === 'unsupported') {
    return isWindows(platform) ? `这台认不了计划任务，不能重启“${service.name}”。` : `这台没有 launchd，不能重启“${service.name}”。`;
  }
  if (error?.status === 404) return '这个常驻服务已不在登记表里，请重新检查。';
  if (error?.status === 502) return `重启“${service.name}”没成功，请稍后再试。`;
  return `重启“${service.name}”没成功，请稍后再试。`;
}