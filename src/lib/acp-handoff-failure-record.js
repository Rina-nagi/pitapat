'use strict';

const path = require('node:path');
const { atomicWrite } = require('./atomic-file');

const KEEP = 3;

function retainAcpHandoffFailureRecord(fs, cfg, record) {
  if (!record.acpDiagnostics || record.acpDiagnostics.recordError) return null;
  const transcript = fs.readFileSync(path.join(record.root, 'protocol.jsonl'), 'utf8');
  const directory = path.join(path.resolve(cfg.workDir), '.mousecrew', 'handoff-prewrite-failed', encodeURIComponent(cfg.id));
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date(record.startedAt).toISOString().replaceAll(':', '-').replaceAll('.', '-');
  const target = path.join(directory, `${stamp}-${path.basename(record.root)}.jsonl`);
  const metadata = { type: 'failure', provider: cfg.acp.provider, sessionId: record.sessionId,
    copyId: record.copy.copyId, startedAt: record.startedAt, cause: record.failureCause };
  atomicWrite(fs, target, `${JSON.stringify(metadata)}\n${transcript}`);
  const files = fs.readdirSync(directory).filter(name => name.endsWith('.jsonl')).sort();
  for (const name of files.slice(0, -KEEP)) fs.rmSync(path.join(directory, name));
  return target;
}

module.exports = { retainAcpHandoffFailureRecord };
