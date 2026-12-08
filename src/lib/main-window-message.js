'use strict';

const crypto = require('node:crypto');

const MAX_TEXT_LENGTH = 4000;
const OPENINGS = new Set(['received', 'answer']);
const FAILURE_TEXT = {
  skipped: '这一轮被跳过', interrupted: '这一轮被停了', empty: '主窗没有回话', error: '这一轮出错或被停了',
};

function undeliveredReport({ sideName, thread, receivedAt, asked, answer, why }) {
  const head = [...asked.split('\n')[0]];
  const opening = head.length > 60 ? `${head.slice(0, 60).join('')}…` : head.join('');
  const at = receivedAt.toLocaleTimeString('en-GB', { hour12: false });
  return `【壳子报的，不是 ${sideName} 自己说的】\n你回副窗「${sideName}」（线「${thread}」）的话没送进去：${why}。副窗没收到；要它知道，换个路子再说一次。\n这次递话：${at} 收到的「${opening}」\n你回的原话：\n${answer}`;
}

function createMainWindowMessage({ manager, dispatcher, openings }) {
  return function sendMainMessage(side, body) {
    if (!body || typeof body.text !== 'string' || !body.text.trim()
        || [...body.text].length > MAX_TEXT_LENGTH
        || Object.keys(body).some(key => key !== 'text')) {
      return { ok: false, status: 400, error: `text 必须是非空白文字，最多 ${MAX_TEXT_LENGTH} 个字符；不指定收件人` };
    }
    const mainId = openings.fallbackWindow(side.workspace);
    if (!mainId) {
      const elsewhere = manager.list().some(row => row.workspace === side.workspace
        && !row.side && row.transport !== 'local');
      return { ok: false, status: 409, error: elsewhere
        ? '这只鼠的主窗不在这台电脑上，不能递话'
        : '这只鼠现在没有主窗，不能递话' };
    }
    const main = manager.get(mainId);
    const sideId = side.id;
    const sideName = side.displayName || sideId;
    const mainName = main.displayName || mainId;
    const thread = side.side.parentThread;
    const text = body.text.trim();
    const id = crypto.randomUUID();
    const log = (event, count) => manager.emit('log', {
      agent: sideId, kind: 'main-window-message',
      message: `${event} 副窗=${sideId} 主窗=${mainId} 字数=${count}`,
    });
    // 这两轮要她看得见：开头一行说清是谁递来的，过程照普通一轮实时画，收尾一行说清主窗答了没有。
    // 同一次递话的每一行带同一个 id，界面靠它把两扇窗口里的几行连起来；终态（done / failed）恰好一行。
    const line = (agent, text, phase, extra, turnId) => manager.emit('flow', {
      agent, showInConversation: true, turn: false, kind: 'progress', text, ts: new Date().toISOString(),
      ...(turnId ? { turnId } : {}), ...(OPENINGS.has(phase) ? { id: `${id}:${phase}`, awaitsTurn: true } : {}),
      mainWindowMessage: { id, phase, side: sideId, main: mainId, ...extra },
    });
    const opened = (agent, phase, turnId) => manager.emit('flow:turn', { agent, id: `${id}:${phase}`, turnId });
    const receivedAt = new Date();
    const report = (answer, why) => {
      dispatcher.deliverDirect(mainId, undeliveredReport({ sideName, thread, receivedAt, asked: text, answer, why }),
        { showReply: false, caller: 'main-window-reply-undelivered' })
        .catch(() => log('没送进副窗的报告也没递进主窗', [...answer].length));
    };
    // 那一行只说主窗答了没有：送没送进副窗另报，回头改那一行时那一轮早过去了，没人看得见。
    let mainTurnId;
    const end = (phase, text, extra) => line(mainId, text, phase, { ...(mainTurnId ? { mainTurnId } : {}), ...extra });
    const reply = async (answer, failure) => {
      if (failure) end('failed', `没回成副窗「${sideName}」：${FAILURE_TEXT[failure]}`, { reason: failure });
      else end('done', `已发给副窗「${sideName}」`, { answer });
      if (!manager.get(sideId)) {
        log('回话时副窗已不在', [...answer].length);
        if (!failure) report(answer, '回话时副窗已经不在了');
        return;
      }
      const message = `【主窗回话】这是主窗「${mainName}」回给副窗「${sideName}」（线「${thread}」）的话。要是你是主窗、读到这段，说明它没送进那扇副窗。这一轮的回复不会再转送。\n\n${answer}`;
      // 送达结果会来不止一次（landed 从两处来、reportFailure 可能连叫）：先到的算。
      // 副窗接不回来时原话改进主窗，主窗那一轮真写进去才算有人收到；进了队不算。
      let outcome = null;
      let returning = false;
      const missedHere = why => missed(returning ? '副窗没接回来，退回主窗时也没写进去' : why);
      const missed = why => {
        if (outcome) return;
        outcome = 'missed';
        log('回话未送达', [...answer].length);
        if (!failure) report(answer, why);
      };
      const written = (destination, error) => {
        if (outcome) return;
        if (destination !== sideId) returning = true;
        if (error) { missedHere('写进副窗时出错'); return; }
        outcome = returning ? 'returned' : 'delivered';
      };
      let settled = false;
      const landed = result => {
        if (settled) return;
        settled = true;
        if (outcome === 'returned') return;
        if (outcome !== 'delivered' || result?.skipped) { missedHere('副窗没接这一轮'); return; }
        line(sideId, '这一轮的回话不转送', 'closed', {}, result?.turn?.id);
      };
      log('回话交出', [...answer].length);
      line(sideId, `主窗回话 · 主窗「${mainName}」回给这扇副窗（线「${thread}」）：\n${answer}`, 'answer');
      let result;
      try {
        result = await dispatcher.deliverDirect(sideId, message, { showReply: true, delivery: null, caller: 'main-window-reply', onPromptWritten: written,
          onStart: (_sessionId, turnId) => {
            if (turnId && manager.instances.get(sideId)?.currentJob?._turn?.id === turnId) opened(sideId, 'answer', turnId);
          },
          // 收起的副窗等座位时 deliverDirect 先回 queued；之后真进了哪扇窗的队、或者哪扇都没进，从这两处回来。
          onAccepted: info => {
            if (info?.id !== sideId) returning = true;
            Promise.resolve(info.pending).then(landed, () => missedHere('副窗那一轮出错了'));
          },
          reportFailure: () => missed('接回副窗没成，哪扇窗口都没进'),
        });
      } catch {
        missedHere('交给副窗时出错');
        return;
      }
      if (result?.skipped !== 'queued') landed(result);
    };
    let started = false;
    line(mainId, `收到一条副窗递话 · 副窗「${sideName}」（线「${thread}」）：\n${text}`, 'received');
    const pending = dispatcher.deliverDirect(mainId,
      `【副窗递话，不是她说的话】副窗「${sideName}」（线「${thread}」）递来：你这一轮的回复会自动送回这扇副窗。\n\n${text}`,
      { showReply: true, delivery: null, caller: 'main-window-message', mainWindowReplyTo: { id, side: sideId }, onStart: (_sessionId, turnId) => {
        if (started) return;
        started = true;
        mainTurnId = turnId;
        opened(mainId, 'received', turnId);
        line(mainId, `正在回复副窗「${sideName}」`, 'started', mainTurnId ? { mainTurnId } : {});
      } });
    log('递话交出', [...text].length);
    void pending.then(result => {
      if (result?.skipped) return reply('主窗这一轮被跳过，没有回答。', 'skipped');
      if (result?.partial || result?.interrupted) return reply('主窗这一轮被停了，没能完整回答。', 'interrupted');
      if (!result?.text?.trim()) return reply('主窗这一轮没有回话', 'empty');
      return reply(result.text);
    }, () => reply('主窗这一轮出错或被停了，没能回答。', 'error'))
      .catch(() => log('回话出错', 0));
    return { ok: true, status: 202, queued: !started,
      hint: started ? '主窗已开始' : '已排在主窗手上的活后面' };
  };
}

module.exports = { createMainWindowMessage, MAX_TEXT_LENGTH };
