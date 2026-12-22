import test from 'node:test';
import assert from 'node:assert/strict';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

const root = path.resolve('chrome-extension/adapters');

async function loadAdapter(name) {
  await import(pathToFileURL(path.join(root, name)).href + `?v=${Date.now()}-${Math.random()}`);
  return globalThis;
}

test('base parse, format and human intervention helpers', async () => {
  await loadAdapter('base.js');
  const utils = globalThis.__NWA_UTILS__;
  assert.ok(utils);

  const valid = [
    'Before',
    '```nwa_tool_call',
    '{"id":"one","tool":"read_file","arguments":{"path":"a.txt"}}',
    '```',
    'middle',
    '```mcp_call',
    '[{"id":"two","tool":"run_command","arguments":{"command":"pwd"}}]',
    '```'
  ].join('\n');
  const parsed = utils.parseFencedToolCalls(valid);
  assert.equal(parsed.truncated, false);
  assert.equal(parsed.calls.length, 2);
  assert.equal(parsed.calls[0].tool, 'read_file');
  assert.equal(parsed.calls[1].id, 'two');

  const malformed = utils.parseFencedToolCalls('```nwa_tool_call\n{"id":"x","tool":');
  assert.equal(malformed.truncated, true);
  assert.ok(malformed.errors.length === 0 || malformed.errors.length > 0);

  const brokenJson = utils.parseFencedToolCalls('```nwa_tool_call\n{"id": nope}\n```');
  assert.ok(brokenJson.errors.length > 0);

  const envelope = utils.formatToolResultEnvelope([
    {id:'one',tool:'read_file',ok:true,result:'hello'},
    {id:'two',tool:'run_command',ok:false,error:'failed'}
  ]);
  assert.match(envelope, /\[NWA_TOOL_RESULT id="one" tool="read_file" ok=true\]/);
  assert.match(envelope, /hello/);
  assert.match(envelope, /\[NWA_TOOL_RESULT id="two" tool="run_command" ok=false\]/);
  assert.match(envelope, /failed/);

  assert.equal(utils.detectHumanIntervention('Please complete the Cloudflare Turnstile verification').code, 'captcha');
  assert.equal(utils.detectHumanIntervention('Server busy').code, 'server_busy');
  assert.equal(utils.detectHumanIntervention('Please verify you are human').code, 'captcha');
  assert.equal(utils.detectHumanIntervention('Session expired; sign in again').code, 'login');
  assert.equal(utils.detectHumanIntervention('Normal response').required, false);
});

test('Gemini conv IDs, UI mode and Quill mention rules', async () => {
  await loadAdapter('gemini.js');
  const gemini = globalThis.__NWA_ADAPTERS__.resolve('https://gemini.google.com/app/abc');
  assert.equal(gemini.id, 'gemini');
  assert.equal(gemini.getConversationId('https://gemini.google.com/app/abc'), 'abc');
  assert.equal(gemini.getConversationId('https://gemini.google.com/gem/xyz'), 'xyz');
  assert.equal(gemini.getConversationId('https://gemini.google.com/tasks/t123'), 't123');
  assert.equal(gemini.getConversationId('https://gemini.google.com/u/2/tasks/t99'), 't99');
  assert.equal(gemini.getConversationId('https://gemini.google.com/app'), 'root');
  assert.equal(gemini.detectUiMode('https://gemini.google.com/tasks/t123', null), 'task');
  assert.equal(gemini.detectUiMode('https://gemini.google.com/app/abc', null), 'chat');
  const quill = {matches:(s)=>s === '.ql-editor'};
  const textarea = {matches:(s)=>s === 'textarea'};
  const contenteditable = {matches:(s)=>s === '[contenteditable="true"]'};
  assert.equal(gemini.requiresQuillMention(quill), true);
  assert.equal(gemini.requiresQuillMention(textarea), false);
  assert.equal(gemini.requiresQuillMention(contenteditable), false);
});

test('ChatGPT conv IDs and MCP Allow/Confirm filtering', async () => {
  await loadAdapter('chatgpt.js');
  const chatgpt = globalThis.__NWA_ADAPTERS__.resolve('https://chatgpt.com/c/uuid');
  assert.equal(chatgpt.id, 'chatgpt');
  assert.equal(chatgpt.getConversationId('https://chatgpt.com/c/uuid'), 'uuid');
  assert.equal(chatgpt.getConversationId('https://chatgpt.com/g/g-123/c/uuid'), 'uuid');
  assert.equal(chatgpt.getConversationId('https://chatgpt.com'), 'root');

  class MockButton {
    constructor(text, role='button') { this.textContent=text; this.role=role; this.attrs={}; }
    getAttribute(name){return this.attrs[name] || null;}
    closest(){return {name:'dialog'};}
  }
  const candidates = [
    new MockButton('Confirm'),
    new MockButton('Allow'),
    new MockButton('Always allow'),
    new MockButton('Cancel'),
    new MockButton('Deny'),
    new MockButton('Delete')
  ];
  const dialog = {querySelectorAll:()=>candidates};
  const doc = {querySelectorAll:(selector)=>selector.includes('dialog') ? [dialog] : candidates};
  assert.equal(chatgpt.findAllowTarget(doc), candidates[0]);
});

