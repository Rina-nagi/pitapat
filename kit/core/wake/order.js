module.exports = function orderWakeContext(messages) {
  const wakeIndex = messages.findIndex(
    (message) => message.role === 'custom' && message.customType === 'wake-context',
  );
  if (wakeIndex < 1 || messages[wakeIndex - 1].role !== 'user') return messages;

  const ordered = [...messages];
  [ordered[wakeIndex - 1], ordered[wakeIndex]] = [ordered[wakeIndex], ordered[wakeIndex - 1]];
  return ordered;
};
