'use strict';

const RUNNING = new Set(['busy', 'waiting_approval']);
const ENDED = new Set(['idle', 'error', 'stopped']);
const MODEL_FAILED = '这一轮没跑完。';

class CallVoice {
  constructor({ id, feed, sendAudio, latency, nextOrder }) {
    this.id = id;
    this.feed = feed;
    this.sendAudio = sendAudio;
    this.latency = latency;
    this.nextOrder = nextOrder;
    this.speaker = null;
    this.turns = new Map();
    this.bySegment = new Map();
    this.current = null;
    this.count = 0;
    this.running = false;
    this.awaiting = false;
    this.askedBy = null;
    this.ready = false;
    this.phase = null;
    this.gone = false;
  }

  useSpeaker(speaker) { this.speaker = speaker; }

  start() {
    this.ready = true;
    this.updatePhase();
  }

  view(turn) {
    return {
      id: turn.id, side: 'mouse', at: turn.at, text: turn.text, tools: [...turn.tools],
      ...(turn.thinking && !turn.text ? { thinking: true } : {}),
      ...(turn.askedBy?.messageId != null ? { messageId: turn.askedBy.messageId } : {}),
      ...(turn.interrupted ? { interrupted: true } : {}),
      ...(turn.stopped ? { stopped: true } : {}),
      ...(turn.away ? { away: true } : {}),
      ...(turn.error ? { error: turn.error } : {}),
      ...(turn.textDone && turn.spoken ? {} : { spokenTo: turn.spokenTo }),
    };
  }

  show(turn) { this.feed({ type: 'turn', turn: this.view(turn) }); }

  open(turnId = null) {
    const turn = {
      id: `${this.id}-m${++this.count}`, turnId, order: this.nextOrder(), askedBy: this.askedBy, at: Date.now(),
      text: '', thinking: true, tools: [], toolNames: new Map(), spokenTo: 0, lastSpoken: '',
      interrupted: false, stopped: false, silent: false, away: false, error: null,
      segment: null, speaking: false, textDone: false, spoken: false,
    };
    this.turns.set(turn.id, turn);
    this.current = turn;
    return turn;
  }

  turnFor(turnId) {
    const turn = this.current;
    if (turn && (turnId == null || turn.turnId == null || turn.turnId === turnId)) {
      turn.turnId ??= turnId ?? null;
      return turn;
    }
    return this.open(turnId ?? null);
  }

  onWindow(event) {
    if (event.type === 'state') this.state(event.state);
    else if (event.type === 'chunk') this.chunk(event);
    else if (event.type === 'text:end') this.current?.segment?.flush();
    else if (event.type === 'thinking') this.thinking(event);
    else if (event.type === 'tool') this.tool(event);
    else if (event.type === 'error') this.failed(event);
  }

  state(state) {
    if (RUNNING.has(state) && !this.running) {
      this.running = true;
      this.awaiting = false;
      this.feed({ type: 'running', running: true });
      this.show(this.current || this.open());
    } else if (ENDED.has(state) && this.running) {
      this.running = false;
      this.feed({ type: 'running', running: false });
      if (this.current) this.finish(this.current);
    }
    this.updatePhase();
  }

  chunk({ text, turnId }) {
    if (typeof text !== 'string' || !text) return;
    const turn = this.turnFor(turnId);
    turn.text += text;
    turn.thinking = false;
    if (!turn.interrupted) this.latency.mark('firstChar');
    this.segmentOf(turn)?.write(text);
    this.show(turn);
    this.updatePhase();
  }

  thinking(event) {
    if (event.phase !== 'start') return;
    const turn = this.turnFor(event.turnId);
    turn.thinking = true;
    this.show(turn);
  }

  tool(event) {
    const turn = this.turnFor(event.turnId);
    if (event.phase === 'start') turn.toolNames.set(event.id, event.name);
    if (event.phase !== 'end') return;
    const name = event.name || turn.toolNames.get(event.id);
    if (name) turn.tools.push(name);
    this.show(turn);
  }

  failed(event) {
    const turn = this.current || this.open();
    turn.error = { kind: 'model', message: event.text || MODEL_FAILED };
    turn.thinking = false;
    this.awaiting = false;
    this.show(turn);
    this.updatePhase();
  }

  refused(message, askedBy) {
    const turn = this.open();
    turn.askedBy = askedBy;
    this.current = null;
    Object.assign(turn, { thinking: false, textDone: true, spoken: true, error: { kind: 'model', message } });
    this.awaiting = false;
    this.show(turn);
    this.updatePhase();
  }

  segmentOf(turn) {
    if (turn.segment || turn.silent || turn.away || !this.speaker) return turn.segment;
    if (this.gone) {
      turn.away = true;
      return null;
    }
    turn.segment = this.speaker.segment();
    this.bySegment.set(turn.segment.id, turn);
    return turn.segment;
  }

