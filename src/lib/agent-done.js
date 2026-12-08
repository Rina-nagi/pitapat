// 一轮结束（manager 的 done）以后这轮去哪儿：群里回过的在窗口里留一份、
// 直接私聊的照发、后台跑过的看 showReply（false 只在窗口里留一份）、插话跟进补一发。
//
// 一个字没说的轮也要收尾。界面只有收到 reply 才把对话区正在画的那一轮收成完成；
// 收不到、状态又回到 idle，同一个归并里会把它收成 incomplete，画成红叉
// （desktop/renderer/src/messages.js 归并里 reply / state 两支）。

// 这轮在对话区真画过东西吗：只有画过，界面才有一条正在画的轮等着收尾；什么都没画过时
// 补一条 reply 会让界面现开一条空消息（messages.js 里没有 active 时 activateLiveTurn）。
// kind 'raw' 的过程行界面藏着不画（FlowEvent.jsx conversationHidesFlow），不算画过。
function drawnInConversation(turn) {
  const items = Array.isArray(turn?.items) ? turn.items : [];
  return items.some((item) => !(item?.type === 'flow' && item?.kind === 'raw'));
}

function createAgentDoneHandler({
  manager, agentBroadcast, insertDirectMessage, dmMetadata, postAgentReply,
  homeReply, replyPush, telegram, backgroundPrefixes, isSilentGroupReply,
}) {
  // 正常做完、一个字没说：对话区在画这一轮，就补一条空 reply 把它收成完成。
  // 真没做完的（partial）带 incomplete，界面照旧画红叉。
  const closeQuiet = (agent, turn, partial) => {
    if (!drawnInConversation(turn)) return;
    agentBroadcast(agent, {
      type: 'reply', text: '', turn, ...(partial ? { incomplete: true } : {}),
    });
  };
  // 这句话不是回她的（递话、showReply false 的后台话）：她看得见开头、过程和这句回话，
  // 照 group 那支在窗口里留一份；⛔ 推手机、⛔ 进 Telegram、⛔ 进原话库。
  const keepInWindow = (agent, text, turn, partial, caller, session) => {
    if (!text?.trim()) {
      closeQuiet(agent, turn, partial);
      return;
    }
    insertDirectMessage(
      agent, 'assistant', text, new Date().toISOString(),
      dmMetadata(agent, { sender: agent, caller, ...(turn ? { turn } : {}) }, session),
    );
    agentBroadcast(agent, {
      type: 'reply', text, ...(turn ? { turn } : {}), ...(partial ? { incomplete: true } : {}),
    });
  };
  return ({
    agent, text, attachments = [], background, showReply, group, localSessionId: session,
    turn, partial, caller, interjectionFollowup,
  }) => {
    if (manager.instances?.get(agent)?.retractingTurn?.(turn?.id)) return;
    backgroundPrefixes.delete(agent);
    if (group) {
      // A group-woken turn still posts its reply to the group (dispatch owns that); here we
      // also file one copy into the window so she can see what the turn was for. The caller
      // stays exact ('group' / 'order:wake' / 'order:nudge') so the archive skips it, and a
      // system line marks it as answered in the group. ⛔ Never forwarded to Telegram.
      if ((!text?.trim() && !attachments.length)
          || (caller === 'group:app-followup' && !attachments.length && isSilentGroupReply(text))) {
        closeQuiet(agent, turn, partial);
        return;
      }
      const ts = new Date().toISOString();
      insertDirectMessage(
        agent, 'assistant', text, ts,
        dmMetadata(agent, {
          sender: agent, caller, group: true,
          ...(attachments.length ? { attachments } : {}), ...(turn ? { turn } : {}),
        }, session),
      );
      agentBroadcast(agent, {
        type: 'reply', text, ...(attachments.length ? { attachments } : {}),
        ...(turn ? { turn } : {}), ...(partial ? { incomplete: true } : {}),
      });
      manager.emit('flow', {
        agent, showInConversation: true, turn: false, ...(turn?.id ? { turnId: turn.id } : {}),
        kind: 'progress', text: '这句回在群里了', ts: new Date().toISOString(),
      });
      return;
    }
    if (caller === 'main-window-message' || caller === 'main-window-reply') {
      keepInWindow(agent, text, turn, partial, caller, session);
      return;
    }
    if (interjectionFollowup) {
      const replyPairId = homeReply.report(agent, { text, caller, followup: true, attachments });
      if (text?.trim() || attachments.length) {
        postAgentReply(agent, text, session, true, attachments, turn, !!partial, caller, replyPairId);
      } else closeQuiet(agent, turn, partial);
    } else if (background) {
      const replyPairId = homeReply.report(agent, { text, caller, attachments });
      if (!showReply) {
        keepInWindow(agent, text, turn, partial, caller, session);
        return;
      }
      if (!text?.trim() && !attachments.length) {
        closeQuiet(agent, turn, partial);
        return;
      }
      postAgentReply(agent, text, session, true, attachments, turn, !!partial, caller, replyPairId);
    } else agentBroadcast(agent, {
      type: 'reply', text, ...(attachments.length ? { attachments } : {}),
      ...(turn ? { turn } : {}), ...(partial ? { incomplete: true } : {}),
    });
    if (session && (text || attachments.length)) {
      const outbox = manager.companionActive?.()?.tgOutbox(agent) || agent;
      if (attachments.length) void telegram.send(outbox, text, attachments);
      else void telegram.send(outbox, text);
      replyPush.afterTurn(agent, caller, text, attachments);
    }
  };
}

module.exports = { createAgentDoneHandler };