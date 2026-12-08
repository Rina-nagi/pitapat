const { GroupHub } = require('./group-hub');
const { createSay } = require('./logbook');
const { archiveRoom } = require('./meeting-archive');
const { MeetingClosing, publicMeeting, transcriptRows } = require('./meeting-closing');
const { parseJson, decode, decodeRequest, encode } = require('./meeting-rows');

const SKIP_REPLY = '没有补充';
const END_MARKER = '———— 会议已结束 ————';

function cleanTopic(topic) {
  const clean = String(topic || '').trim();
  if (!clean) throw new TypeError('topic must be a non-empty string');
  return clean;
}

function metadata(row) {
  return parseJson(row.metadata, {});
}

class MeetingService {
  constructor({
    store, identity, manager, dispatcher, meetingsDir, now, idFactory, publishRequest,
    logbook = null, closingClock = globalThis,
  }) {
    this._say = createSay({ logbook, kind: 'meeting' });
    this.store = store;
    this.identity = identity;
    this.manager = manager;
    this.dispatcher = dispatcher;
    this.meetingsDir = meetingsDir;
    this.now = now;
    this.idFactory = idFactory;
    this.publishRequest = publishRequest;
    this.hubs = new Map();
    this.running = new Map();
    this.mentions = new Map();
    this.deliveries = new Map();
    this.versions = new Map();
    this.endVersions = new Map();
    this.closing = new MeetingClosing({
      now, clock: closingClock, identity, store, skipReply: SKIP_REPLY,
      channel: id => this.channel(id),
      getRoom: id => this.get(id),
      view: room => this.view(room),
      endVersion: id => this.endVersions.get(id) || 0,
      waitForSpeech: id => this.waitForClosingSpeech(id),
      deliver: (...args) => this.deliver(...args),
      endMeeting: (...args) => this.end(...args),
      postMessage: (room, message) => this.postAndSave(room, message, null),
      say: (...args) => this._say(...args),
    });
  }

  channel(id) { return `meeting-${id}`; }

  hub(id) {
    if (!this.hubs.has(id)) {
      this.hubs.set(id, GroupHub.room({
        store: this.store,
        archive: null,
        identity: this.identity,
        channel: this.channel(id),
      }));
    }
    return this.hubs.get(id);
  }

  detach() {
    this.closing.detach();
    for (const hub of this.hubs.values()) hub.detach();
    this.hubs.clear();
  }

  get(id) { return decode(this.store.meeting.get.get(id)); }
  view(room) { return publicMeeting(room, this.closing.public(room.id)); }
  list() { return this.store.meeting.all.all().map(decode).map(room => this.view(room)); }

