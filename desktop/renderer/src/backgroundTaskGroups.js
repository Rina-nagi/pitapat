export default function backgroundTaskGroups(messages) {
  const grouped = [];
  for (const message of messages) {
    const event = message.backgroundTask, previous = grouped.at(-1);
    if (event?.action !== 'started') grouped.push(message);
    else if (previous?.backgroundTask?.action === 'started' && previous.backgroundTask.sessionId === event.sessionId) previous.backgroundTaskGroup.push(event);
    else grouped.push({ ...message, backgroundTaskGroup: [event] });
  }
  return grouped;
}
