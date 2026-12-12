import React from 'react';
import Button from '../src/Button.jsx';
import { callState, useCallDuration } from '../src/callStatus.js';
import useBlobUrl from '../src/call/useBlobUrl.js';
import useTailFit, { TRIMMED } from '../src/call/useTailFit.js';

function Said({ caption }) {
  const said = caption.text.slice(0, caption.spokenTo ?? caption.text.length);
  const { measure, start } = useTailFit({ text: said, prefix: '', lines: 1, layout: 1 });
  return <>
    <span>{start > 0 && TRIMMED}{said.slice(start)}</span>
    <span ref={measure} className="mobile-call-pill-measure" aria-hidden="true" />
  </>;
}

function Status({ phase, label }) {
  const { Icon } = callState(phase);
  return <><Icon size={14} weight="light" aria-hidden="true" /><span>{label}</span></>;
}

export default function MobileCallPill({ summary, avatar, name, onOpen }) {
  const face = useBlobUrl(avatar);
  const duration = useCallDuration(summary.startedAt ?? null, summary.phase);
  const saying = summary.speaking && summary.caption?.side === 'mouse';
  return <Button variant="ghost" className="mobile-call-pill" data-tone={summary.tone ?? undefined} aria-label={`回到和${name}的通话：${summary.label}`} onClick={onOpen}>
    <span className="mobile-call-pill-face">{face ? <img src={face} alt="" /> : <span className="mobile-call-pill-blank" />}<i /></span>
    <span className="mobile-call-pill-text">
      <strong>{name}</strong>
      <span className="mobile-call-pill-line">{saying ? <Said caption={summary.caption} /> : <Status phase={summary.phase} label={summary.label} />}</span>
    </span>
    {duration && <time>{duration}</time>}
  </Button>;
}
