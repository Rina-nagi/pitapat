import { useEffect } from 'react';

const openSurfaces = new Set();

export function restoreOverlayFocus(target, fallback) {
  (target?.isConnected ? target : fallback)?.focus({ preventScroll: true });
}

export default function useOverlayDismiss({ open, surface, trigger, returnFocusRef = trigger, onClose }) {
  useEffect(() => {
    if (!open || !surface.current) return;
    const node = surface.current, doc = node.ownerDocument;
    const inside = target => node.contains(target) || trigger?.current?.contains(target);
    const heldByInnerOverlay = target => [...openSurfaces].some(other => other !== node && node.contains(other) && other.contains(target));
    let dismissed = false;
    const dismiss = () => {
      if (dismissed) return false;
      dismissed = true;
      onClose();
      return true;
    };
    const outside = event => { if (!inside(event.target)) dismiss(); };
    const escape = event => {
      if (event.key !== 'Escape' || event.defaultPrevented || dismissed) return;
      const targetModal = event.target.closest?.('dialog:modal');
      if (targetModal && targetModal !== node.closest('dialog:modal')) return;
      if (heldByInnerOverlay(event.target)) return;
      const opener = returnFocusRef?.current || trigger?.current;
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      restoreOverlayFocus(opener);
    };
    openSurfaces.add(node);
    doc.addEventListener('pointerdown', outside, true);
    doc.addEventListener('focusin', outside, true);
    doc.addEventListener('keydown', escape);
    return () => {
      openSurfaces.delete(node);
      doc.removeEventListener('pointerdown', outside, true);
      doc.removeEventListener('focusin', outside, true);
      doc.removeEventListener('keydown', escape);
    };
  }, [open, surface, trigger, returnFocusRef, onClose]);
}
