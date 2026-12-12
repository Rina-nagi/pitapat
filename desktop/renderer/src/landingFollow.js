const HANDS_ON = ['wheel', 'touchstart', 'pointerdown', 'keydown'];

export default function followLanding(container, target) {
  let following = true, top = null;
  const align = () => {
    if (!following) return;
    target.scrollIntoView({ block: 'start' });
    top = container.scrollTop;
  };
  const sizes = new ResizeObserver(align);
  const members = new MutationObserver(records => {
    for (const record of records) for (const node of record.addedNodes) if (node.nodeType === Node.ELEMENT_NODE) sizes.observe(node);
    align();
  });
  const moved = () => { if (container.scrollTop !== top) release(); };
  const release = () => {
    following = false;
    sizes.disconnect(); members.disconnect();
    for (const name of HANDS_ON) container.removeEventListener(name, release);
    container.removeEventListener('scroll', moved);
  };
  for (const name of HANDS_ON) container.addEventListener(name, release, { passive: true });
  container.addEventListener('scroll', moved, { passive: true });
  for (const child of container.children) sizes.observe(child);
  members.observe(container, { childList: true });
  align();
  return release;
}
