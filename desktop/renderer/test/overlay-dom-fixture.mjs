import { controlNodes } from './control-fixture.mjs';

const scopes = new WeakMap();

export function overlayDocument(source) {
  const document = { documentElement: { clientWidth: 900, clientHeight: 640 }, addEventListener() {}, removeEventListener() {}, ...source };
  if (!document.documentElement.style) {
    const properties = new Map();
    document.documentElement.style = {
      setProperty(name, value) { properties.set(name, value); },
      removeProperty(name) {
        const value = properties.get(name) ?? '';
        properties.delete(name);
        return value;
      },
    };
  }
  document.body ||= { isConnected: true, focus() { document.activeElement = this; } };
  document.activeElement ||= document.body;
  return document;
}

export function bindOverlayRefs(tree, document) {
  const elements = controlNodes(tree).filter(node => typeof node.type === 'string'), native = [];
  for (const element of elements) {
    const ref = element.props.ref;
    let node = ref?.current;
    if (!node) {
      node = {
        ownerDocument: document, style: {}, isConnected: true, open: false,
        focus() { document.activeElement = this; }, select() {},
        showModal() { this.open = true; }, close() { this.open = false; },
        showPopover() { this.open = true; }, hidePopover() { this.open = false; },
        matches(selector) { if (selector !== ':popover-open') throw Error(`Unsupported fixture selector: ${selector}`); return this.open; },
        contains(target) { return scopes.get(this).some(entry => entry.node === target); },
        getBoundingClientRect() { return { left: 0, bottom: 0, width: 168, height: 90 }; },
        querySelector(selector) { return this.querySelectorAll(selector)[0] || null; },
        querySelectorAll(selector) {
          const current = scopes.get(this);
          if (selector === 'button' || selector === 'button:not(:disabled)') return current.filter(entry => entry.element.type === 'button' && (selector === 'button' || !entry.element.props.disabled)).map(entry => entry.node);
          if (selector === 'input:not([type="hidden"]):not(:disabled), textarea:not(:disabled), select:not(:disabled)') return current.filter(entry => ['input', 'textarea', 'select'].includes(entry.element.type) && !entry.element.props.disabled && entry.element.props.type !== 'hidden').map(entry => entry.node);
          throw Error(`Unsupported fixture selector: ${selector}`);
        },
      };
      scopes.set(node, native);
    } else if (scopes.has(node)) scopes.set(node, native);
    if (ref) {
      if (typeof ref !== 'object') throw Error('Overlay fixture requires an object ref');
      ref.current = node;
    }
    native.push({ element, node });
  }
}
