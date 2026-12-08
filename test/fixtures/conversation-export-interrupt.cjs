'use strict';

const ConversationExport = require('../../desktop/main/ConversationExport');
const filePath = process.argv[2];
const mainFrame = {}, contents = { mainFrame, isDestroyed: () => false };
let reads = 0;
const service = new ConversationExport({
  mainWindow: () => ({ webContents: contents, isDestroyed: () => false }),
  connection: () => ({ baseUrl: 'http://127.0.0.1:1', token: 'fixture-token' }),
  dialog: { showSaveDialog: async () => ({ canceled: false, filePath }) },
  fetchImpl: async () => {
    if (++reads === 1) return { ok: true, json: async () => ({ name: 'fixture', entries: [{ content: 'first page' }], nextCursor: 'second' }) };
    process.send('writing');
    return new Promise(() => { setInterval(() => {}, 1000); });
  },
});
service.export({ sender: contents, senderFrame: mainFrame }, { kind: 'workspace', workspaceId: 'desk' })
  .then(() => process.exitCode = 1);
