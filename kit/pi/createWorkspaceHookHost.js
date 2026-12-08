const os = require('node:os');
const HookHost = require('../core/hooks/HookHost');
const withoutWindowAccess = require('../core/background/withoutWindowAccess');
const ShellGroup = require('../core/background/ShellGroup');
const judgeMousecrewWritePath = require('../core/mousecrew-write/judgeMousecrewWritePath');
const describeMousecrewWriteRefusal = require('../core/mousecrew-write/describeMousecrewWriteRefusal');

function hooksWriteGate(workDir) {
  return () => {
    const verdict = judgeMousecrewWritePath(workDir, { levels: ['hooks'] });
    if (!verdict.ok) throw new Error(`workspace hooks: ${verdict.at} ${describeMousecrewWriteRefusal(verdict)}`);
  };
}

function createWorkspaceHookHost({ snapshotPath, journalPath, workDir }, shutdownSignal) {
  return new HookHost({
    snapshotPath, journalPath, workDir,
    env: withoutWindowAccess(process.env),
    assertJournalWritePath: hooksWriteGate(workDir),
    startGroup: (command, options) => ShellGroup.start(command, { ...options, stdio: 'pipe', directory: os.tmpdir() }),
    stopGroup: group => group.stop(shutdownSignal.aborted ? 0 : undefined),
  });
}

createWorkspaceHookHost.hooksWriteGate = hooksWriteGate;
module.exports = createWorkspaceHookHost;
