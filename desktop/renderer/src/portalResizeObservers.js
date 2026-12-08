const bindingsByNode = new WeakMap();

export function observeInNodeWindow(node, connect) {
  const bindings = bindingsByNode.get(node) ?? new Set();
  let disconnect = connect(node.ownerDocument.defaultView);
  const binding = {
    disconnect: () => disconnect(),
    reconnect: () => { disconnect = connect(node.ownerDocument.defaultView); },
  };
  bindings.add(binding);
  bindingsByNode.set(node, bindings);
  return () => { binding.disconnect(); bindings.delete(binding); };
}

export function movePortal(node, destination) {
  const from = node.ownerDocument, to = destination.ownerDocument;
  const focused = node.contains(from.activeElement) ? from.activeElement : null;
  const descendants = [...node.querySelectorAll('*')];
  const positions = descendants.map(element => [element, element.scrollTop, element.scrollLeft]);
  const bindings = from === to ? [] : [node, ...descendants].flatMap(element => [...(bindingsByNode.get(element) ?? [])]);
  for (const binding of bindings) binding.disconnect();
  destination.append(to.adoptNode(node));
  focused?.focus({ preventScroll: true });
  const restore = () => { for (const [element, top, left] of positions) { element.scrollTop = top; element.scrollLeft = left; } };
  restore();
  for (const link of to.querySelectorAll('link[rel="stylesheet"]')) if (!link.sheet) link.addEventListener('load', restore, { once: true });
  for (const binding of bindings) binding.reconnect();
}
