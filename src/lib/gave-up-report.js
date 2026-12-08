'use strict';

const CALLER = 'gave-up-report';

// The shell rescues a stuck window twice on its own; when it gives up it used
// to only leave a logbook line and tell nobody. This listener turns the
// 'gave-up' event (watchdog follow-up got killed again; the restarted
// handshake never answered) and ongoing start failures into reports through the
// shared createHomeFailureReporter the caller hands in — no other report path.
function createGaveUpReport({ manager, report, nameFor = null }) {
  const onFailure = event => {
    if (!event?.agent) return;
    const name = String(nameFor ? nameFor(event.agent) : event.agent).replaceAll('@', '＠');
    const prefix = `【壳子报的，不是 ${name} 自己说的】`;
    let body;
    let eventName;
    if (event.kind === 'watchdog') {
      const what = event.tool
        ? `最后那条命令 ${event.minutes} 分钟没输出`
        : `${event.minutes} 分钟没等到模型回话`;
      body = `${name} 的窗口上一轮被看门狗掐掉（${what}），壳子补的那句「接着做」又被掐了。壳子不再自己补话，这只窗口现在停着等人；请告诉人类。`;
      eventName = '卡住了救不回来';
    } else if (event.kind === 'handshake') {
      body = `${name} 的窗口起来等了 ${event.waited}，握手没回；重起一次还是没回。窗口现在是「出错」停着，排着的话还在队列里，下一条话进来它会再起；请告诉人类。`;
      eventName = '起不来救不回来';
    } else if (event.kind === 'start-retrying') {
      body = `${name} 的窗口连着 ${event.attempts} 次起不来，壳子还在自己重起（最长每 30 秒一次），修好了它会自己起来。派给它的话没丢，还在待递里，起来了照常递。最后一次：${event.reason}。下一步：照报错修它的模型配置，修不了请告诉人类。`;
      eventName = '起不来、还在重起';
    } else if (event.kind === 'start') {
      const attempts = event.attempts > 1 ? `连着 ${event.attempts} 次起不来` : '起进程前没准备好';
      body = `${name} 的窗口${attempts}，壳子已经停下不再自己重起。最后一次：${event.reason}。下一步：换模型或点「叫醒」；请告诉人类。`;
      eventName = '起不来、停下了';
    } else {
      return;
    }
    if (['start', 'start-retrying'].includes(event.kind)) body += `\nstderr：\n${event.stderr?.length ? event.stderr.join('\n') : '没有输出'}`;
    void Promise.resolve(report(event.agent, `${prefix}\n${body}`,
      { skipOwn: 'workspace', caller: CALLER, eventName })).catch(() => {});
  };
  manager.on('gave-up', onFailure);
  manager.on('start-retrying', onFailure);
  return {};
}

module.exports = createGaveUpReport;
