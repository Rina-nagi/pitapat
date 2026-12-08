import { useEffect, useRef, useState } from 'react';
import { createHomeGroupState } from './homeGroupState.js';
import { useKnownSides } from './sideDirectory.js';

const speakerNames = messages => [...new Set((messages || []).filter(message => !message.system).map(message => message.displayName || message.sender))].sort();

export default function useHomeGroup(client, visible, localReady, sideDirectory) {
  const owner = useRef(null);
  const [state, setState] = useState(null);
  useEffect(() => {
    const store = createHomeGroupState(client, setState);
    owner.current = store;
    store.setVisible(visible); store.setLocalReady(localReady);
    return () => { store.close(); owner.current = null; };
  }, [client]);
  useEffect(() => { owner.current?.setVisible(visible); }, [visible]);
  useEffect(() => { owner.current?.setLocalReady(localReady); }, [localReady]);
  useKnownSides(sideDirectory, [], speakerNames(state?.messages));
  return { ...state, setDraft: value => owner.current?.setDraft(value), send: attachments => owner.current?.send(attachments), retry: id => owner.current?.retry(id), loadOlder: () => owner.current?.loadOlder(), noteKeep: ids => owner.current?.noteKeep(ids) };
}
