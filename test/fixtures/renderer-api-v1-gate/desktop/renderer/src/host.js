export const pair = (origin, fetchImpl) => fetchImpl(`${origin}/api/phone/pair`, { method: 'POST' });
