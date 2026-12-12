import { useEffect, useRef, useState } from 'react';
import useOverlayDismiss, { restoreOverlayFocus } from './useOverlayDismiss.js';

export default function useConversationMenu({ trigger, scope, active }) {
  const [open, setOpen] = useState(false), surface = useRef(null);
  const shown = open && active, close = () => setOpen(false);
  useEffect(() => { setOpen(false); }, [scope, active]);
  useOverlayDismiss({ open: shown, surface, trigger, onClose: close });
  const choose = action => { restoreOverlayFocus(trigger.current); close(); action(); };
  return { open: shown, surface, choose, toggle: () => setOpen(value => !value) };
}