  getMeetingRequest(id) { return decodeRequest(this.store.meetingRequest.get.get(id)); }
  listPendingMeetingRequests() { return this.store.meetingRequest.pending.all().map(decodeRequest); }
  listResolvedMeetingRequests(limit = 50) {
    const parsed = Number.parseInt(limit, 10);
    const capped = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 100) : 50;
    return this.store.meetingRequest.resolved.all(capped).map(decodeRequest);
  }

  requireMeetingRequest(id) {
    const request = this.getMeetingRequest(id);
    if (!request) {
      const error = new Error('meeting request not found');
      error.code = 'meeting_request_not_found';
      throw error;
    }
    return request;
  }

  require(id) {
    const room = this.get(id);
    if (!room) {
      const error = new Error('meeting not found');
      error.code = 'meeting_not_found';
      throw error;
    }
    return room;
  }

  validateMember(id) {
    const member = this.manager.get(id);
    if (!member) {
      const error = new Error(`unknown window "${id}"`);
      error.code = 'unknown_window';
      throw error;
    }
    if (member.transport === 'terminal') {
      const error = new Error(`terminal window "${id}" cannot join meetings because its sidecar reads only the default group`);
      error.code = 'terminal_meeting_unsupported';
      throw error;
    }
    return member;
  }

  requestMembers(requester, members, requireProvided) {
    if (!Array.isArray(members) || (requireProvided && members.length === 0)) {
      throw new TypeError('members must be a non-empty array');
    }
    const normalized = members.map((member) => {
      if (typeof member !== 'string' || !member.trim()) {
        throw new TypeError('members must contain non-empty window ids');
      }
      return this.identity.normalizeAgentId(member.trim());
    });
    const unique = [requester, ...new Set(normalized.filter(member => member !== requester))];
    for (const id of unique) this.validateMember(id);
    return unique;
  }

  publishMeetingRequest(request) {
    this.publishRequest({ type: 'meeting_request', request });
  }

  requestMeeting({ topic, requester, members, reason }) {
    const normalizedTopic = cleanTopic(topic);
    const cleanRequester = this.identity.normalizeAgentId(String(requester || '').trim());
    if (!cleanRequester) throw new TypeError('requester must be a non-empty window id');
    this.validateMember(cleanRequester);
    const cleanMembers = this.requestMembers(cleanRequester, members, true);
    if (this.store.meetingRequest.pendingByRequester.get(cleanRequester)) {
      const error = new Error('you already have a pending meeting request');
      error.code = 'meeting_request_pending';
      throw error;
    }
    const row = {
      id: this.idFactory(),
      topic: normalizedTopic,
      requester: cleanRequester,
      members: JSON.stringify(cleanMembers),
      reason: String(reason || '').trim(),
      created_at: this.now().toISOString(),
    };
    try {
      this.store.meetingRequest.create.run(row);
    } catch (error) {
      if (/UNIQUE constraint failed/.test(error.message)) {
        const conflict = new Error('you already have a pending meeting request');
        conflict.code = 'meeting_request_pending';
        throw conflict;
      }
      throw error;
    }
    const request = this.getMeetingRequest(row.id);
    this.publishMeetingRequest(request);
    return request;
  }

  approveMeetingRequest(id, changes) {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes)) {
      throw new TypeError('approval changes must be an object');
    }
    const current = this.requireMeetingRequest(id);
    if (current.status !== 'pending') {
      const error = new Error('meeting request has already been handled');
      error.code = 'meeting_request_not_pending';
      throw error;
    }
    const topic = cleanTopic(changes.topic === undefined ? current.topic : changes.topic);
    let members;
    if (changes.members === undefined) {
      members = current.members;
      for (const member of members) this.validateMember(member);
    } else {
      members = this.requestMembers(current.requester, changes.members, false);
    }

    let room;
    let opening;
    let request;
    try {
      this.store.transaction(() => {
        room = this.create({ topic, initiator: current.requester, members }, false);
        opening = this.hub(room.id).postRecord({
          role: 'user', sender: 'human', archive: false, broadcast: false,
          content: current.reason
            ? `Meeting request approved. Request reason: ${current.reason}`
            : `Meeting request approved. Begin discussion of "${topic}".`,
        });
        const updated = this.store.meetingRequest.approve.run({
          id, topic, members: JSON.stringify(members), resolved_at: this.now().toISOString(),
          meeting_id: room.id,
        });
        if (updated.changes !== 1) {
          const error = new Error('meeting request has already been handled');
          error.code = 'meeting_request_not_pending';
          throw error;
        }
        request = this.getMeetingRequest(id);
      })();
    } catch (error) {
      if (room && !this.get(room.id)) {
        this.hubs.get(room.id)?.detach();
        this.hubs.delete(room.id);
      }
      throw error;
    }
    this.hub(room.id).broadcastRecord(opening);
    this.publishMeetingUpdate(room.id);
    this.publishMeetingRequest(request);
    this.kick(room.id);
    return { request, room };
  }

  rejectMeetingRequest(id, reason) {
    const current = this.requireMeetingRequest(id);
    if (current.status !== 'pending') {
      const error = new Error('meeting request has already been handled');
      error.code = 'meeting_request_not_pending';
      throw error;
    }
    const cleanReason = String(reason || '').trim();
    let request;
    this.store.transaction(() => {
      const updated = this.store.meetingRequest.reject.run({
        id, resolved_at: this.now().toISOString(), decision_reason: cleanReason || null,
      });
      if (updated.changes !== 1) {
        const error = new Error('meeting request has already been handled');
        error.code = 'meeting_request_not_pending';
        throw error;
      }
      request = this.getMeetingRequest(id);
    })();
    this.publishMeetingRequest(request);
    try {
      const delivery = this.dispatcher.deliverTo(
        request.requester,
        `[meeting request ${request.id}] Your request was rejected by the user. ` +
          (cleanReason ? `Reason: ${cleanReason}` : 'No reason was provided.'),
        { source: `meeting-request:${request.id}:rejected`, caller: 'meeting' },
      );
      Promise.resolve(delivery).catch((error) => {
        this._say('error', `rejection delivery failed: ${error.message}`, { agent: request.requester });
      });
    } catch (error) {
      this._say('error', `rejection delivery failed: ${error.message}`, { agent: request.requester });
    }
    return request;
  }

  publishMeetingUpdate(id) {
    this.publishRequest({ type: 'meeting_update', id });
  }

  save(room, publish = true) {
    this.store.meeting.save.run(encode(room));
    if (publish) this.publishMeetingUpdate(room.id);
  }

  postAndSave(room, message, mutate, publish = true) {
    let record;
    this.store.transaction(() => {
      record = this.hub(room.id).postRecord({ ...message, archive: false, broadcast: false });
      if (mutate) mutate(record);
      this.save(room, false);
    })();
    this.hub(room.id).broadcastRecord(record);
    if (publish) this.publishMeetingUpdate(room.id);
    return record;
  }

  create({ topic, initiator, members }, publish = true) {
    const normalizedTopic = cleanTopic(topic);
    if (!Array.isArray(members) || members.length === 0) throw new TypeError('members must be a non-empty array');
    const unique = [...new Set(members.map(String))];
    for (const id of unique) this.validateMember(id);
    const rawInitiator = String(initiator || 'human').trim();
    const cleanInitiator = rawInitiator === 'human' ? rawInitiator : this.identity.normalizeAgentId(rawInitiator);
    if (!cleanInitiator) throw new TypeError('initiator must be a non-empty string');
    if (cleanInitiator !== 'human' && !unique.includes(cleanInitiator)) {
      throw new TypeError('a window initiator must also be a member');
    }
    const createdAt = this.now().toISOString();
    const room = {
      id: this.idFactory(), topic: normalizedTopic, initiator: cleanInitiator,
      members: unique, status: 'open', createdAt, archiveFile: null,
      archivedMessageId: 0, conclusion: null, conclusionRevision: 0,
      archivedConclusionRevision: 0, nextMember: 0, roundSeen: [], roundSkips: [], cursors: {},
    };
    this.store.meeting.create.run({
      id: room.id, topic: room.topic, initiator: room.initiator,
      members: JSON.stringify(room.members), status: room.status, created_at: room.createdAt,
      next_member: 0, round_seen: '[]', round_skips: '[]', cursors: '{}',
    });
    this.hub(room.id);
    if (publish) this.publishMeetingUpdate(room.id);
    return this.view(room);
  }

  rename(id, topic) {
    const room = this.require(id);
    if (room.status === 'ended' || room.archiveFile) {
      const error = new Error('archived meeting cannot be renamed');
      error.code = 'meeting_archived';
      throw error;
    }
    room.topic = cleanTopic(topic);
    this.save(room);
    return this.view(room);
  }

  addMember(id, memberId) {
    const room = this.require(id);
    this.validateMember(memberId);
    if (!room.members.includes(memberId)) {
      room.members.push(memberId);
      this.save(room);
    }
    return this.view(room);
  }

  removeMember(id, memberId) {
    const room = this.require(id);
    const closing = this.closing.get(id);
    const cancelsClosing = closing?.scribe === memberId;
    this.store.transaction(() => this.removeFromRoom(room, memberId, !cancelsClosing))();
    if (cancelsClosing) this.closing.fail(id, closing.generation, '被移出会议');
    this.bump(id);
    this.kick(id);
    return this.view(this.require(id));
  }

  removeMemberFromAll(memberId) {
    let changed = 0;
    for (const row of this.store.meeting.all.all()) {
      const room = decode(row);
      if (room.members.includes(memberId)) {
        const closing = this.closing.get(room.id);
        const cancelsClosing = closing?.scribe === memberId;
        this.removeFromRoom(room, memberId, !cancelsClosing);
        if (cancelsClosing) this.closing.fail(room.id, closing.generation, '窗口已归档');
        this.bump(room.id);
        changed += 1;
      }
    }
    return changed;
  }

  removeFromRoom(room, memberId, publish = true) {
    const index = room.members.indexOf(memberId);
    if (index < 0) return;
    room.members.splice(index, 1);
    delete room.cursors[memberId];
    room.roundSeen = room.roundSeen.filter(member => member !== memberId);
    room.roundSkips = room.roundSkips.filter(member => member !== memberId);
    if (index < room.nextMember) room.nextMember -= 1;
    if (room.nextMember >= room.members.length) room.nextMember = 0;
    if (room.members.length === 0 && room.status === 'open') room.status = 'paused';
    this.save(room, publish);
  }

  history(id, limit) {
    this.require(id);
    return this.hub(id).history(limit);
  }

  addClient(id, response) {
    this.require(id);
    return this.hub(id).addClient(response);
  }

  pause(id) { return this.closing.pause(this.require(id)); }

  close(id, scribe) { return this.closing.request(this.require(id), scribe); }

  postHuman(id, content) {
    const room = this.require(id);
    const message = String(content || '').trim();
    if (!message) throw new TypeError('message must be a non-empty string');
    const closing = this.closing.get(id);
    if (room.status !== 'open') room.status = 'open';
    room.roundSeen = [];
    room.roundSkips = [];
    const record = this.postAndSave(
      room, { role: 'user', content: message, sender: 'human' }, null, !closing,
    );
    if (closing) {
      this.closing.clear(id, closing.generation);
      this.publishMeetingUpdate(id);
    }
    const targets = this.identity.computeMentionTargets(message, 'human', {}, [], this.manager)
      .filter(member => room.members.includes(member));
    for (const member of targets) this.queueMention(id, member);
    this.kick(id);
    return { room: this.view(room), messageId: record.id };
  }

  postMember(id, sender, content) {
    const room = this.require(id);
    sender = this.identity.normalizeAgentId(sender);
    if (!room.members.includes(sender)) {
      const error = new Error('sender is not a meeting member');
      error.code = 'meeting_sender_not_member';
      throw error;
    }
    const message = String(content || '').trim();
    if (!message) throw new TypeError('content must be a non-empty string');
    const delivery = this.currentDelivery(id, sender);
    if (delivery && delivery.posted) {
      const error = new Error('the active meeting delivery already posted a reply');
      error.code = 'meeting_reply_already_posted';
      throw error;
    }
    if (delivery && (this.endVersions.get(id) || 0) !== delivery.endVersion) {
      const error = new Error('the meeting delivery belongs to an ended meeting');
      error.code = 'meeting_delivery_stale';
      throw error;
    }
    if (delivery?.kind === 'minutes') {
      this.closing.applyReply(id, sender, message, delivery.input.generation, delivery.input.endVersion);
      delivery.posted = true;
      return { room: this.view(this.require(id)), sender };
    }
    if (room.status !== 'open') {
      const error = new Error('meeting is not open');
      error.code = 'meeting_not_open';
      throw error;
    }
    const expected = room.members[room.nextMember];
    const missedMessage = delivery && delivery.kind === 'turn'
      ? this.store.msg.after.all(this.channel(id), delivery.input.cutoff)
        .some(row => metadata(row).sender !== sender)
      : false;
    this.postAndSave(room, { role: 'assistant', content: message, sender }, (record) => {
      if (delivery && delivery.kind === 'mention') {
        room.cursors[sender] = Math.max(
          Number(room.cursors[sender] || 0), Number(delivery.input.cutoff || record.id),
        );
      } else if (delivery && delivery.kind === 'turn') {
        this.advance(room, sender, message, delivery.input.cutoff || record.id, !missedMessage);
      } else {
        this.advance(room, sender, message, record.id);
      }
    });
    if (delivery) delivery.posted = true;
    if (delivery ? delivery.kind === 'turn' : sender === expected) this.bump(id);
    this.kick(id);
    return { room: this.view(room), sender };
  }

  advance(room, sender, content, cursor, countSkip = true) {
    const expected = room.members[room.nextMember];
    if (room.members.includes(sender)) {
      room.cursors[sender] = Math.max(Number(room.cursors[sender] || 0), Number(cursor || 0));
    }
    if (sender !== expected) return;
    if (!room.roundSeen.includes(sender)) room.roundSeen.push(sender);
    if (content === SKIP_REPLY && countSkip && !room.roundSkips.includes(sender)) room.roundSkips.push(sender);
    if (!countSkip) room.roundSkips = room.roundSkips.filter(member => member !== sender);
    room.nextMember = (room.nextMember + 1) % room.members.length;
    if (!room.members.every(member => room.roundSeen.includes(member))) return;
    const everyoneSkipped = room.members.every(member => room.roundSeen.includes(member) && room.roundSkips.includes(member));
    room.roundSeen = [];
    room.roundSkips = [];
    if (everyoneSkipped) room.status = 'paused';
  }

  bump(id) { this.versions.set(id, (this.versions.get(id) || 0) + 1); }
  bumpEnd(id) { this.endVersions.set(id, (this.endVersions.get(id) || 0) + 1); }

  mentionKey(id, member) { return `${id}\0${member}`; }

  currentDelivery(id, member) {
    const deliveries = this.deliveries.get(this.mentionKey(id, member));
    return deliveries && deliveries[deliveries.length - 1];
  }

  async deliver(id, member, kind, input, endVersion, options) {
    const key = this.mentionKey(id, member);
    const delivery = { kind, input, endVersion, posted: false };
    let deliveries = null;
    try {
      const result = await this.dispatcher.deliverTo(member, input.prompt, {
        ...options,
        onStart: () => {
          deliveries = this.deliveries.get(key) || [];
          deliveries.push(delivery);
          this.deliveries.set(key, deliveries);
        },
      });
      return { result, delivery };
    } finally {
      if (deliveries) {
        const index = deliveries.indexOf(delivery);
        if (index >= 0) deliveries.splice(index, 1);
        if (deliveries.length === 0 && this.deliveries.get(key) === deliveries) {
          this.deliveries.delete(key);
        }
      }
    }
  }

  queueMention(id, member) {
    const key = this.mentionKey(id, member);
    const previous = this.mentions.get(key);
    const endVersion = this.endVersions.get(id) || 0;
    let task;
    const delivery = previous
      ? previous.catch(() => {}).then(() => this.runMention(id, member, endVersion))
      : this.runMention(id, member, endVersion);
    task = delivery.catch((error) => {
      this._say('error', `${id} mention dispatch failed: ${error.message}`, { agent: member });
    }).finally(() => {
      if (this.mentions.get(key) === task) this.mentions.delete(key);
    });
    this.mentions.set(key, task);
    return task;
  }

  async waitForRoomMentions(id) {
    const prefix = `${id}\0`;
    let waited = false;
    let pending = [...this.mentions].filter(([key]) => key.startsWith(prefix)).map(([, task]) => task);
    while (pending.length > 0) {
      waited = true;
      await Promise.all(pending);
      pending = [...this.mentions].filter(([key]) => key.startsWith(prefix)).map(([, task]) => task);
    }
    return waited;
  }

  waitForClosingSpeech(id) {
    const prefix = `${id}\0`;
    const pending = [
      ...(this.running.has(id) ? [this.running.get(id)] : []),
      ...[...this.mentions].filter(([key]) => key.startsWith(prefix)).map(([, task]) => task),
    ];
    return Promise.allSettled(pending);
  }

  kick(id) {
    if (this.running.has(id)) return;
    const room = this.get(id);
    if (!room || room.status !== 'open' || room.members.length === 0) return;
    const version = this.versions.get(id) || 0;
    let shouldContinue = false;
    const run = this.runTurn(id).then((result) => {
      shouldContinue = result;
    }).catch((error) => {
      try { this.pauseOnDispatchError(id, error); }
      catch (pauseError) { this._say('error', `${id} could not persist dispatch failure: ${pauseError.message}`); }
    }).finally(() => {
      if (this.running.get(id) === run) this.running.delete(id);
      if (shouldContinue || (this.versions.get(id) || 0) !== version) this.kick(id);
    });
    this.running.set(id, run);
  }

  async runTurn(id) {
    let room = this.require(id);
    const prefix = `${id}\0`;
    const followedMention = [...this.mentions.keys()].some(key => key.startsWith(prefix))
      ? await this.waitForRoomMentions(id)
      : false;
    room = this.require(id);
    if (room.status !== 'open' || room.members.length === 0) return false;
    const member = room.members[room.nextMember];
    const version = this.versions.get(id) || 0;
    const endVersion = this.endVersions.get(id) || 0;
    const input = this.turnInput(room, member, followedMention);
    if (!input) return false;
    const freshness = () => {
      const current = this.get(id);
      const stale = !current || current.status !== 'open'
        || (this.versions.get(id) || 0) !== version
        || (this.endVersions.get(id) || 0) !== endVersion
        || current.members[current.nextMember] !== member;
      return { skip: stale, reason: 'meeting turn is no longer current' };
    };
    const { result, delivery } = await this.deliver(
      id, member, 'turn', input, endVersion, { source: `meeting:${id}`, freshness, caller: 'meeting' },
    );
    const current = this.get(id);
    if (!current || current.status === 'ended' || (this.endVersions.get(id) || 0) !== endVersion) return false;
    if (result.skipped === 'stale') return false;
    if (delivery.posted) return true;
    const content = String(result.text || `(${this.identity.displayNameOf(member) || member} returned nothing)`).trim();
    const missedMessage = this.store.msg.after.all(this.channel(id), input.cutoff)
      .some(row => metadata(row).sender !== member);
    this.postAndSave(current, { role: 'assistant', content, sender: member }, (record) => {
      this.advance(current, member, content, input.cutoff || record.id, !missedMessage);
    });
    return true;
  }

  turnInput(room, member, allowEmpty = false) {
    const cutoff = Number(this.store.msg.latestId.get(this.channel(room.id)).id);
    const cursor = Number(room.cursors[member] || 0);
    const rows = this.store.msg.after.all(this.channel(room.id), cursor)
      .filter(row => metadata(row).sender !== member);
    if (rows.length === 0 && !allowEmpty) return null;
    const transcript = transcriptRows(rows, '(No new messages since your previous turn.)');
    const prompt = `[meeting ${room.id}] Topic: ${room.topic}\n` +
      `New messages since your previous turn:\n${transcript}\n\n` +
      `Reply with your contribution. Reply exactly "${SKIP_REPLY}" when you have nothing to add.`;
    return { cutoff, prompt };
  }

  async runMention(id, member, endVersion) {
    const room = this.require(id);
    if (room.status === 'ended' || (this.endVersions.get(id) || 0) !== endVersion
        || !room.members.includes(member)) return false;
    const input = this.turnInput(room, member);
    if (!input) return false;
    const freshness = () => {
      const current = this.get(id);
      const stale = !current || current.status === 'ended'
        || (this.endVersions.get(id) || 0) !== endVersion
        || !current.members.includes(member);
      return { skip: stale, reason: 'meeting mention is no longer current' };
    };
    const { result, delivery } = await this.deliver(
      id, member, 'mention', input, endVersion,
      { source: `meeting:${id}:mention`, freshness, caller: 'meeting' },
    );
    const current = this.get(id);
    if (!current || current.status === 'ended' || (this.endVersions.get(id) || 0) !== endVersion
        || result.skipped === 'stale') return false;
    if (delivery.posted) return true;
    const content = String(result.text || `(${this.identity.displayNameOf(member) || member} returned nothing)`).trim();
    this.postAndSave(current, { role: 'assistant', content, sender: member }, (record) => {
      if (current.members.includes(member)) {
        current.cursors[member] = Math.max(
          Number(current.cursors[member] || 0), Number(input.cutoff || record.id),
        );
      }
    });
    return true;
  }

  pauseOnDispatchError(id, error) {
    const room = this.get(id);
    if (!room || room.status !== 'open') return;
    room.status = 'paused';
    this.postAndSave(room, {
      role: 'system', sender: 'system', error: true,
      content: `(meeting dispatch paused: ${error.message})`,
    }, null);
  }

  end(id, sender, conclusion) {
    const room = this.require(id);
    sender = sender === 'human' ? sender : this.identity.normalizeAgentId(sender);
    if (sender !== room.initiator) {
      const error = new Error('only the meeting initiator can end it');
      error.code = 'meeting_initiator_required';
      throw error;
    }
    const text = String(conclusion || '').trim();
    if (!text) throw new TypeError('conclusion must be a non-empty string');
    if (room.status === 'ended') {
      const error = new Error('meeting has already ended');
      error.code = 'meeting_already_ended';
      throw error;
    }
    this.bump(id);
    let marker;
    const pathWritten = this.persistArchive(room, () => {
      marker = this.hub(id).postRecord({
        role: 'system', content: END_MARKER, sender: 'system', archive: false, broadcast: false,
      });
      room.status = 'ended';
      room.conclusion = text;
      room.conclusionRevision += 1;
    }, false);
    this.bumpEnd(id);
    this.closing.clear(id);
    this.publishMeetingUpdate(id);
    this.hub(id).broadcastRecord(marker);
    return { room: this.view(room), path: pathWritten };
  }

  archive(id) {
    const room = this.require(id);
    if (!room.archiveFile) {
      const error = new Error('meeting has not been ended and archived yet');
      error.code = 'meeting_not_archived';
      throw error;
    }
    const pathWritten = this.persistArchive(room);
    return { room: this.view(room), path: pathWritten };
  }

  persistArchive(room, mutate = null, publish = true) {
    let written = null;
    try {
      this.store.transaction(() => {
        if (mutate) mutate();
        written = archiveRoom({
          store: this.store, meetingsDir: this.meetingsDir,
          channel: id => this.channel(id), metadata,
        }, room, this.now());
        this.save(room, false);
      })();
      if (publish) this.publishMeetingUpdate(room.id);
      return written.path;
    } catch (error) {
      if (!written) throw error;
      try {
        written.rollback();
      } catch (rollbackError) {
        throw new Error(`${error.message}; archive rollback failed: ${rollbackError.message}`);
      }
      throw error;
    }
  }
}

module.exports = { MeetingService, SKIP_REPLY, END_MARKER };
