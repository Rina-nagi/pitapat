import useBoardMode from './useBoardMode.js';

export default function useWindowBoard(key, { jump, leaveJump, conversationOnly }) {
  const [saved, save] = useBoardMode(key);
  return {
    mode: conversationOnly || jump?.hit ? 'conversation' : saved,
    save,
    choose: mode => { leaveJump(); save(mode); },
  };
}
