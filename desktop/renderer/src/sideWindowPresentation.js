export function sideWindowPresentation(sides, { id, name }) {
  const side = Array.isArray(sides) ? sides.find(item => id === undefined ? item.displayName === name : item.id === id) : undefined;
  return side?.mouseName ? { name: side.mouseName, thread: side.side?.parentThread, brain: side.brain, effort: side.effort } : { name, thread: undefined };
}
