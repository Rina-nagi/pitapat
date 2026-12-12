import React, { Fragment, useLayoutEffect, useRef } from 'react';
import { ArrowDownIcon } from '@phosphor-icons/react/dist/csr/ArrowDown';
import Button from '../Button.jsx';
import useScrollFollow from '../scrollFollow.js';
import { messageTime } from '../timeText.js';
import CallTurn from './CallTurn.jsx';

const TIME_GAP_MS = 5 * 60 * 1000;

function useSlimHeader(scrollRef, count, slim, onSlim) {
  const seen = useRef(count);
  useLayoutEffect(() => {
    const shrank = count < seen.current;
    seen.current = count;
    if (slim && shrank) { onSlim(false); return; }
    const node = scrollRef.current;
    if (!slim && node && node.scrollHeight > node.clientHeight) onSlim(true);
  });
}

export default function CallTurns({ hint, turns, name, can, send, slim, onSlim }) {
  const follow = useScrollFollow({ items: turns, idOf: turn => turn.id, anchorSelector: '[data-call-turn]', stickDeps: [turns.at(-1)] });
  useSlimHeader(follow.scrollRef, turns.length, slim, onSlim);
  return <>
    <section ref={follow.scrollRef} className="call-log" aria-label="通话记录" tabIndex={0} onScroll={follow.onScroll} onWheel={follow.onWheel} onTouchStart={follow.onTouchStart} onTouchEnd={follow.onTouchEnd} onTouchCancel={follow.onTouchCancel} onPointerDown={follow.onPointerDown} onKeyDown={follow.onKeyDown}>
      {hint && <p className="call-time">{hint}</p>}
      {turns.map((turn, index) => <Fragment key={turn.id}>
        {index > 0 && turn.at - turns[index - 1].at >= TIME_GAP_MS && <p className="call-time">{messageTime(turn.at)}</p>}
        <CallTurn turn={turn} name={name} can={can} send={send} />
      </Fragment>)}
    </section>
    {!follow.atBottom && <Button className="call-jump" size="compact" onClick={follow.jumpToLatest}><ArrowDownIcon size={16} weight="light" aria-hidden="true" />回到最新</Button>}
  </>;
}
