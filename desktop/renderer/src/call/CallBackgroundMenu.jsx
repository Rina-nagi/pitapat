import React, { useEffect, useRef, useState } from 'react';
import { ImageIcon } from '@phosphor-icons/react/dist/csr/Image';
import IconButton from '../IconButton.jsx';
import Button from '../Button.jsx';
import Tooltip from '../Tooltip.jsx';
import useOverlayDismiss, { restoreOverlayFocus } from '../useOverlayDismiss.js';

export default function CallBackgroundMenu({ background }) {
  const [open, setOpen] = useState(false);
  const surface = useRef(null), trigger = useRef(null), returnAfterBusy = useRef(false);
  useOverlayDismiss({ open, surface, trigger, onClose: () => setOpen(false) });
  useEffect(() => { if (open) surface.current?.querySelector('[role^="menuitem"]')?.focus(); }, [open]);
  useEffect(() => {
    if (background.busy || !returnAfterBusy.current) return;
    returnAfterBusy.current = false;
    if (document.activeElement === document.body) restoreOverlayFocus(trigger.current);
  }, [background.busy]);
  const pick = action => { setOpen(false); returnAfterBusy.current = true; action(); };
  return <div className="call-menu-anchor">
    <Tooltip><IconButton ref={trigger} className="call-glass-button" aria-label="换背景" aria-haspopup="menu" aria-expanded={open} disabled={!background.available || background.busy} onClick={() => setOpen(!open)}><ImageIcon size={18} weight="light" aria-hidden="true" /></IconButton></Tooltip>
    {open && <div ref={surface} className="call-menu" role="menu" aria-label="通话背景">
      <Button variant="menu" size="compact" role="menuitem" onClick={() => pick(background.choose)}><ImageIcon size={16} weight="light" aria-hidden="true" />选择图片…</Button>
      <Button variant="menu" size="compact" role="menuitemradio" aria-checked={!background.custom} onClick={() => pick(background.reset)}>用默认背景</Button>
    </div>}
  </div>;
}
