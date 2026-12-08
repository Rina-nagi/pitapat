function parseJson(value, fallback) {
  try { return JSON.parse(value); } catch { return fallback; }
}

function decode(row) {
  if (!row) return null;
  return {
    id: row.id,
    topic: row.topic,
    initiator: row.initiator,
    members: parseJson(row.members, []),
    status: row.status,
    createdAt: row.created_at,
    archiveFile: row.archive_file,
    archivedMessageId: Number(row.archived_message_id || 0),
    conclusion: row.conclusion,
    conclusionRevision: Number(row.conclusion_revision || 0),
    archivedConclusionRevision: Number(row.archived_conclusion_revision || 0),
    nextMember: Number(row.next_member || 0),
    roundSeen: parseJson(row.round_seen, []),
    roundSkips: parseJson(row.round_skips, []),
    cursors: parseJson(row.cursors, {}),
  };
}

function decodeRequest(row) {
  if (!row) return null;
  return {
    id: row.id,
    topic: row.topic,
    requester: row.requester,
    members: parseJson(row.members, []),
    reason: row.reason,
    status: row.status,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at,
    decisionReason: row.decision_reason,
    meetingId: row.meeting_id,
  };
}

function encode(room) {
  return {
    id: room.id,
    topic: room.topic,
    members: JSON.stringify(room.members),
    status: room.status,
    archive_file: room.archiveFile,
    archived_message_id: room.archivedMessageId,
    conclusion: room.conclusion,
    conclusion_revision: room.conclusionRevision,
    archived_conclusion_revision: room.archivedConclusionRevision,
    next_member: room.nextMember,
    round_seen: JSON.stringify(room.roundSeen),
    round_skips: JSON.stringify(room.roundSkips),
    cursors: JSON.stringify(room.cursors),
  };
}

module.exports = { parseJson, decode, decodeRequest, encode };
