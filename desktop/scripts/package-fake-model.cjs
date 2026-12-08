const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const prefix = 'PACKAGECHECK';
const recallExit = `${prefix}_RECALL_EXIT`;
const packageNonce = phase => `${prefix}_${phase}_${randomUUID()}`;
const packageReply = nonce => `${prefix}_REPLY_${nonce}`;

function recallCommand(nonce) {
  return `command -v mousecrew-recall; mousecrew-recall '${nonce}' './package-proof.md'; recall_exit=$?; printf '\\n${recallExit}=%s\\n' "$recall_exit"; exit "$recall_exit"`;
}

async function packageFakeModel(evidence) {
  const requests = [];
  const server = http.createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    let raw = '';
    request.on('data', chunk => {
      raw += chunk;
      if (Buffer.byteLength(raw) > 4 * 1024 * 1024) request.destroy();
    });
    request.on('end', () => {
      let body;
      try { body = JSON.parse(raw); }
      catch { response.writeHead(400).end(); return; }
      if (!body || !Array.isArray(body.messages) || !body.messages.every(item => item && typeof item.role === 'string')
        || (body.tools !== undefined && !Array.isArray(body.tools))) { response.writeHead(400).end(); return; }
      const nonce = [...JSON.stringify(body.messages).matchAll(new RegExp(`${prefix}_(?:SOURCE|PACKAGE)_[a-f0-9-]+`, 'g'))].at(-1)?.[0];
      if (!nonce || body.model !== 'package-probe') { response.writeHead(400).end(); return; }
      const id = `call_${nonce.slice(-36).replaceAll('-', '')}`;
      const result = body.messages.find(item => item.role === 'tool' && item.tool_call_id === id);
      const needsRecall = !result;
      if (needsRecall && !body.tools?.some(item => item?.function?.name === 'bash')) {
        response.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'The real Pi did not advertise its bash tool.' }));
        return;
      }
      const reply = `${packageReply(nonce)}\n\n**Bundled Pi replied.** Open \`package-proof.md\` to view the Markdown table and Mermaid diagram.`;
      const message = needsRecall ? { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: {
        name: 'bash', arguments: JSON.stringify({ command: recallCommand(nonce), timeout: 30, description: '用窗口自己的recall读取本轮测试文件并报告退出码。' }),
      } }] } : { role: 'assistant', content: reply };
      requests.push({ path: request.url, model: body.model, stream: body.stream, nonce,
        ...(needsRecall ? { tool: 'bash', command: recallCommand(nonce) } : { reply }), ...(result ? { toolResult: result.content } : {}) });
      const usage = { prompt_tokens: 64, completion_tokens: 32, total_tokens: 96 };
      const finish = needsRecall ? 'tool_calls' : 'stop';
      if (body.stream !== true) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ id: nonce, model: body.model, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }], usage }));
        return;
      }
      const delta = needsRecall ? { ...message, tool_calls: message.tool_calls.map((tool, index) => ({ index, ...tool })) } : message;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const chunk of [
        { choices: [{ index: 0, delta, finish_reason: null }] },
        { choices: [{ index: 0, delta: {}, finish_reason: finish }] },
        { choices: [], usage },
      ]) response.write(`data: ${JSON.stringify({ id: nonce, model: body.model, object: 'chat.completion.chunk', ...chunk })}\n\n`);
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    requests,
    async close() {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
      fs.writeFileSync(path.join(evidence, 'model-requests.json'), `${JSON.stringify(requests, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    },
  };
}

module.exports = { packageFakeModel, packageNonce, packageReply, recallCommand, recallExit };
