'use strict';

const { claimResumeOpening } = require('./side-resume');

// The one place a resume's opening words and the message that woke the side
// become a single turn. Both halves arrive separately — the opening from
// side-resume.prepare, the message from whichever route woke the side — so
// they are joined here and nowhere else. Only a same-session resume hands an
// opening over; a fresh-session resume sends its handoff as its own turn and
// hands over none.
function withOpening(opening, text) {
  const head = typeof opening === 'string' ? opening.trim() : '';
  if (!head) return text;
  return `${head}\n\n${text}`;
}

// 收着的副窗由这条消息自己叫回来：先把它该做的事做完（换新会话、写 holder、
// 算开场），原会话接回再把开场交出去，让发这条消息的那一处和它拼成一轮（新会话
// 接回的开场已经自己进了窗口的队，交出去的是空的）——主窗、醒着的副窗照旧，
// 一点不走这里。开不了（满了、正在收、接回抛错）就原样交回，由调用
// 方把那句不落不发、回同一个原因。
async function resumeForMessage(sides, { side, id, onRefused = () => {} }) {
  if (!side) return { ok: true, opening: null };
  let prepared;
  try {
    prepared = await sides.prepare({ id });
  } catch (error) {
    onRefused();
    return { ok: false, status: 500, error: `side resume failed: ${error.message}` };
  }
  if (!prepared.ok) {
    onRefused();
    return prepared;
  }
  return { ok: true, opening: prepared.opening || null, ranResume: prepared.ranResume === true };
}

function sendResumeRound(manager, { id, side }, text, options) {
  const claim = claimResumeOpening(side);
  if (!claim) return manager.sendBackgroundMessage(id, text, options);
  if (claim.busy) return { skipped: 'resume_opening_in_flight' };
  return sendClaimedOpening(manager, id, text, options, claim);
}

async function sendClaimedOpening(manager, id, text, options, claim) {
  try {
    return await manager.sendBackgroundMessage(id, withOpening(claim.opening, text), {
      ...options,
      onStart: (...args) => {
        options.onStart?.(...args);
        claim.started();
      },
    });
  } finally {
    claim.release();
  }
}

module.exports = { withOpening, resumeForMessage, sendResumeRound };
