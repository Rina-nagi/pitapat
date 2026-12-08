function rosterListView(reply) {
  if (!reply.ok || !Array.isArray(reply.data?.roster)) return reply;
  return { ...reply, data: { ...reply.data, roster: reply.data.roster.filter(row => !row.collected) } };
}

module.exports = { rosterListView };
