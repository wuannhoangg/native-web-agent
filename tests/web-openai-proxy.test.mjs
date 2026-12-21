import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import {
  createWebTabBroker
} from '../src/bridge/web-tab-broker.mjs';
import {
  createWebOpenAiProxy,
  formatOpenAiTurnForWeb,
  parseWebResponseToToolCalls,
  extractAnthropicSystemAndMessages
} from '../src/bridge/web-openai-proxy.mjs';

test('broker FIFO, cooldown, delta prompts, and human intervention', async () => {
  let clock = 10000;
  const broker = createWebTabBroker({ now: () => clock, minGapMs: 1000, defaultTimeoutMs: 500 });
  broker.registerTabHeartbeat({ provider: 'gemini', tabId: 'tab-1', mode: 'chat' });
  const first = broker.enqueueTurn({ provider: 'gemini', prompt: 'one', sessionKey: 'session-a' });
  const second = broker.enqueueTurn({ provider: 'gemini', prompt: 'two', sessionKey: 'session-b' });
  const firstClaim = broker.claimNextJob({ provider: 'gemini', tabId: 'tab-1', mode: 'chat' });
  assert.equal(firstClaim.job.prompt, 'one');
  assert.equal(broker.claimNextJob({ provider: 'gemini', tabId: 'tab-1', mode: 'chat' }).job, null);
  broker.completeJob({ jobId: firstClaim.job.jobId, text: 'done one' });
  // Still blocked by minGapMs cooldown until clock advances
  assert.equal(broker.claimNextJob({ provider: 'gemini', tabId: 'tab-1', mode: 'chat' }).job, null);
  clock += 1000;
  const secondClaim = broker.claimNextJob({ provider: 'gemini', tabId: 'tab-1', mode: 'chat' });
  assert.equal(secondClaim.job.prompt, 'two');
  broker.completeJob({ jobId: secondClaim.job.jobId, humanInterventionRequired: true, error: 'Captcha displayed' });
  assert.deepEqual(await first, { text: 'done one', reasoningText: '' });
  await assert.rejects(second, error => error.status === 503);
});

test('broker delta prompt and cancellation helpers', async () => {
  const broker = createWebTabBroker({ minGapMs: 0, defaultTimeoutMs: 1000 });
  const first = broker.computeDeltaPrompt({
    sessionKey: 'delta',
    messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }],
    provider: 'chatgpt'
  });
  assert.match(first, /NWA_WEB_SESSION/);
  const delta = broker.computeDeltaPrompt({
    sessionKey: 'delta',
    messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }, { role: 'user', content: 'new question' }],
    provider: 'chatgpt'
  });
  assert.equal(delta.includes('hello'), false);
  assert.match(delta, /new question/);
});

test('broker FIFO human intervention rejects with 503', async () => {
  const broker = createWebTabBroker({ minGapMs: 0, defaultTimeoutMs: 1000 });
  const turn = broker.enqueueTurn({ provider: 'gemini', prompt: 'test', sessionKey: 'captcha' });
  const claimed = broker.claimNextJob({ provider: 'gemini', tabId: 'tab' });
  broker.completeJob({ jobId: claimed.job.jobId, humanInterventionRequired: true, error: 'Captcha' });
  await assert.rejects(turn, error => error.status === 503);
});

test('broker FIFO rate limit rejects with 429', async () => {
  const broker = createWebTabBroker({ minGapMs: 0, defaultTimeoutMs: 1000 });
  const turn = broker.enqueueTurn({ provider: 'deepseek', prompt: 'test', sessionKey: 'limit' });
  const claimed = broker.claimNextJob({ provider: 'deepseek', tabId: 'tab' });
  broker.completeJob({ jobId: claimed.job.jobId, errorCode: 'rate_limit', error: 'Rate limit' });
  await assert.rejects(turn, error => error.status === 429);
});

