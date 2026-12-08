const CLOSING_TIMEOUT_MS = 10 * 60 * 1000;

function publicMeeting(room, closing) {
  return {
    id: room.id,
    topic: room.topic,
    initiator: room.initiator,
    members: [...room.members],
    status: room.status,
    createdAt: room.createdAt,
    archiveFile: room.archiveFile,
    nextSpeaker: room.members[room.nextMember] || null,
    conclusion: room.conclusion || null,
    closing,
  };
}

function metadata(row) {
  try { return JSON.parse(row.metadata); } catch { return {}; }
}

function transcriptRows(rows, emptyText) {
  if (rows.length === 0) return emptyText;
  return rows.map(row => {
    const meta = metadata(row);
    return `[${row.ts}] ${meta.displayName || meta.sender || row.role}: ${row.content}`;
  }).join('\n');
}

class MeetingClosing {
  constructor({
    now, clock = globalThis, identity, store, channel, getRoom, view, endVersion,
    waitForSpeech, deliver, endMeeting, postMessage, say, skipReply,
  }) {
    this.now = now;
    this.clock = clock;
    this.identity = identity;
    this.store = store;
    this.channel = channel;
    this.getRoom = getRoom;
    this.view = view;
    this.endVersion = endVersion;
    this.waitForSpeech = waitForSpeech;
    this.deliver = deliver;
    this.endMeeting = endMeeting;
    this.postMessage = postMessage;
    this.say = say;
    this.skipReply = skipReply;
    this.entries = new Map();
    this.generations = new Map();
  }

  start(id, scribe) {
    const generation = (this.generations.get(id) || 0) + 1;
    this.generations.set(id, generation);
    const entry = {
      scribe,
      since: this.now().toISOString(),
      generation,
      timer: null,
    };
    entry.timer = this.clock.setTimeout(() => {
      if (!this.matches(id, generation)) return;
      this.entries.delete(id);
      try { this.fail(id, generation, '超时', entry); }
      catch (error) { this.say('error', `${id} could not persist minutes timeout: ${error.message}`); }
    }, CLOSING_TIMEOUT_MS);
    if (entry.timer && typeof entry.timer.unref === 'function') entry.timer.unref();
    this.entries.set(id, entry);
    return entry;
  }

  get(id) {
    return this.entries.get(id) || null;
  }

  public(id) {
    const entry = this.get(id);
    return entry ? { scribe: entry.scribe, since: entry.since } : null;
  }

  matches(id, generation) {
    return this.entries.get(id)?.generation === generation;
  }

  clear(id, generation = null) {
    const entry = this.entries.get(id);
    if (!entry || (generation !== null && entry.generation !== generation)) return null;
    this.entries.delete(id);
    this.clock.clearTimeout(entry.timer);
    return entry;
  }

  pause(room) {
    if (room.status === 'ended') {
      const error = new Error('meeting has already ended');
      error.code = 'meeting_already_ended';
      throw error;
    }
    if (room.status === 'paused') return this.view(room);
    room.status = 'paused';
    this.postMessage(room, {
      role: 'system', sender: 'system', content: '已叫停，说一句就接着',
    });
    return this.view(room);
  }

  request(room, scribe) {
    if (room.status === 'ended') {
      const error = new Error('meeting has already ended');
      error.code = 'meeting_already_ended';
      throw error;
    }
    if (this.get(room.id)) {
      const error = new Error('meeting minutes are already being written');
      error.code = 'meeting_closing';
      throw error;
    }
    const cleanScribe = this.identity.normalizeAgentId(String(scribe || '').trim());
    if (!cleanScribe) throw new TypeError('scribe must be a non-empty window id');
    if (!room.members.includes(cleanScribe)) {
      const error = new Error('the minutes scribe must be a meeting member');
      error.code = 'meeting_scribe_not_member';
      throw error;
    }
    const closing = this.start(room.id, cleanScribe);
    room.status = 'paused';
    try {
      this.postMessage(room, {
        role: 'system', sender: 'system',
        content: `请 ${this.identity.displayNameOf(cleanScribe) || cleanScribe} 写纪要并结束会议`,
      });
    } catch (error) {
      this.clear(room.id, closing.generation);
      throw error;
    }
    this.begin(room.id, closing.generation);
    return this.view(room);
  }