  finish(turn) {
    turn.textDone = true;
    turn.thinking = false;
    if (this.current === turn) this.current = null;
    if (turn.segment?.live) turn.segment.end();
    else if (!turn.segment) turn.spoken = !turn.silent && !turn.away;
    this.show(turn);
  }

  onSpeaker(event) {
    if (event.type === 'sending') { this.latency.mark('speakSent'); return; }
    const turn = this.bySegment.get(event.segment);
    if (!turn) return;
    if (event.type === 'audio') this.audio(turn, event.pcm);
    else if (event.type === 'sentence') this.sentence(turn, event);
    else if (event.type === 'done') this.spoke(turn, { spoken: true });
    else if (event.type === 'error') this.spoke(turn, { error: { kind: 'speak', message: event.message } });
  }

  audio(turn, pcm) {
    if (!turn.speaking) {
      turn.speaking = true;
      this.latency.mark('firstAudio');
      this.updatePhase();
    }
    this.sendAudio(pcm);
  }

  sentence(turn, { end, text }) {
    turn.spokenTo = end;
    if (text) turn.lastSpoken = text;
    this.show(turn);
  }

  spoke(turn, change) {
    this.bySegment.delete(turn.segment.id);
    Object.assign(turn, { speaking: false }, change);
    this.show(turn);
    this.updatePhase();
  }

  // 只有念着或排着字的段才算被打断；鼠还在想、一个字没吐时她出声不算。
  interrupt() {
    const live = [...this.bySegment.values()].filter(turn => turn.segment.live && turn.text);
    if (!live.length) return null;
    for (const turn of live) this.silence(turn, { interrupted: true });
    this.feed({ type: 'audio:clear' });
    this.updatePhase();
    const said = live.at(-1).lastSpoken;
    return said ? `（你刚才念到「${said}」被打断了）` : '';
  }

  silence(turn, change) {
    if (turn.segment) {
      turn.segment.stop();
      this.bySegment.delete(turn.segment.id);
    }
    Object.assign(turn, { speaking: false }, change);
    if (!turn.silent) this.show(turn);
  }

  stop() {
    const live = [...this.bySegment.values()];
    for (const turn of live) this.silence(turn, { stopped: true });
    if (live.length) this.feed({ type: 'audio:clear' });
    this.updatePhase();
  }

  silenceFrom(order) {
    let cut = false;
    for (const turn of [...this.turns.values()]) {
      if (turn.order < order) continue;
      cut ||= Boolean(turn.segment && this.bySegment.has(turn.segment.id));
      this.silence(turn, { silent: true });
      this.turns.delete(turn.id);
    }
    if (cut) this.feed({ type: 'audio:clear' });
    this.updatePhase();
  }

  // 她走开了：正在念的停在这里，之后的字照常落记录、一个字都不念，回来也不接着念。
  away() {
    this.gone = true;
    for (const turn of [...this.bySegment.values()]) this.silence(turn, { away: true });
    this.updatePhase();
  }

  back() { this.gone = false; }

  views() {
    return [...this.turns.values()].map(turn => ({ order: turn.order, turn: this.view(turn) }));
  }

  replay() {
    this.feed({ type: 'running', running: this.running });
    this.phase = null;
    this.updatePhase();
  }

  asked(meTurn) {
    this.askedBy = meTurn;
    this.awaiting = true;
    this.updatePhase();
  }

  // 她那句进了正在跑的这一轮：之后的字是回她这句的，另起一个气泡、另开一段念。
  delivered(meTurn) {
    const turn = this.current;
    if (!turn) return;
    if (!turn.text && !turn.tools.length) {
      turn.askedBy = meTurn;
      return;
    }
    turn.closed = true;
    this.finish(turn);
  }

  // 重试的回话接着写进出错的那个气泡里，⛔ 另起一个。
  retry(turnId) {
    const turn = this.turns.get(turnId);
    if (turn?.error?.kind !== 'model' || !turn.askedBy) return null;
    if (turn.segment) {
      turn.segment.stop();
      this.bySegment.delete(turn.segment.id);
    }
    Object.assign(turn, {
      turnId: null, text: '', thinking: true, tools: [], toolNames: new Map(), spokenTo: 0, lastSpoken: '',
      interrupted: false, stopped: false, away: false, error: null, segment: null, speaking: false, textDone: false, spoken: false,
    });
    this.current = turn;
    this.show(turn);
    return turn.askedBy;
  }

  phaseNow() {
    const turns = [...this.bySegment.values()];
    if (turns.some(turn => turn.speaking)) return 'speak';
    if (this.running || this.awaiting || turns.some(turn => turn.text && turn.segment.live)) return 'think';
    return 'listen';
  }

  updatePhase() {
    if (!this.ready) return;
    const phase = this.phaseNow();
    if (phase === this.phase) return;
    this.phase = phase;
    this.feed({ type: 'phase', phase });
  }

  close() {
    this.ready = false;
    for (const turn of [...this.bySegment.values()]) turn.segment.stop();
    this.bySegment.clear();
  }
}

module.exports = CallVoice;
