const { classifyPiBilling } = require('../usage-billing');

module.exports = function quotaProfile(cfg, detectedBilling) {
  const identity = cfg.pi?.provider ?? null;
  const billing = ['subscription', 'metered'].includes(detectedBilling)
    ? detectedBilling : classifyPiBilling(identity, null);
  return { identity, billing, quotaWindow: 'weekly' };
};
