import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createWebTabBroker, compactMessage, buildHandoffPrompt } from '../src/bridge/web-tab-broker.mjs';
import { createWebOpenAiProxy, parseWebResponseToToolCalls } from '../src/bridge/web-openai-proxy.mjs';
import { runDirectWebSubagent } from '../nwa-subagent.mjs';

test('compactMessage formats tool results as NWA_TOOL_RESULT and preserves assistant tool_calls', () => {
  const toolLine = compactMessage({ role: 'tool', tool_call_id: 'call_42', name: 'read', content: 'console.log(1);' });
  assert.match(toolLine, /^\[NWA_TOOL_RESULT id="call_42" tool="read" ok=true\]/);
  assert.match(toolLine, /console\.log\(1\);/);

  const asstLine = compactMessage({
    role: 'assistant',
    content: null,
    tool_calls: [{ id: 'call_42', type: 'function', function: { name: 'read', arguments: '{"path":"a.js"}' } }]
  });
  assert.match(asstLine, /```nwa_tool_call/);
  assert.match(asstLine, /"tool":"read"/);
});

test('broker auto-rotates to new chat on turn limit and builds handoff summary', () => {
  const broker = createWebTabBroker({ minGapMs: 0, maxTurnsBeforeRotate: 2, maxCharsBeforeRotate: 50000 });
  broker.registerTabHeartbeat({ provider: 'gemini', tabId: 't1', mode: 'chat' });

  // Simulate 2 completed turns
  for (let i = 1; i <= 2; i++) {
    const p = broker.enqueueTurn({ provider: 'gemini', prompt: `turn ${i}`, sessionKey: 's1' });
    const c = broker.claimNextJob({ provider: 'gemini', tabId: 't1' });
    broker.completeJob({ jobId: c.job.jobId, text: `reply ${i}` });
    void p;
  }

  const rot = broker.shouldRotateChat({ provider: 'gemini', sessionKey: 's1' });
  assert.equal(rot.rotate, true);
  assert.match(rot.reason, /turn_limit/);

  const handoff = buildHandoffPrompt({
    sessionKey: 's1',
    provider: 'gemini',
    messages: [
      { role: 'system', content: 'You are helpful' },
      { role: 'user', content: 'Old Q1' },
      { role: 'assistant', content: 'Old A1' },
      { role: 'user', content: 'Old Q2' },
      { role: 'assistant', content: 'Old A2' },
      { role: 'user', content: 'Recent Q3' },
      { role: 'assistant', content: 'Recent A3' },
      { role: 'user', content: 'Latest Q4' }
    ]
  });
  assert.match(handoff, /PREVIOUS_CONVERSATION_SUMMARY/);
  assert.match(handoff, /Latest Q4/);
});

test('parseWebResponseToToolCalls supports fallback json blocks for declared tools only', () => {
  const txt = '```json\n{"id":"c1","tool":"read","arguments":{"path":"README.md"}}\n```';
  const calls = parseWebResponseToToolCalls(txt, ['read', 'edit']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].function.name, 'read');

  const ignored = parseWebResponseToToolCalls('```json\n{"id":"c1","tool":"unknown_tool","arguments":{}}\n```', ['read']);
  assert.equal(ignored.length, 0);

  const strippedBackticks = 'nwa_tool_callCopyDownload{"id":"call_1","tool":"read","arguments":{"filePath":"package.json"}}';
  const parsedBare = parseWebResponseToToolCalls(strippedBackticks, ['read', 'edit']);
  assert.equal(parsedBare.length, 1);
  assert.equal(parsedBare[0].function.name, 'read');
  assert.deepEqual(JSON.parse(parsedBare[0].function.arguments), { filePath: 'package.json' });
});

test('nwa-subagent auto picks online model and fails over cleanly, plus count_tokens works', async () => {
  const broker = createWebTabBroker({ minGapMs: 0, noTabTimeoutMs: 500, defaultTimeoutMs: 5000 });
  broker.registerTabHeartbeat({ provider: 'chatgpt', tabId: 'cg-1', mode: 'chat' });
  const proxy = createWebOpenAiProxy({ broker });

  const server = http.createServer((req, res) => {
    proxy.handleHttpRequest(req, res, new URL(req.url, 'http://127.0.0.1'));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    // 1. Anthropic count_tokens endpoint
    const ct = await fetch(`${baseUrl}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'hello world' }] })
    }).then(r => r.json());
    assert.ok(ct.input_tokens > 0);

    // 2. Auto web subagent picks chatgpt-web (only online tab) and passes newChat flag
    const subPromise = runDirectWebSubagent({
      prompt: 'Ping subagent',
      model: 'auto',
      newChat: true,
      baseUrl
    });

    let claimed = null;
    for (let i = 0; i < 20; i++) {
      const next = await fetch(`${baseUrl}/api/web-proxy/next?provider=chatgpt&tabId=cg-1`).then(r => r.json());
      if (next.job) { claimed = next.job; break; }
      await new Promise(r => setTimeout(r, 20));
    }
    assert.ok(claimed);
    assert.equal(claimed.startNewChat, true);
    await fetch(`${baseUrl}/api/web-proxy/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId: claimed.jobId, text: 'SUBAGENT_OK' })
    });

    const out = await subPromise;
    assert.equal(out.ok, true);
    assert.equal(out.model, 'chatgpt-web');
    assert.equal(out.reply, 'SUBAGENT_OK');

    // 3. /api/web-proxy/heartbeat registers tab online without claiming jobs
    const hb = await fetch(`${baseUrl}/api/web-proxy/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'gemini', tabId: 'gem-hb-1', mode: 'chat', activeModel: 'heli' })
    }).then(r => r.json());
    assert.equal(hb.ok, true);
    const models = await fetch(`${baseUrl}/v1/models`).then(r => r.json());
    const gem = models.data.find(m => m.id === 'gemini-web');
    assert.equal(gem.online, true);
    assert.deepEqual(gem.detectedModels, ['heli']);
  } finally {
    await new Promise(r => server.close(r));
  }
});
