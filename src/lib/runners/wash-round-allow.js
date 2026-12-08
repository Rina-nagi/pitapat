'use strict';

const fs = require('node:fs');
const path = require('node:path');
const allowedRecall = require('../../../kit/core/wash-dirs/recallArg');
const washDirectories = require('../../../kit/core/wash-dirs/washDirectories');

// The one place that recognises the round that WRITES the handoff (caller 'wash'
// carrying the skill path the App itself composed) and the only two tool calls
// that round may make without a card: reading that one skill file, and a recall
// aimed at this window's own handoff / compaction-block directories. Everything
// else on that round — including the opening message's own round, which carries
// no skill path — still asks. The round is recognised from the turn's options,
// never from message text (the App may be installed under a path with spaces).
function isSkillFile(candidate, skillPath, fsImpl) {
  if (typeof candidate !== 'string' || candidate.length === 0) return false;
  if (!path.isAbsolute(candidate)) return false;
  if (/^[~@]/.test(candidate) || candidate.startsWith('file:')) return false;
  if (candidate.split(/[/\\]/).includes('..')) return false;
  try {
    const target = fsImpl.realpathSync(candidate);
    if (target !== fsImpl.realpathSync(skillPath)) return false;
    return fsImpl.lstatSync(target).isFile();
  } catch {
    return false;
  }
}

module.exports = function washRoundAllow(signal, turn, config, fsImpl = fs) {
  if (!signal || !turn || !turn.opts || turn.opts.caller !== 'wash') return false;
  if (typeof turn.opts.handoffSkill !== 'string') return false;
  if ((config.permissions || 'ask') !== 'ask') return false;
  if (signal.tool === 'Read') {
    return isSkillFile(signal.protocol && signal.protocol.input && signal.protocol.input.file_path,
      turn.opts.handoffSkill, fsImpl);
  }
  if (signal.tool === 'Bash') {
    return allowedRecall(signal.protocol && signal.protocol.input && signal.protocol.input.command,
      washDirectories(config.workDir, config.id), fsImpl);
  }
  return signal.tool === 'bash' && signal.washRecall === true;
};