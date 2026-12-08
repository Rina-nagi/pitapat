'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');

function append(logFile, value) {
  fs.appendFileSync(logFile, `${JSON.stringify(value)}\n`);
}

function sse(response, event, data) {
  response.write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`);
}

function lastAnthropicUser(messages) {
  const user = [...(messages || [])].reverse().find(message => message.role === 'user');
  if (!user) return { kind: 'text', text: '' };
  const blocks = typeof user.content === 'string' ? [{ type: 'text', text: user.content }] : user.content;
  if (Array.isArray(blocks) && blocks.some(block => block?.type === 'tool_result')) {
    const refs = blocks.filter(block => block?.type === 'tool_result' && Array.isArray(block.content))
      .flatMap(block => block.content
        .filter(item => item?.type === 'tool_reference')
        .map(item => item.tool_name));
    const wantCall = JSON.stringify(messages).includes('TS-CALL');
    if (refs.length && wantCall) return { kind: 'ts-call', text: '', name: refs[0] };
    return { kind: 'tool-result', text: '' };
  }
  const text = Array.isArray(blocks)
    ? blocks.filter(block => block?.type === 'text').map(block => block.text).join('\n')
    : '';
  const search = text.match(/TS-SEARCH:([A-Za-z]+)/);
  if (search) return { kind: 'ts-search', text, name: search[1] };
  const fill = text.match(/TS-FILL:(\d+)/);
  if (fill) return { kind: 'ts-fill', text, size: Number(fill[1]) };
  return { kind: /RECORD-TOOL|TWOTOOL/.test(text) ? 'tool' : 'text', text };
}

function lastResponseInput(input) {
  const last = input.at(-1);
  if (!last) return { kind: 'text', text: '' };
  if (last.type === 'function_call_output') return { kind: 'tool-result', text: '' };
  const text = (Array.isArray(last.content) ? last.content : [])
    .filter(block => block?.type === 'input_text' || block?.type === 'text')
    .map(block => block.text)
    .join('\n');
  return { kind: /RECORD-TOOL/.test(text) ? 'tool' : 'text', text };
}

function anthropicToolName(body) {
  const names = Array.isArray(body.tools) ? body.tools.map(tool => tool?.name) : [];
  return names.find(name => name === 'Read') || names.find(name => name === 'read') || 'read';
}

function anthropicParallelTools(body, request, requestNumber, workDir) {
  const names = new Set(Array.isArray(body.tools) ? body.tools.map(tool => tool?.name) : []);
  if (!names.has('Read') || !names.has('Bash')) {
    throw new Error('controlled parallel recording requires Claude Read and Bash tools');
  }
  const resultOrder = request.text.includes('TWOTOOL-BA') ? 'ba' : 'ab';
  const read = (id, file) => ({
    id, name: 'Read', input: { file_path: path.join(workDir, file) },
  });
  const delayed = (id, file) => ({
    id, name: 'Bash', input: { command: `sleep 0.4; cat ${file}` },
  });
  return resultOrder === 'ba'
    ? [delayed(`mou259-tool-${requestNumber}-a`, 'input.txt'), read(`mou259-tool-${requestNumber}-b`, 'input-2.txt')]
    : [read(`mou259-tool-${requestNumber}-a`, 'input.txt'), delayed(`mou259-tool-${requestNumber}-b`, 'input-2.txt')];
}

function anthropic(body, response, requestNumber, workDir) {
  const request = lastAnthropicUser(body.messages);
  const id = `mou259-message-${requestNumber}`;
  const responseText = request.kind === 'ts-fill'
    ? `MOU267-FILLER-${'x'.repeat(request.size)}`
    : `RECORDED-ANSWER-${requestNumber}`;
  if (!body.stream) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      id, type: 'message', role: 'assistant', model: body.model,
      content: [{ type: 'text', text: responseText }],
      stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 120 + requestNumber, output_tokens: 4 },
    }));
    return;
  }

  response.writeHead(200, { 'content-type': 'text/event-stream' });
  sse(response, 'message_start', {
    message: {
      id, type: 'message', role: 'assistant', model: body.model, content: [],
      stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 120 + requestNumber, output_tokens: 1,
        cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    },
  });
  let index = 0;
  if (body.thinking && ['enabled', 'adaptive'].includes(body.thinking.type)) {
    sse(response, 'content_block_start', {
      index, content_block: { type: 'thinking', thinking: '', signature: '' },
    });
    sse(response, 'content_block_delta', {
      index, delta: { type: 'thinking_delta', thinking: `RECORDED-THINKING-${requestNumber}` },
    });
    sse(response, 'content_block_delta', {
      index, delta: { type: 'signature_delta', signature: `RECORDED-SIGNATURE-${requestNumber}` },
    });
    sse(response, 'content_block_stop', { index });
    index += 1;
  }
  sse(response, 'content_block_start', {
    index, content_block: { type: 'text', text: '' },
  });
  sse(response, 'content_block_delta', {
    index, delta: { type: 'text_delta', text: responseText },
  });
  sse(response, 'content_block_stop', { index });
  index += 1;

  let stopReason = 'end_turn';
  if (request.kind === 'ts-search' || request.kind === 'ts-call') {
    const tool = request.kind === 'ts-search'
      ? {
        id: `mou267-search-${requestNumber}`,
        name: 'ToolSearch',
        input: { query: `select:${request.name}`, max_results: 5 },
      }
      : {
        id: `mou267-call-${requestNumber}`,
        name: request.name,
        input: request.name === 'TaskStop' ? { task_id: 'mou267-missing' } : {},
      };
    sse(response, 'content_block_start', {
      index, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} },
    });
    sse(response, 'content_block_delta', {
      index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) },
    });
    sse(response, 'content_block_stop', { index });
    index += 1;
    stopReason = 'tool_use';
  } else if (request.kind === 'tool') {
    const toolName = anthropicToolName(body);
    const tools = /TWOTOOL/.test(request.text)
      ? anthropicParallelTools(body, request, requestNumber, workDir)
      : [{
        id: `mou259-tool-${requestNumber}`,
        name: toolName,
        input: toolName === 'Read'
          ? { file_path: path.join(workDir, 'input.txt') }
          : { path: 'input.txt' },
      }];
    for (const tool of tools) {
      sse(response, 'content_block_start', {
        index, content_block: { type: 'tool_use', id: tool.id, name: tool.name, input: {} },
      });
      sse(response, 'content_block_delta', {
        index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(tool.input) },
      });
      sse(response, 'content_block_stop', { index });
      index += 1;
    }
    stopReason = 'tool_use';
  }
  sse(response, 'message_delta', {
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: 4 },
  });
  sse(response, 'message_stop', {});
  response.end();
}

function responses(body, response, requestNumber) {
  const request = lastResponseInput(body.input || []);
  const id = `mou259-response-${requestNumber}`;
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  const emit = (event, data) => sse(response, event, data);
  emit('response.created', { response: { id, status: 'in_progress', output: [] } });
  const output = [];
  let outputIndex = 0;
  if (request.kind === 'tool' || request.kind === 'tool-result') {
    const reasoning = {
      type: 'reasoning', id: `mou259-reasoning-${requestNumber}`,
      summary: [{ type: 'summary_text', text: `RECORDED-THINKING-${requestNumber}` }],
      encrypted_content: `RECORDED-ENCRYPTED-${requestNumber}`,
    };
    emit('response.output_item.added', { output_index: outputIndex, item: { ...reasoning, summary: [] } });
    emit('response.output_item.done', { output_index: outputIndex, item: reasoning });
    output.push(reasoning);
    outputIndex += 1;
  }
  const message = {
    type: 'message', id: `mou259-output-${requestNumber}`, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: `RECORDED-ANSWER-${requestNumber}`, annotations: [] }],
  };
  emit('response.output_item.added', {
    output_index: outputIndex, item: { ...message, status: 'in_progress', content: [] },
  });
  emit('response.output_text.delta', {
    output_index: outputIndex, item_id: message.id, content_index: 0,
    delta: message.content[0].text,
  });
  emit('response.output_item.done', { output_index: outputIndex, item: message });
  output.push(message);
  outputIndex += 1;
  if (request.kind === 'tool') {
    const call = {
      type: 'function_call', id: `mou259-call-${requestNumber}`, call_id: `mou259-call-id-${requestNumber}`,
      name: 'read', arguments: JSON.stringify({ path: 'input.txt' }), status: 'completed',
    };
    emit('response.output_item.added', { output_index: outputIndex, item: { ...call, arguments: '' } });
    emit('response.function_call_arguments.delta', {
      output_index: outputIndex, item_id: call.id, delta: call.arguments,
    });
    emit('response.function_call_arguments.done', {
      output_index: outputIndex, item_id: call.id, arguments: call.arguments,
    });
    emit('response.output_item.done', { output_index: outputIndex, item: call });
    output.push(call);
  }
  emit('response.completed', {
    response: {
      id, status: 'completed', output,
      usage: { input_tokens: 120 + requestNumber, output_tokens: 4,
        total_tokens: 124 + requestNumber,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens_details: { reasoning_tokens: request.kind === 'text' ? 0 : 1 } },
    },
  });
  response.end();
}

function startFakeUpstream({ logFile, workDir, port = 0 }) {
  let requestNumber = 0;
  const server = http.createServer((request, response) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { raw += chunk; });
    request.on('end', () => {
      let body = {};
      try { body = JSON.parse(raw); } catch (error) {
        response.writeHead(400, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ error: 'invalid json' }));
        return;
      }
      requestNumber += 1;
      append(logFile, { n: requestNumber, method: request.method, path: request.url, body });
      if (request.url.includes('/messages')) {
        anthropic(body, response, requestNumber, workDir);
        return;
      }
      if (request.url.includes('/responses')) {
        responses(body, response, requestNumber);
        return;
      }
      response.writeHead(404, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve({ server, port: server.address().port });
    });
  });
}

if (require.main === module) {
  const port = Number(process.argv[2] || 0);
  const logFile = process.argv[3];
  const workDir = process.argv[4] || process.cwd();
  if (!logFile) throw new Error('usage: fake-upstream.js <port> <log-file> [work-dir]');
  startFakeUpstream({ logFile, workDir, port }).then(({ port: actualPort }) => {
    process.stdout.write(`${actualPort}\n`);
  }).catch(error => {
    process.stderr.write(`${error.stack || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = { startFakeUpstream };
