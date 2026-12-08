// fake-windows-private-files.js — a real WindowsPrivateFiles whose PowerShell run is replaced by
// an in-memory answer: every check is judged by the product's own WindowsPrivateFiles, only the
// subprocess is fake. The fake records every question ({ operation, paths }) and answers "safe"
// with facts computed through privateFileSids (no second verdict, no copied SID list).
// Pass { safe: false } to answer "unsafe" (an extra Users rule + Users owner fails both
// isPrivateAcl and the strict rule-count checks) — used by the unsafe-answer mutation.

const WindowsPrivateFiles = require('../kit/core/private-file/WindowsPrivateFiles');
const privateFileSids = require('../kit/core/private-file/privateFileSids');

const DEFAULT_SID = 'S-1-5-21-3289802278-1561746829-1498425070-500';

function fakeFacts(currentSid, operation, safe) {
  const trusted = privateFileSids(currentSid);
  const sids = safe ? trusted : [...trusted, 'S-1-5-32-545'];
  return {
    currentSid,
    ownerSid: safe ? currentSid : 'S-1-5-32-545',
    daclPresent: true,
    protected: true,
    rawAceCount: sids.length,
    rules: sids.map(sid => ({
      type: 'Allow', sid, mask: 2032127, inherited: false,
      inheritance: operation === 'protect-directory' ? 'ContainerInherit, ObjectInherit' : 'None',
      propagation: 'None', rights: 'FullControl',
    })),
  };
}

function createFakeWindowsPrivateFiles({ safe = true, currentSid = DEFAULT_SID, calls = [] } = {}) {
  const files = new WindowsPrivateFiles({
    run(operation, paths) {
      calls.push({ operation, paths: [...paths] });
      return paths.map(() => fakeFacts(currentSid, operation, safe));
    },
  });
  return { files, calls };
}

module.exports = { createFakeWindowsPrivateFiles };
