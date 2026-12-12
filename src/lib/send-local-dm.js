'use strict';

const DmAttachments = require('./dm-attachments');
const { capabilitiesFor } = require('./runner-capabilities');
const { withOpening, resumeForMessage } = require('./resume-round');

async function sendLocalDm({
  manager, sides, enqueueLocalDirectMessage, id, cfg, message, attachments, delivery, clientMessageId, source, callId, modelPreface = '',
}) {
  let attachmentStore = null;
  let saved = { records: [], images: [], batchDirectory: null };
  try {
    if (attachments !== undefined) {
      attachmentStore = new DmAttachments(cfg.workDir, id);
      saved = attachmentStore.save(attachments);
    }
  } catch (error) {
    if (error.statusCode === 400) return { ok: false, status: 400, body: { error: error.message } };
    return { ok: false, status: 500, body: { error: `attachment storage failed: ${error.message}` } };
  }
  const metadata = {
    dm: true, ...(source ? { source } : {}), ...(callId ? { callId } : {}),
    ...(saved.records.length ? { attachments: saved.records } : {}),
  };
  const ts = new Date().toISOString();
  const resume = await resumeForMessage(sides, { side: cfg.side, id, onRefused: () => { if (attachmentStore) attachmentStore.removeBatch(saved.batchDirectory); } });
  if (!resume.ok) return { ok: false, status: resume.status || 409, body: { error: resume.error, code: resume.code } };
  let work;
  try {
    if (delivery !== undefined) {
      work = manager.sendBackgroundMessage(id, message, {
        showReply: true, delivery, resumeTrigger: resume.ranResume === true,
        caller: delivery === 'lifetick' ? 'heartbeat:bridge' : 'group:bridge',
      });
    } else {
      const directImages = cfg.transport === 'local' && capabilitiesFor(cfg.runner, cfg.acp?.provider).directImages;
      const runnerMessage = withOpening(resume.opening, modelPreface + (attachmentStore
        ? attachmentStore.deliveryText(message, saved.records, directImages)
        : message));
      work = enqueueLocalDirectMessage(
        id, message, metadata, runnerMessage,
        directImages ? saved.images : [], ts, clientMessageId, resume.ranResume === true,
      );
    }
  } catch (error) {
    if (attachmentStore) attachmentStore.removeBatch(saved.batchDirectory);
    if (resume.ranResume) sides.undo(id);
    return { ok: false, status: 500, body: { error: `direct-message persistence failed: ${error.message}` } };
  }
  return { ok: true, work, ranResume: resume.ranResume };
}

async function sendLocalDmReported(args, agentBroadcast) {
  const sent = await sendLocalDm(args);
  if (sent.ok) sent.work.catch(error => {
    if (sent.ranResume) args.sides.undo(args.id);
    agentBroadcast(args.id, { type: 'error', ...(error.reported ? { reported: true } : { text: error.message }) });
  });
  return sent;
}

module.exports = { sendLocalDmReported };
