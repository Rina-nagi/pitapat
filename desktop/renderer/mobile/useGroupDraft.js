import { useRef, useState } from 'react';
import { useSubmit } from '../src/useSubmit.js';

export default function useGroupDraft(homeCrew, homeConnected) {
  const [draft, setDraft] = useState('');
  const [files, updateFiles] = useState([]), submit = useSubmit();
  const filesRef = useRef(files);
  const setFiles = update => { filesRef.current = update(filesRef.current); updateFiles(filesRef.current); };
  const send = async () => {
    if (!homeConnected || (!draft.trim() && !files.length)) return false;
    const { value } = await submit.run(() => homeCrew.send('group', draft, files, true), { onSuccess: sent => {
      if (!sent) return;
      setDraft(current => current === draft ? '' : current);
      const ids = new Set(files.map(file => file.id));
      setFiles(current => current.filter(file => !ids.has(file.id)));
    } });
    return value ?? false;
  };
  return { draft, setDraft, files, filesRef, setFiles, pending: submit.pending, send };
}
