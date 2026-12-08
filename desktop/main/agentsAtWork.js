function agentsAtWork(statuses) {
  return Object.values(statuses).filter(({ state }) => state === 'busy' || state === 'starting');
}

module.exports = agentsAtWork;