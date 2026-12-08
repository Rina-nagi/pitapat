'use strict';

function jsonErrorLine(text, error) {
  const match = /\bposition (\d+)\b/.exec(error.message);
  return match ? text.slice(0, Number(match[1])).split('\n').length : null;
}

module.exports = jsonErrorLine;
