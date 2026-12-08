const privateFileSids = require('./privateFileSids');

function isPrivateAcl(facts) {
  const sid = value => typeof value === 'string' && /^S-\d+(?:-\d+)+$/.test(value);
  if (!facts || !sid(facts.currentSid) || !sid(facts.ownerSid)
      || facts.daclPresent !== true || typeof facts.protected !== 'boolean'
      || !Array.isArray(facts.rules) || !Number.isInteger(facts.rawAceCount)
      || facts.rawAceCount !== facts.rules.length) return false;
  const trusted = privateFileSids(facts.currentSid);
  return trusted.includes(facts.ownerSid)
    && facts.rules.every(rule => rule && rule.type === 'Allow' && sid(rule.sid)
      && trusted.includes(rule.sid) && Number.isInteger(rule.mask)
      && typeof rule.rights === 'string' && typeof rule.inherited === 'boolean'
      && typeof rule.inheritance === 'string' && typeof rule.propagation === 'string')
    && facts.rules.some(rule => rule.type === 'Allow' && rule.sid === facts.currentSid);
}

module.exports = isPrivateAcl;
