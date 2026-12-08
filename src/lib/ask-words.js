'use strict';

const WORDS = Object.freeze([
  '请你裁', '请裁', '等你裁',
  '超合同', '超出合同', '超过合同给的',
  '缩范围', '缩合同', '申请准改',
].sort((left, right) => right.length - left.length));

function askWordIn(text) {
  const value = String(text ?? '');
  for (let index = 0; index < value.length; index += 1) {
    const hit = WORDS.find(word => value.startsWith(word, index));
    if (hit) return hit;
  }
  return null;
}

function askTargetOf(order, { identity, workspace, dispatcher, assignee = order?.assignee }) {
  const who = dispatcher || order?.created_by || null;
  if (!who || who === 'unknown') return null;
  if (assignee && identity.sameMouse(who, assignee)) return null;
  const id = identity.normalizeAgentId(who);
  return workspace.get(id) ? id : null;
}

function commentAskProblem({ text, to, author, order, identity, workspace, dispatcher, assignee }) {
  const target = askTargetOf(order, { identity, workspace, dispatcher, assignee });
  if (!target) return null;
  if (!identity.sameMouse(author, order.assignee)) return null;
  if (Array.isArray(to) && to.length) return null;
  const word = askWordIn(text);
  if (!word) return null;
  return {
    error: `这条留言里有「${word}」，像是要人回的话，可没点名、谁都叫不到：带 to 点名 ${target}；只是叙述就换个说法`,
    word,
  };
}

function deliveryAskProblems({ text, order, identity, workspace, dispatcher, assignee }) {
  const target = askTargetOf(order, { identity, workspace, dispatcher, assignee });
  if (!target) return [];
  const word = askWordIn(text);
  if (!word) return [];
  return [{
    line: '要人回的话',
    why: `交审里有「${word}」，可交审叫不到派单的人（${target}）：要人回的话另发一条 order_comment 带 to 点名 ${target}；只是叙述就带 force_reason`,
  }];
}

module.exports = { WORDS, askWordIn, askTargetOf, commentAskProblem, deliveryAskProblems };