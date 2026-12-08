const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function archiveRoom({ store, meetingsDir, channel, metadata }, room, at) {
  const rows = room.archiveFile
    ? store.msg.after.all(channel(room.id), room.archivedMessageId)
    : store.msg.all.all(channel(room.id));
  const includeConclusion = room.conclusionRevision > room.archivedConclusionRevision;
  const lastId = rows.length ? rows[rows.length - 1].id : room.archivedMessageId;
  const transcript = rows.map(row => {
    const meta = metadata(row);
    return `- ${row.ts} — ${meta.displayName || meta.sender || row.role}: ${row.content}`;
  }).join('\n');
  const archivedAt = at.toISOString();
  fs.mkdirSync(meetingsDir, { recursive: true });
  if (!room.archiveFile) {
    const date = archivedAt.slice(0, 10);
    const safe = room.topic.replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/[. ]+$/g, '').trim() || 'meeting';
    let sequence = 1;
    let target = path.join(meetingsDir, `${date}-${safe}.md`);
    while (fs.existsSync(target)) target = path.join(meetingsDir, `${date}-${safe}-${++sequence}.md`);
    const body = `# ${room.topic}\n\n- Initiator: ${room.initiator}\n- Members: ${room.members.join(', ')}\n` +
      `- Created: ${room.createdAt}\n- Archived: ${archivedAt}\n\n## Transcript\n\n${transcript}\n\n` +
      `## Conclusion\n\n${room.conclusion}\n`;
    const temp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temp, body, { flag: 'wx' });
      fs.renameSync(temp, target);
    } catch (error) {
      try { fs.unlinkSync(temp); } catch { /* absent */ }
      throw error;
    }
    room.archiveFile = target;
    room.archivedMessageId = lastId;
    if (includeConclusion) room.archivedConclusionRevision = room.conclusionRevision;
    return { path: target, rollback: () => fs.rmSync(target, { force: true }) };
  } else {
    const before = fs.statSync(room.archiveFile).size;
    const body = `\n\n## Archived: ${archivedAt}\n\n${transcript || '_No new messages._'}\n` +
      (includeConclusion ? `\n### Conclusion\n\n${room.conclusion}\n` : '');
    try {
      fs.appendFileSync(room.archiveFile, body);
    } catch (error) {
      try { fs.truncateSync(room.archiveFile, before); } catch { /* original error wins */ }
      throw error;
    }
    room.archivedMessageId = lastId;
    if (includeConclusion) room.archivedConclusionRevision = room.conclusionRevision;
    return { path: room.archiveFile, rollback: () => fs.truncateSync(room.archiveFile, before) };
  }
}

module.exports = { archiveRoom };
