// claude-account.js — what one Claude process has said about its own login,
// kept for the billing judgement in usage-billing.js.
//
// The reply to our initialize control_request carries response.account
// (probed 2026-11-21, claude 2.1.322): a claude.ai subscription login names its
// plan in subscriptionType ('Claude Ultra'); with ANTHROPIC_AUTH_TOKEN or
// ANTHROPIC_API_KEY in the environment the account carries no subscriptionType.
// The reply is matched by request_id, so a reply meant for an earlier process
// never speaks for this one. The init event repeats apiKeySource every turn.

const crypto = require('crypto');
const { classifyClaudeBilling } = require('../usage-billing');
const { accountOf } = require('./claude-quota-profile');

class ClaudeAccount {
  constructor() {
    this.requestId = null;
    this.subscriptionType = null;
    this.apiKeySource = null;
    this.quotaAccount = null;
  }

  initializeRequest(cfg) {
    this.quotaAccount = accountOf(cfg);
    this.requestId = crypto.randomUUID();
    this.subscriptionType = null;
    return this.requestId;
  }

  read(event) {
    if (event.type === 'system' && event.subtype === 'init') {
      this.apiKeySource = typeof event.apiKeySource === 'string' ? event.apiKeySource : null;
      return;
    }
    if (event.type !== 'control_response' || !event.response
        || event.response.request_id !== this.requestId) return;
    const account = event.response.response && event.response.response.account;
    const plan = account && account.subscriptionType;
    this.subscriptionType = typeof plan === 'string' && plan ? plan : null;
  }

  billing() {
    return classifyClaudeBilling(this.apiKeySource, this.subscriptionType);
  }
}

module.exports = { ClaudeAccount };
