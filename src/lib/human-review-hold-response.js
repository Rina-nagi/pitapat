'use strict';

const { quotaProviderNames } = require('./quota-hold');
const { heldByVerdict } = require('./verdict-hold');

function humanReviewHoldResponse(status) {
  const hold = status.humanReviewHold;
  if (hold?.reason === 'session_rejected') return {
    error: '会话被模型拒了，同一份上下文再发只会一样被拒；点「新会话」换空会话（排着的话不带过去；你自己的私聊那句退回输入框，按回车重发）',
    code: 'session_rejected_hold',
  };
  if (hold?.reason !== 'quota') return {
    error: '窗口被判停着：换空会话点「新会话」（排着的话不带过去；你自己的私聊那句退回输入框，按回车重发）；要接着干就在这个窗口亲手发一句',
    code: 'cybersecurity_hold',
  };
  const provider = quotaProviderNames[status.quota?.provider] || status.quota?.provider;
  const reset = new Date(hold.releaseAt).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
  return {
    error: `${provider ? `${provider} ` : ''}额度用完了，壳子让它停到本机时间 ${reset} 重置，到点自己接着跑；等不了就给它换个有额度的模型`,
    code: 'quota_hold',
  };
}

function respondHoldNewSession(res, runtime) {
  const status = runtime.status();
  const hold = status.humanReviewHold;
  if (!hold) return false;
  if (hold.reason === 'quota') {
    res.status(409).json(humanReviewHoldResponse(status));
    return true;
  }
  const result = runtime.rotate({ force: true });
  if (result.ok === false) {
    res.status(409).json({ error: 'agent is busy', code: 'agent_busy' });
    return true;
  }
  res.json({ ok: true, ...result });
  return true;
}

/** True when the caller sent `{"ifUnheld": true}` — it offered this change while the window was not
 * held — and a safety verdict (not a quota hold) has held the window since; the route must then refuse. */
function heldSinceOffered(body, runtime) {
  return body?.ifUnheld === true && heldByVerdict(runtime.status().humanReviewHold);
}

module.exports = { humanReviewHoldResponse, respondHoldNewSession, heldSinceOffered };
