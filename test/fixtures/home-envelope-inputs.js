const capturedAt = '2026-10-16T04:00:00.000Z';
const orderPrefixes = ['ABC', 'XYZ', 'FLOW', 'NOTE', 'TASK'];
const cases = [
  { name: 'group-short', batch: [{ kind: 'group', sender: 'fixture-sender', content: 'first', queuedAt: capturedAt, room: 'group-dev' }] },
  { name: 'group-lounge-attachments', batch: [{ kind: 'group', sender: 'fixture-sender', content: 'second', queuedAt: capturedAt, room: 'group-lounge', attachments: [{ name: 'sample.png', mime: 'image/png', size: 1024, localPath: '/fixture/image.png' }, { name: 'bad.png', rejected: 'external-url' }] }] },
  { name: 'group-unknown-prefix', batch: [1, 2].map(n => ({ kind: 'group', sender: 'system', content: `notice ${n}`, queuedAt: capturedAt, room: 'group-dev', orderId: `${orderPrefixes[0]}-900001`, revision: 1, orderKind: 'submitted' })) },
  { name: 'group-long', bodyFile: '/fixture/body.txt', batch: [{ kind: 'group', sender: 'fixture-sender', content: '长'.repeat(700), queuedAt: capturedAt, room: 'group-dev' }] },
  { name: 'dm-short', sender: 'fixture-sender', content: 'private fixture', target: 'fixture-mouse', attachments: [{ name: 'sample.png', size: 1024, mime: 'image/png', localPath: '/fixture/image.png' }] },
  { name: 'dm-long', sender: 'fixture-sender', content: '私'.repeat(700), target: 'fixture-mouse', bodyFile: '/fixture/body.txt' },
];
const mechanical = {
  order: { status: 'assigned', frozen: 1, audit_revision: 2, updated_at: 'fixture-update' },
  revision: 2, frozenHead: 'fixture-head',
  batch: [
    ['system', 'notice-old', 1, 'submitted'], ['system', 'notice-new', 1, 'submitted'],
    ['system', 'other-revision', 2, 'submitted'], ['system', 'other-kind', 1, 'rejected'],
    ['fixture-sender', 'human-one', 1, 'submitted'], ['fixture-sender', 'human-two', 1, 'submitted'],
  ].map(([sender, content, revision, orderKind]) => ({ kind: 'group', room: 'group-dev', sender,
    content: '@潮 ' + content, queuedAt: capturedAt, orderId: `${orderPrefixes[0]}-900001`, revision, orderKind })),
};
module.exports = { capturedAt, orderPrefixes, cases, mechanical };
