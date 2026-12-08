export const glued = (api, name) => api(`/api/agents/x-${name}`);
export const concat = (api, id) => api('/api/agents/' + id);
export const versioned = api => api('/api/v1/agents/status');
export const fixedTail = api => api('/api/' + 'no-such-thing/x');
export const threeParts = api => api('/api/' + 'no-such' + '/thing');
const root = '/api';
export const many = (api, a, b, c, d, e, f, g) => api(`${root}${a ? '/a' : '/b'}${b ? '/a' : '/b'}${c ? '/a' : '/b'}${d ? '/a' : '/b'}${e ? '/a' : '/b'}${f ? '/a' : '/b'}${g ? '/a' : '/b'}`);
export const classes = (a, b, c, d, e, f, g) => `${a ? 'x' : 'y'}${b ? 'x' : 'y'}${c ? 'x' : 'y'}${d ? 'x' : 'y'}${e ? 'x' : 'y'}${f ? 'x' : 'y'}${g ? 'x' : 'y'}`;
export const label = (api, a, b, c, d, e, f, g) => api(`/apiary/label-${a ? '/apiary' : 'b'}${b ? 'a' : 'b'}${c ? 'a' : 'b'}${d ? 'a' : 'b'}${e ? 'a' : 'b'}${f ? 'a' : 'b'}${g ? 'a' : 'b'}`);
