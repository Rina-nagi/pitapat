// The session's own compaction is driven by its context window and its own compaction
// settings. Presenting a 1M-class model with the 256k-class window makes the session behave
// like a 256k-class model under those same settings; it adds no compaction of its own.
const AUTO_COMPACT_MIN_WINDOW = 1_000_000;
const WINDOW = 262_144;

module.exports = function compactionWindow({ nativeWindow, tokens }) {
  if (!Number.isFinite(nativeWindow) || nativeWindow < AUTO_COMPACT_MIN_WINDOW) return null;
  // Requests are sized against the window, so a session that no longer fits keeps its own.
  if (Number.isFinite(tokens) && tokens > WINDOW) return { contextWindow: nativeWindow, fits: false };
  return { contextWindow: WINDOW, fits: true };
};
