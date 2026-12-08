import { useState } from 'react';

export default function useJumpMode(jump) {
  const key = jump?.hit ? jump.serial : null;
  const [state, setState] = useState({ key: null, segment: false, failure: null });
  const current = state.key === key ? state : { key, segment: !!jump?.archived, failure: null };
  return {
    segment: key !== null && current.segment,
    failure: current.failure,
    focus: key !== null && !current.segment && !current.failure ? { key, rowId: jump.hit.id } : null,
    openSegment: () => setState({ key, segment: true, failure: null }),
    fail: failure => setState({ key, segment: false, failure }),
    dismiss: () => setState({ key, segment: false, failure: 'dismissed' }),
  };
}
