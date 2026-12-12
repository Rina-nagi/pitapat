function midSessionChange(rt) {
  return !!rt?.sessionChangeActive && !rt.sessionChangeIsGreeting;
}

module.exports = midSessionChange;