  begin(id, generation) {
    Promise.resolve().then(() => this.waitForSpeech(id)).then(() => this.run(id, generation)).catch((error) => {
      this.say('error', `${id} minutes dispatch failed: ${error.message}`);
      try { this.fail(id, generation, '递送失败'); }
      catch (failureError) {
        this.say('error', `${id} could not persist minutes dispatch failure: ${failureError.message}`);
      }
    });
  }

  input(room, generation) {
    const channel = this.channel(room.id);
    const cutoff = Number(this.store.msg.latestId.get(channel).id);
    const rows = this.store.msg.after.all(channel, room.archivedMessageId);
    const transcript = transcriptRows(rows, '(No messages since the previous archive.)');
    const prompt = `[meeting ${room.id}] Topic: ${room.topic}\n` +
      `Messages since the previous archive:\n${transcript}\n\n` +
      'This is a request to write the meeting minutes, not another discussion turn. ' +
      'Your entire reply will be used as the minutes and will end the meeting. ' +
      'Write what was discussed, what was decided, who will do what next, and explicitly say what remains undecided.';
    return { cutoff, prompt, generation, endVersion: this.endVersion(room.id) };
  }

  async run(id, generation) {
    const closing = this.get(id);
    if (!closing || closing.generation !== generation) return false;
    const room = this.getRoom(id);
    if (!room || room.status === 'ended') return false;
    if (!room.members.includes(closing.scribe)) {
      this.fail(id, generation, '不再是会议成员');
      return false;
    }
    const input = this.input(room, generation);
    const freshness = () => {
      const current = this.getRoom(id);
      const stale = !current || current.status === 'ended'
        || !this.matches(id, generation)
        || !current.members.includes(closing.scribe);
      return { skip: stale, reason: 'meeting minutes request is no longer current' };
    };
    const { result, delivery } = await this.deliver(
      id, closing.scribe, 'minutes', input, input.endVersion,
      { source: `meeting:${id}:minutes`, freshness, caller: 'meeting' },
    );
    if (result.skipped === 'stale') return false;
    if (delivery.posted) return true;
    return this.applyReply(
      id, closing.scribe, result.text, generation, input.endVersion,
      result.partial === true || result.interrupted === true,
    );
  }

  applyReply(id, sender, content, generation, endVersion, incomplete = false) {
    const text = String(content || '').trim();
    const room = this.getRoom(id);
    if (!room) return false;
    if (this.endVersion(id) !== endVersion) {
      this.say('info', `${id} discarded ended-cycle minutes reply length=${text.length}`, { agent: sender });
      return false;
    }
    if (!this.matches(id, generation)) {
      if (!text || text === this.skipReply) {
        const kind = text ? 'skip' : 'empty';
        this.say('info', `${id} ignored late minutes ${kind} length=${text.length}`, { agent: sender });
        return false;
      }
      if (room.members.includes(sender)) {
        this.postMessage(room, { role: 'assistant', content: text, sender });
      }
      return false;
    }
    if (incomplete) {
      if (text && room.members.includes(sender)) {
        this.postMessage(room, { role: 'assistant', content: text, sender });
      }
      this.fail(id, generation, '没写完');
      return false;
    }
    if (!text || text === this.skipReply) {
      this.fail(id, generation, text ? '没有写出纪要' : '回话为空');
      return false;
    }
    try {
      this.endMeeting(id, room.initiator, text);
      this.say('info', `${id} minutes accepted length=${text.length}`, { agent: sender });
      return true;
    } catch (error) {
      const current = this.getRoom(id);
      if (current && current.status !== 'ended' && current.members.includes(sender)) {
        this.postMessage(current, { role: 'assistant', content: text, sender });
      }
      this.say('error', `${id} minutes archive failed length=${text.length}: ${error.message}`, { agent: sender });
      this.fail(id, generation, '归档失败');
      return false;
    }
  }

  fail(id, generation, reason, timedOutEntry = null) {
    const closing = timedOutEntry || this.clear(id, generation);
    if (!closing) return false;
    const room = this.getRoom(id);
    if (!room || room.status === 'ended') return false;
    room.status = 'paused';
    const name = this.identity.displayNameOf(closing.scribe) || closing.scribe;
    this.postMessage(room, {
      role: 'system', sender: 'system', error: true,
      content: `${name} 没写成纪要（${reason}），会议没结束`,
    });
    return true;
  }

  detach() {
    for (const entry of this.entries.values()) this.clock.clearTimeout(entry.timer);
    this.entries.clear();
  }
}

module.exports = { MeetingClosing, CLOSING_TIMEOUT_MS, publicMeeting, transcriptRows };
