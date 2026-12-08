'use strict';

const { sameBrain, windowBrain } = require('./order-brain');

function modelName(cfg) {
  const brain = windowBrain(cfg);
  return [brain.provider, brain.model, brain.account].filter(Boolean).join('/') || brain.runner;
}

function switchRefusal(result) {
  if (result.reason === 'transcribe_too_large') return '转写装不下';
  if (result.reason === 'transcribe_unreadable') return '读不到原会话';
  return `换模型被拒（${result.body?.error || result.reason}）`;
}

function createExistingSideOpening({ manager, sides, workspaceBrain, brainSwitch }) {
  return async function openExisting(entry, admitted, orderRefs, cancelled, attempt) {
    const id = admitted.existing.id;
    const cfg = manager.get(id);
    const different = entry.brain && !sameBrain(entry.brain, windowBrain(cfg));
    if (cfg.side.collected !== true) {
      return { ok: true, status: 200, id, existing: true,
        ...(different ? { brainIgnored: true,
          hint: `已经醒着，沿用原来的 ${modelName(cfg)}；要换等它收起来以后再带着模型叫回` } : {}) };
    }
    let switched = null;
    const beforeResume = async () => {
      const current = manager.get(id);
      if (sameBrain(entry.brain, windowBrain(current))) return;
      switched = await brainSwitch().switchCollected(id, workspaceBrain.toWindowConfig({
        ...entry.brain,
        effort: entry.brain.effort ?? current.effort,
        permissions: entry.brain.permissions ?? current.permissions,
      }));
    };
    // 带消息进来先备开场（原会话接回：holdOpening 的挂在窗口上、由下一条经 sendResumeRound 的话拼成一轮，
    // 其中 handBack 的在接回跑完时发它的那处还没走开就收回来交给它；别的交回发它的那处拼；新会话接回开场自己先进一轮）；没带消息的重开自己发开场。
    // 刚读过的同一行主线（admitted.thread）往下传，开场不再读第二遍。
    const result = await (entry.withMessage ? sides.prepare : sides.resume)({
      id, orderRefs, threadRow: admitted.thread, attempt,
      ...(entry.holdOpening && { holdOpening: entry.holdOpening }),
      ...(entry.handBack && { callerLeft: cancelled }),
      ...(entry.cancelResume && { cancelled }),
      ...(different && { beforeResume }),
    });
    if (!different || !result.ok) return result;
    const current = manager.get(id);
    if (sameBrain(entry.brain, windowBrain(current))) {
      return { ...result, hint: `换成 ${modelName(current)} 接回` };
    }
    return { ...result, brainIgnored: true,
      hint: `沿用原来的 ${modelName(current)}；${switched ? switchRefusal(switched) : '这扇正被别处叫回'}` };
  };
}

module.exports = { createExistingSideOpening };
