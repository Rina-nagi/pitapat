import React, { useRef, useState } from 'react';
import { GaugeIcon } from '@phosphor-icons/react/dist/csr/Gauge';
import UsageSummary from './UsageSummary.jsx';
import UsageReadout from './UsageReadout.jsx';
import IconButton from './IconButton.jsx';
import ResetCreditRow from './ResetCreditRow.jsx';
import { quotaFor, quotaGroups } from './quotaGroups.js';
import useOverlayDismiss from './useOverlayDismiss.js';
import Tooltip from './Tooltip.jsx';
export { quotaFor };

export default function Usage({ context, quota, quotas, providers, compactions, speed, onConsumeResetCredit, resetCreditTarget, resetCreditPending }) {
  const [open, setOpen] = useState(false);
  const surface = useRef(null), trigger = useRef(null);
  useOverlayDismiss({ open, surface, trigger, onClose: () => setOpen(false) });
  const groups = quotaGroups({ own: quota, quotas, providers });
  return <div className="usage-strip">
    <UsageSummary context={context}><Tooltip><IconButton ref={trigger} className="usage-toggle" aria-label="额度和压缩次数" aria-expanded={open} onClick={() => setOpen(value => !value)}><GaugeIcon size={16} weight="light" aria-hidden="true" /></IconButton></Tooltip></UsageSummary>
    <div ref={surface} className="usage-details" hidden={!open} role="region" aria-label="额度和压缩次数">
      <UsageReadout quota={quota} groups={groups} compactions={compactions} speed={speed}>{open && <ResetCreditRow credits={quota?.resetCredits} onConsume={onConsumeResetCredit} getTarget={resetCreditTarget} pending={resetCreditPending} />}</UsageReadout>
    </div>
  </div>;
}
