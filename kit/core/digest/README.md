# Digest

This block owns excerpts, headers, validation, handoff files, directory indexes, and tail comparison for the two digest forms. It does not own sessions, wake state, hats, or any fixed filesystem path. Files in this block may depend only on other files in the same block and Node.js built-ins; `kit/pi/` may call its public exports.
