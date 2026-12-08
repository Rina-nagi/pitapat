async function providerWindows(request, provider) {
  if (typeof request !== 'function') throw new TypeError('request is required');
  if (typeof provider !== 'string' || !provider.trim()) throw new TypeError('provider must be a non-empty string');
  const seats = [];
  let cursor = null;
  do {
    const page = await request(`/api/agents/seats?limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    seats.push(...page.seats);
    cursor = page.nextCursor;
  } while (cursor);
  return seats.filter(seat => seat.runner === 'pi' && seat.pi?.provider === provider)
    .map(seat => ({ id: seat.id, name: seat.displayName }));
}

module.exports = providerWindows;
