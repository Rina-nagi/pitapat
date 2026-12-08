import { useRef, useState } from 'react';
import { commandErrorText, filterCommands } from './commands.js';
import { isComposing } from './imeComposition.js';

export default function useCommandPicker({ value, onChange, onSendCommand, onListCommands, capabilities, field }) {
  const listKnown = useRef(null);
  const [commandPicker, setCommandPicker] = useState(null);
  const [commandError, setCommandError] = useState('');
  const closeCommandPicker = () => setCommandPicker(null);
  const openCommandPicker = async (filter = '', filterInput = false) => {
    setCommandPicker({ filter, data: 'loading', active: 0, filterInput });
    if (!filterInput) field.current?.focus();
    try {
      const data = await onListCommands();
      listKnown.current = !!data?.known;
      setCommandPicker(current => (current ? { ...current, data } : current));
    } catch (error) {
      setCommandPicker(current => (current ? { ...current, data: { error: error.message } } : current));
    }
  };
  const change = text => {
    setCommandError('');
    if (onSendCommand && commandPicker?.filterInput && value === '' && text && !text.startsWith('/') && text[0] !== ' ') {
      // Button-opened empty drafts borrow a slash, except for literal leading spaces.
      onChange(`/${text}`);
      setCommandPicker(current => (current ? { ...current, filter: text, filterInput: false, active: 0 } : current));
      return;
    }
    onChange(text);
    if (!onSendCommand) return;
    if (text === '/' && !commandPicker) openCommandPicker('');
    else if (commandPicker && !text.startsWith('/')) closeCommandPicker();
    else if (commandPicker) setCommandPicker(current => (current ? { ...current, filter: text.slice(1), filterInput: false, active: 0 } : current));
  };
  const pickCommand = item => {
    onChange(`/${item.name}`);
    closeCommandPicker();
    field.current?.focus();
  };
  const pickerItems = commandPicker?.data && commandPicker.data !== 'loading' && !commandPicker.data.error && commandPicker.data.known
    ? filterCommands(commandPicker.data.commands, commandPicker.filter) : [];
  const navigate = step => setCommandPicker(current => (current && pickerItems.length ? { ...current, active: (current.active + step + pickerItems.length) % pickerItems.length } : current));
  const pickActive = () => {
    if (!pickerItems.length) return false;
    pickCommand(pickerItems[commandPicker.active] || pickerItems[0]);
    return true;
  };
  const keyDown = event => {
    if (!commandPicker) return false;
    if (event.key === 'Escape') { event.preventDefault(); closeCommandPicker(); return true; }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (pickerItems.length) { event.preventDefault(); navigate(event.key === 'ArrowDown' ? 1 : -1); }
      return true;
    }
    if (event.key === 'Enter' && !isComposing(event) && pickActive()) {
      event.preventDefault(); return true;
    }
    return false;
  };
  const sendCommand = text => Promise.resolve(onSendCommand(text)).then(result => {
    if (result?.ok) { setCommandError(''); closeCommandPicker(); }
    else setCommandError(commandErrorText({ command: text, error: result?.error, capabilities, listKnown: listKnown.current }));
    return result;
  });
  return { commandPicker, commandError, openCommandPicker, closeCommandPicker, change, pickActive, keyDown, sendCommand,
    pickerProps: commandPicker ? {
      state: commandPicker.data, capabilities, filter: commandPicker.filter, active: commandPicker.active,
      filterEditable: !!commandPicker.filterInput,
      onFilterChange: text => setCommandPicker(current => (current ? { ...current, filter: text, active: 0 } : current)),
      onNavigate: navigate, onClose: () => { closeCommandPicker(); field.current?.focus(); },
      onHover: index => setCommandPicker(current => (current ? { ...current, active: index } : current)), onPick: pickCommand,
    } : null,
  };
}
