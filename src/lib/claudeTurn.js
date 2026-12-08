function claudeTurn(signal) {
  if (signal.type === 'background:turn-start') {
    if (this.currentJob || this._backgroundTurn) return true;
    const ticket = this._interjections.find(ticket => ticket.awaitingClaudeTurn);
    this._clearClaudeFollowupWaitTimer();
    if (ticket) this._startInterjectionTurn(ticket);
    else if (this._claudeFollowupsPending.length) {
      this._startBackgroundTurn(this._claudeFollowupsPending.shift(), false, signal.boundary);
    } else this._startBackgroundTurn(undefined, true, signal.boundary);
    return true;
  }

  const turn = this._backgroundTurn;
  const unseen = turn && !turn._turn;
  const ending = ['done', 'failure'].includes(signal.type);
  if ((signal.emptyNotification && (this.currentJob || !turn || unseen))
      || (unseen && ending && (turn._interrupted || signal.type === 'failure' || !signal.text))) {
    this._say('info', signal.emptyNotification ? 'ignored Claude zero-turn empty notification result'
      : `ignored Claude unseen background turn (${turn._interrupted ? 'interrupted' : signal.type}: ${signal.message || 'empty result'})`);
    if (!this.currentJob && turn) {
      this._backgroundTurn = null;
      this.turnWatchdogs.clear();
      this._finishTurnState();
    }
    return true;
  }

  const content = ['thinking', 'tool'].includes(signal.type)
    || (signal.type === 'delta' && signal.text) || (signal.type === 'text:end' && signal.content)
    || (signal.type === 'done' && signal.text);
  if (unseen && content) {
    if (turn._interrupted) return true;
    this._beginTurnRecord(turn);
    this._logTurnStart(turn);
    this._emitActivity('waiting_model', turn);
  }
  return false;
}

module.exports = claudeTurn;
