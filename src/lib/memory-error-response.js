'use strict';

const STATUS = new Map([
  ['unknown_memory', 404],
  ['archive_not_ready', 409], ['archive_unavailable', 409], ['not_in_review', 409],
  ['word_list_unavailable', 500],
  ['content_required', 422], ['invalid_field', 422], ['too_long', 422], ['too_many_keys', 422],
  ['similar', 422], ['duplicate', 422], ['invalid_bonus', 422], ['quote_not_found', 422],
  ['link_target_missing', 400], ['invalid_request', 400], ['invalid_cursor', 400],
]);

function memoryErrorResponse(error) {
  const status = STATUS.get(error?.code);
  if (status === undefined) return null;
  return { status, body: { code: error.code,
    error: error.code === 'quote_not_found'
      ? '引文里有对不上的段落，请改成原话里说过的句子。' : error.message } };
}

module.exports = memoryErrorResponse;
