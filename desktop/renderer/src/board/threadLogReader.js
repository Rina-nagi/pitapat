function detailPages(api, name, { query, cursorParam, rowsField, cursorField }) {
  return (cursor, signal) => {
    const params = [query, cursor ? `${cursorParam}=${encodeURIComponent(cursor)}` : ''].filter(Boolean).join('&');
    return api(`/api/threads/${encodeURIComponent(name)}${params ? `?${params}` : ''}`, { signal }).then(detail => ({
      rows: Array.isArray(detail?.[rowsField]) ? detail[rowsField] : [],
      nextCursor: detail?.[cursorField] ?? null,
    }));
  };
}

export function threadLogReader(api, name) {
  return detailPages(api, name, { query: '', cursorParam: 'log_cursor', rowsField: 'log', cursorField: 'log_cursor' });
}

export function discussionLogReader(api, name) {
  return detailPages(api, name, { query: 'discussion=1&paged=1', cursorParam: 'discussion_cursor', rowsField: 'discussion_log', cursorField: 'discussion_cursor' });
}
