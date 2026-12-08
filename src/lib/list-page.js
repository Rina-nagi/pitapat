'use strict';

function pageLimit(value) {
  const parsed = typeof value === 'number' || typeof value === 'string' ? Number.parseInt(value, 10) : NaN;
  return Number.isNaN(parsed) ? 50 : Math.min(Math.max(parsed, 1), 200);
}

function encodeCursor(payload) {
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function decodeCursor(raw) {
  if (typeof raw !== 'string' || !/^[A-Za-z0-9_-]+$/.test(raw) || raw.length % 4 === 1) return null;
  const decoded = Buffer.from(raw, 'base64url');
  if (decoded.toString('base64url') !== raw) return null;
  try { return JSON.parse(decoded.toString('utf8')); }
  catch { return null; }
}

module.exports = { pageLimit, encodeCursor, decodeCursor };
