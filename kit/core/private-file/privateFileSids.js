function privateFileSids(currentSid) {
  return [...new Set([currentSid, 'S-1-5-18', 'S-1-5-32-544'])];
}

module.exports = privateFileSids;
