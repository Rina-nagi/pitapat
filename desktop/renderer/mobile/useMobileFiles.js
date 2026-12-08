import { useEffect, useState } from 'react';
import {
  closePanelTab,
  devicePanel,
  markFileTabPersistable,
  openFileTab,
  readStoredFileTabs,
  selectPanelTab,
  recentPanelTabs,
  writeStoredFileTabs,
} from '../src/sidePanelTabs.js';

export const MOBILE_RECENT_FILES_KEY = 'mousecrew:mobile-recent-files:v1';

function storage() {
  try { return globalThis.localStorage; } catch { return undefined; }
}

export default function useMobileFiles(deviceId) {
  const [state, setState] = useState(() => readStoredFileTabs(storage(), MOBILE_RECENT_FILES_KEY));
  const [visible, setVisible] = useState(false);
  const panel = devicePanel(state, deviceId);
  const active = panel.tabs.find(tab => tab.key === panel.active) || null;
  useEffect(() => { writeStoredFileTabs(storage(), state, MOBILE_RECENT_FILES_KEY); }, [state]);
  useEffect(() => { if (visible && !active) setVisible(false); }, [visible, active]);
  const openFile = request => {
    setState(current => openFileTab(current, request).state);
    setVisible(true);
  };
  const selectFile = key => {
    setState(current => selectPanelTab(current, deviceId, key));
    setVisible(true);
  };
  const closeFile = key => setState(current => closePanelTab(current, deviceId, key));
  const markPersistable = (key, persistable) => setState(current => markFileTabPersistable(current, deviceId, key, persistable));
  return {
    active,
    close: closeFile,
    files: recentPanelTabs(panel).filter(tab => tab.type === 'file' && tab.persistable),
    hide: () => setVisible(false),
    markPersistable,
    open: openFile,
    select: selectFile,
    visible: visible && Boolean(active),
  };
}
