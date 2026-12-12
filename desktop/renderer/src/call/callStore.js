const initialState = Object.freeze({
  phase: 'connect', startedAt: null, muted: false, running: false, turns: Object.freeze([]), problem: null, connection: Object.freeze({ state: 'ok' }),
});

function withTurn(turns, turn) {
  const index = turns.findIndex(item => item.id === turn.id);
  if (index < 0) return Object.freeze([...turns, Object.freeze({ ...turn })]);
  return Object.freeze(turns.map((item, at) => at === index ? Object.freeze({ ...turn }) : item));
}

function withAwayMark(turns, seconds) {
  const id = `away-${turns.filter(turn => turn.side === 'away').length + 1}`;
  return Object.freeze([...turns, Object.freeze({ id, side: 'away', seconds })]);
}

function withoutRound(turns, messageId) {
  const index = turns.findIndex(turn => turn.messageId === messageId);
  return index < 0 ? turns : Object.freeze(turns.slice(0, index));
}

const reducers = {
  connected: (state, event) => ({ startedAt: event.at }),
  phase: (state, event) => ({ phase: event.phase }),
  turn: (state, event) => ({ turns: withTurn(state.turns, event.turn) }),
  muted: (state, event) => ({ muted: event.muted === true }),
  running: (state, event) => ({ running: event.running === true }),
  problem: (state, event) => ({ problem: event.problem ? Object.freeze({ ...event.problem }) : null }),
  connection: (state, event) => ({ connection: Object.freeze({ ...event.connection }) }),
  retracted: (state, event) => ({ turns: withoutRound(state.turns, event.messageId) }),
  away: (state, event) => ({ turns: withAwayMark(state.turns, event.seconds) }),
};

const lineTroubles = Object.freeze({ dropped: 'dropped', reconnecting: 'retry', back: 'back', micfail: 'micfail', lost: 'lost' });

export function reduceCall(state, event) {
  const reduce = reducers[event?.type];
  return reduce ? Object.freeze({ ...state, ...reduce(state, event) }) : state;
}

export function phaseOf(state) {
  if (state.problem) return state.problem.kind === 'model-downloading' ? 'wait' : 'failed';
  if (Object.hasOwn(lineTroubles, state.connection.state)) return lineTroubles[state.connection.state];
  return state.muted ? 'muted' : state.phase;
}

export function createCallStore() {
  let state = initialState;
  const listeners = new Set(), intents = new Set();
  return Object.freeze({
    get: () => state,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    feed(event) {
      const next = reduceCall(state, event);
      if (next === state) return;
      state = next;
      for (const listener of listeners) listener();
    },
    send(intent) { for (const listener of intents) listener(Object.freeze({ ...intent })); },
    onIntent(listener) { intents.add(listener); return () => intents.delete(listener); },
  });
}
