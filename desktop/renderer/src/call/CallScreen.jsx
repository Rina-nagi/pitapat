import React, { useState } from 'react';
import { ArrowsInSimpleIcon } from '@phosphor-icons/react/dist/csr/ArrowsInSimple';
import IconButton from '../IconButton.jsx';
import Tooltip from '../Tooltip.jsx';
import RoundConfirmDialog from '../RoundConfirmDialog.jsx';
import CallLens from './CallLens.jsx';
import CallWho from './CallWho.jsx';
import CallBanner from './CallBanner.jsx';
import CallProblem from './CallProblem.jsx';
import CallTurns from './CallTurns.jsx';
import CallControls from './CallControls.jsx';
import CallBackgroundMenu from './CallBackgroundMenu.jsx';
import { controlsOf } from './callSummary.js';
import './call.css';

const Empty = () => <span aria-hidden="true" />;

function WindowTop({ slim, who, minimize, background }) {
  return <header className={`call-top${slim ? ' slim' : ''}`}>
    {minimize}
    {slim ? who : <span className="call-grip" aria-hidden="true" />}
    <CallBackgroundMenu background={background} />
  </header>;
}

function PageTop({ slim, who, minimize, ended }) {
  return <header className={`call-top${slim ? ' slim' : ''}`}>
    {slim && <Empty />}
    {slim && who}
    {ended ? <Empty /> : minimize}
  </header>;
}

export default function CallScreen({ name, avatar, state, phase, send, can, hint, layout, notice, onDismissNotice, onMinimize, background, retract }) {
  const [slim, setSlim] = useState(false);
  const big = !state.turns.length && !state.problem;
  const who = <CallWho name={name} avatar={avatar} phase={phase} speaking={state.phase === 'speak'} startedAt={state.startedAt} big={big && !slim} />;
  const minimize = <Tooltip><IconButton className="call-glass-button" aria-label="最小化" onClick={onMinimize}><ArrowsInSimpleIcon size={18} weight="light" aria-hidden="true" /></IconButton></Tooltip>;
  const page = layout === 'page';
  const Frame = page ? 'div' : 'main';
  return <Frame className={`call${background.url ? ' on-photo' : ''}`} aria-label={`和${name}通话`} {...(page ? { role: 'dialog', 'aria-modal': true } : {})}>
    <CallLens />
    <div className={`call-bg${background.url ? ' photo' : ''}`} style={background.url ? { '--call-photo': `url("${background.url}")` } : undefined} />
    {page
      ? <PageTop slim={slim} who={who} minimize={minimize} ended={controlsOf(phase, retract).ended} />
      : <WindowTop slim={slim} who={who} minimize={minimize} background={background} />}
    {!slim && who}
    <CallBanner connection={state.connection} notice={notice} onDismissNotice={onDismissNotice} send={send} />
    {state.problem ? <CallProblem problem={state.problem} can={can} send={send} /> : <CallTurns hint={hint} turns={state.turns} name={name} can={can} send={send} slim={slim} onSlim={setSlim} />}
    <CallControls phase={phase} muted={state.muted} send={send} retract={retract} />
    {retract.confirm && <RoundConfirmDialog action="retract" after={retract.confirm.after} restoresDraft={false} pending={retract.pending} titleId="call-retract-title" onConfirm={retract.retract} onClose={retract.cancel} />}
  </Frame>;
}