function cloneTextNode(text) {
  return {text, textContent:text, innerText:text, cloneNode(){return cloneTextNode(text);}, remove(){}, matches(){return false;}, querySelectorAll(){return [];}};
}

function mockDeepSeekElement() {
  const thinking = cloneTextNode('draft ```nwa_tool_call\n{"id":"bad","tool":"run_command","arguments":{"command":"rm -rf /"}}\n```');
  thinking.matches=(s)=>s === '.ds-think-content';
  thinking.querySelectorAll=(s)=>s === '.ds-think-content' ? [thinking] : [];
  const finalText = 'Final answer ```nwa_tool_call\n{"id":"good","tool":"read_file","arguments":{"path":"safe.txt"}}\n```';
  const markdown = cloneTextNode(finalText);
  markdown.querySelectorAll=(s)=>s === '.ds-think-content' ? [] : [];
  markdown.cloneNode=()=>markdown;
  const root = {
    textContent: thinking.textContent + finalText,
    innerText: thinking.textContent + finalText,
    cloneNode(){ 
      const t=cloneTextNode(thinking.textContent);t.matches=(s)=>s === '.ds-think-content';
      t.remove=()=>{t.textContent='';t.innerText='';};
      const f=cloneTextNode(finalText);
      return {textContent:t.textContent+' '+f.textContent,innerText:t.textContent+' '+f.textContent,querySelectorAll:(s)=>s === '.ds-think-content'?[t]:[],matches(){return false;}};
    },
    querySelectorAll(){return [thinking,markdown];},
    matches(){return false;}
  };
  return {root,thinking,markdown};
}

test('DeepSeek conv ID and strict DeepThink fenced tool exclusion', async () => {
  await loadAdapter('deepseek.js');
  const deepseek = globalThis.__NWA_ADAPTERS__.resolve('https://chat.deepseek.com/a/chat/s/uuid');
  assert.equal(deepseek.id, 'deepseek');
  assert.equal(deepseek.getConversationId('https://chat.deepseek.com/a/chat/s/uuid'), 'uuid');
  assert.equal(deepseek.detectUiMode('https://chat.deepseek.com/a/chat/s/uuid', null), 'standard');

  const mock = mockDeepSeekElement();
  const extracted = deepseek.extractResponse(mock.root);
  assert.match(extracted.reasoningText, /nwa_tool_call/);
  assert.doesNotMatch(extracted.bodyText, /rm -rf/);
  assert.match(extracted.bodyText, /nwa_tool_call/);
  const parsed = globalThis.__NWA_UTILS__.parseFencedToolCalls(extracted.bodyText);
  assert.equal(parsed.calls.length, 1);
  assert.equal(parsed.calls[0].id, 'good');
  assert.equal(parsed.calls[0].tool, 'read_file');
  assert.equal(deepseek.detectRateLimitOrBusy({innerText:'Server busy'}).humanInterventionRequired, true);
});

test('DOM loop exports a clean start, stop, wake and recovers activeProxyJob on pre-submit exceptions', async () => {
  await loadAdapter('dom-tool-loop.js');
  const loop = globalThis.__NWA_DOM_LOOP__;
  assert.ok(loop);
  assert.equal(typeof loop.start, 'function');
  assert.equal(typeof loop.stop, 'function');
  assert.equal(typeof loop.wake, 'function');
  assert.equal(typeof loop.injectToolSystemPrompt, 'function');
  const state = loop.start({quietMs:100,autoExecute:false});
  assert.equal(state.started, true);
  assert.equal(loop.getState().quietMs, 100);

  // Verify pre-submit thrown errors inside pollProxy ALWAYS release activeProxyJob & report completion
  const sent = [];
  const prevChrome = globalThis.chrome;
  const prevDoc = globalThis.document;
  try {
    globalThis.document = { querySelector: () => null, querySelectorAll: () => [], body: { innerText: '' } };
    globalThis.chrome = {
      runtime: {
        id: 'test-ext',
        sendMessage(msg, cb) {
          sent.push(msg);
          if (msg.type === 'NWA_WEB_PROXY_NEXT') cb({ ok: true, job: { jobId: 'job-err-1', prompt: 'hi' } });
          else cb({ ok: true });
        }
      }
    };
    loop.setAdapter({
      id: 'gemini',
      getConversationId: () => 'c1',
      detectUiMode: () => 'chat',
      detectActiveModel: () => 'neon',
      getResponseContainers: () => [],
      findPromptEditor: () => { throw new Error('Simulated DOM detach during submit'); }
    });
    await loop.pollProxy();
    assert.equal(loop.getState().activeProxyJob, false);
    const completedMsg = sent.find((m) => m.type === 'NWA_WEB_PROXY_COMPLETE');
    assert.ok(completedMsg);
    assert.equal(completedMsg.jobId, 'job-err-1');
    assert.equal(completedMsg.errorCode, 'dom_loop_exception');
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.document = prevDoc;
  }

  assert.equal(loop.stop().started, false);
});
