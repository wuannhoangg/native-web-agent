import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { createBridge } from '../bridge.mjs';
import { startGui } from '../gui-server.mjs';

test('Multi-provider server integration: ChatGPT MCP profile, DeepSeek DOM tool loop, and OpenCode web proxy', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nwa-multi-'));
  await fs.writeFile(path.join(tmpDir, 'hello.txt'), 'Hello Native Web Agent!\n', 'utf8');
  const secret = randomBytes(32).toString('hex');
  const bridge = await createBridge({
    root: tmpDir,
    registryRoot: tmpDir,
    secret,
    approvalPolicy: 'auto',
    home: null
  });
  await bridge.listen(0, '127.0.0.1');
  const gui = await startGui({
    bridge,
    getUrl: () => `${bridge.url}/mcp/${secret}`,
    port: 0,
    host: '127.0.0.1'
  });

  try {
    // 1. ChatGPT MCP profile: safe aliased names, readOnlyHint on reads, no duplicate read_file
    const listRes = await fetch(`${bridge.url}/mcp/${secret}?profile=chatgpt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    });
    assert.equal(listRes.status, 200);
    const listJson = await listRes.json();
    const tools = listJson.result?.tools || [];
    assert.ok(tools.length > 0 && tools.length <= 16);
    assert.equal(tools.some(t => t.name === 'read_file'), false, 'read_file should be deduplicated when read_files exists');
    const readFilesTool = tools.find(t => t.name === 'read_files');
    assert.ok(readFilesTool);
    assert.equal(readFilesTool.annotations?.readOnlyHint, true);

    // 2. ChatGPT aliased tool call resolves transparently via bridge
    const callRes = await fetch(`${bridge.url}/mcp/${secret}?profile=chatgpt`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'read_files', arguments: { paths: ['hello.txt'] } }
      })
    });
    assert.equal(callRes.status, 200);
    const callJson = await callRes.json();
    const callText = callJson.result?.content?.map(c => c.text).join('\n') || '';
    assert.match(callText, /Hello Native Web Agent!/);

    // 3. DeepSeek DOM tool schema + execution over loopback GUI server (zero tunnel!)
    const schemaRes = await fetch(`${gui.url}/api/dom-tool/schema?provider=deepseek`, {
      headers: { Origin: 'https://chat.deepseek.com' }
    });
    assert.equal(schemaRes.status, 200);
    const schemaJson = await schemaRes.json();
    assert.equal(schemaJson.ok, true);
    assert.equal(schemaJson.tools.length, 5);
    assert.match(schemaJson.prompt, /nwa_tool_call/);

    const domExecRes = await fetch(`${gui.url}/api/dom-tool/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://chat.deepseek.com' },
      body: JSON.stringify({
        provider: 'deepseek',
        convId: 'ds-conv-1',
        tool: 'read_files',
        arguments: { paths: ['hello.txt'] }
      })
    });
    assert.equal(domExecRes.status, 200);
    const domExecJson = await domExecRes.json();
    assert.equal(domExecJson.ok, true);
    assert.match(JSON.stringify(domExecJson.result), /Hello Native Web Agent!/);

    // 4. Autopilot nudge allows ChatGPT & DeepSeek origins and registers provider heartbeat
    const cgNudge = await fetch(`${gui.url}/api/autopilot/nudge?provider=chatgpt&mode=dom_loop&tab=tab-cg-1&conv=c-123&url=${encodeURIComponent('https://chatgpt.com/c/c-123')}`, {
      headers: { Origin: 'https://chatgpt.com' }
    });
    assert.equal(cgNudge.status, 200);
    const dsNudge = await fetch(`${gui.url}/api/autopilot/nudge?provider=deepseek&mode=deepthink&tab=tab-ds-1&conv=s-456&url=${encodeURIComponent('https://chat.deepseek.com/a/chat/s/s-456')}`, {
      headers: { Origin: 'https://chat.deepseek.com' }
    });
    assert.equal(dsNudge.status, 200);

    // 5. OpenCode Tab-Assisted Web Proxy round-trip (/v1/models + /v1/chat/completions <-> /api/web-proxy/*)
    // Simulate a real DeepSeek extension tab polling /api/web-proxy/next to register online
    await fetch(`${gui.url}/api/web-proxy/next?provider=deepseek&tabId=tab-ds-1&convId=s-456&mode=chat`);
    const modelsJson = await fetch(`${gui.url}/v1/models`).then(r => r.json());
    const dsModel = modelsJson.data.find(m => m.id === 'deepseek-web');
    assert.ok(dsModel);
    assert.equal(dsModel.online, true);

    const completionPromise = fetch(`${gui.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-web',
        messages: [{ role: 'user', content: 'Say hi' }]
      })
    });

    // Simulate DeepSeek tab polling and completing the queued job
    let claimed = null;
    for (let i = 0; i < 20; i++) {
      const next = await fetch(`${gui.url}/api/web-proxy/next?provider=deepseek&tabId=tab-ds-1&convId=s-456`).then(r => r.json());
      if (next.job) {
        claimed = next.job;
        break;
      }
      await new Promise(r => setTimeout(r, 25));
    }
    assert.ok(claimed, 'Expected queued deepseek-web job to be claimed');

    const doneRes = await fetch(`${gui.url}/api/web-proxy/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId: claimed.jobId,
        text: 'Hi from DeepSeek Web tab!',
        reasoningText: 'Internal DeepThink chain'
      })
    });
    assert.equal(doneRes.status, 200);

    const compJson = await (await completionPromise).json();
    assert.equal(compJson.choices[0].message.content, 'Hi from DeepSeek Web tab!');
    assert.equal(compJson.choices[0].message.reasoning_content, 'Internal DeepThink chain');
  } finally {
    await gui.close();
    await bridge.close();
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
});
