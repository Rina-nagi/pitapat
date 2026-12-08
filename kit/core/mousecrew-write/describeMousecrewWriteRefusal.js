const REFUSALS = {
  symlink: 'is a symbolic link, not a plain folder',
  'not-directory': 'is not a folder',
  elsewhere: 'resolves to a different place',
  unreadable: 'cannot be read',
};

function describeMousecrewWriteRefusal(verdict) {
  const phrase = REFUSALS[verdict.why] || 'cannot be written';
  return verdict.why === 'unreadable' && verdict.detail ? `${phrase} (${verdict.detail})` : phrase;
}

module.exports = describeMousecrewWriteRefusal;
