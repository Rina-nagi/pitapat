'use strict';

const { clipped, stringValue } = require('./clip');
const { scrubbed } = require('./raw-event');

function acpErrorMessage(error, name) {
  const message = stringValue(error.message ?? scrubbed(error));
  const detail = error.data !== undefined && error.data !== null
    ? `（${name} 报的原因：${stringValue(scrubbed(error.data))}）`
    : error.code !== undefined && error.code !== null ? `（错误码 ${stringValue(error.code)}）` : '';
  return clipped(`${message}${detail}`.replace(/[\r\n\u2028\u2029]+/g, ' '), 2000);
}

module.exports = acpErrorMessage;