test('formatting and parsing helpers', () => {
  const prompt = formatOpenAiTurnForWeb({
    provider: 'chatgpt',
    messages: [{ role: 'user', content: 'Run ls' }],
    tools: [{ name: 'dsh_exec', description: 'Run', inputSchema: { type: 'object', properties: {} } }]
  });
  assert.match(prompt, /nwa_tool_call/);
  const calls = parseWebResponseToToolCalls('```nwa_tool_call\n{"id":"call_1","tool":"read_files","arguments":{"paths":["a"]}}\n```');
  assert.equal(calls[0].function.name, 'read_files');
  assert.deepEqual(JSON.parse(calls[0].function.arguments), { paths: ['a'] });
  const extracted = extractAnthropicSystemAndMessages({ system: 'System', messages: [{ role: 'user', content: 'Hi' }] });
  assert.equal(extracted.system, 'System');
  assert.equal(extracted.messages[0].role, 'user');
});

function startServer(broker) {
  const proxy = createWebOpenAiProxy({ broker });
  const server = http.createServer((req, res) => {
    const parsed = new URL(req.url, 'http://127.0.0.1');
    proxy.handleHttpRequest(req, res, parsed);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` })));
}

test('HTTP OpenAI and Anthropic round trips', async () => {
  let turnCount = 0;
  const broker = {
    listAvailableModels: () => [{ id: 'gemini-web', object: 'model', provider: 'gemini', mode: 'chat', online: true, activeTabs: 1 }],
    resolveModelSpec: model => model === 'deepseek-web'
      ? { provider: 'deepseek', mode: 'chat', modelId: 'deepseek-web' }
      : model === 'chatgpt-web'
        ? { provider: 'chatgpt', mode: 'chat', modelId: 'chatgpt-web' }
        : { provider: 'gemini', mode: 'chat', modelId: 'gemini-web' },
    enqueueTurn: async ({ provider, prompt, onChunk }) => {
      turnCount++;
      if (onChunk) onChunk({ delta: 'Hello', reasoningDelta: provider === 'deepseek' ? 'Thinking' : '' });
      if (provider === 'deepseek') return { text: 'Answer', reasoningText: 'Because' };
      if (prompt.includes('nwa_tool_call')) return { text: '```nwa_tool_call\n{"id":"call_1","tool":"read_files","arguments":{"paths":["a"]}}\n```', reasoningText: '' };
      return { text: 'Hello', reasoningText: '' };
    },
    claimNextJob: () => ({ ok: true, job: null }),
    pushJobChunk: () => ({ ok: true }),
    completeJob: () => ({ ok: true }),
    getStatus: () => ({ activeTabs: 1, queuedJobs: 0, inFlightJobs: 0, stats: {} })
  };
  const { server, base } = await startServer(broker);
  try {
    const models = await fetch(`${base}/v1/models`).then(r => r.json());
    assert.equal(models.data[0].id, 'gemini-web');

    const normal = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-web', messages: [{ role: 'user', content: 'Hi' }] })
    }).then(r => r.json());
    assert.equal(normal.choices[0].message.content, 'Hello');

    const streamRes = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-web', stream: true, messages: [{ role: 'user', content: 'Hi' }] })
    });
    const stream = await streamRes.text();
    assert.match(stream, /data: \[DONE\]/);
    assert.match(stream, /Hello/);

    const tool = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-web', messages: [{ role: 'user', content: 'Read' }], tools: [{ name: 'read_files', description: 'Read', input_schema: { type: 'object', properties: {} } }] })
    }).then(r => r.json());
    assert.equal(tool.choices[0].finish_reason, 'tool_calls');
    assert.equal(tool.choices[0].message.tool_calls[0].function.name, 'read_files');

    const deepseek = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-web', messages: [{ role: 'user', content: 'Think' }] })
    }).then(r => r.json());
    assert.equal(deepseek.choices[0].message.reasoning_content, 'Because');

    const anthropic = await fetch(`${base}/v1/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'chatgpt-web', system: 'Be useful', messages: [{ role: 'user', content: 'Read a' }], tools: [{ name: 'read_files', input_schema: { type: 'object', properties: {} } }] })
    }).then(r => r.json());
    assert.equal(anthropic.type, 'message');
    assert.equal(anthropic.content[0].type, 'tool_use');

    const anthropicStream = await fetch(`${base}/v1/messages`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'chatgpt-web', stream: true, messages: [{ role: 'user', content: 'Hi' }] })
    }).then(r => r.text());
    assert.match(anthropicStream, /message_start/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
