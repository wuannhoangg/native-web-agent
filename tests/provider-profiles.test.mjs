import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SUPPORTED_WEB_PROVIDERS,
  ALLOWED_WEB_ORIGINS,
  isAllowedWebOrigin,
  isAllowedExtensionOrWebOrigin,
  detectWebProviderFromUrl,
  isSupportedProviderTabUrl,
  detectCloudClientFamily,
  isCloudWebFamily,
  CHATGPT_TOOL_ALIASES,
  resolveProviderToolAlias,
  projectToolsForChatGpt,
  DEEPSEEK_DOM_TOOL_NAMES,
  projectToolsForDeepSeekDom,
  buildDomToolSystemPrompt,
  buildProviderInstructions
} from '../src/bridge/provider-profiles.mjs';

test('provider origins and URL detection', () => {
  assert.deepEqual([...SUPPORTED_WEB_PROVIDERS], ['gemini', 'chatgpt', 'deepseek']);
  assert.equal(ALLOWED_WEB_ORIGINS.length, 4);
  assert.equal(isAllowedWebOrigin(' HTTPS://CHATGPT.COM '), true);
  assert.equal(isAllowedWebOrigin('https://evil.example'), false);
  assert.equal(isAllowedExtensionOrWebOrigin('chrome-extension://abcdef'), true);
  assert.equal(isAllowedExtensionOrWebOrigin('moz-extension://abcdef'), true);
  assert.equal(isAllowedExtensionOrWebOrigin('http://127.0.0.1:3845'), true);
  assert.equal(isAllowedExtensionOrWebOrigin('http://localhost:3000'), true);
  assert.equal(detectWebProviderFromUrl('https://gemini.google.com/app'), 'gemini');
  assert.equal(detectWebProviderFromUrl('https://chatgpt.com/c/1'), 'chatgpt');
  assert.equal(detectWebProviderFromUrl('https://chat.deepseek.com/a/chat/s/1'), 'deepseek');
  assert.equal(isSupportedProviderTabUrl('https://chat.openai.com/'), true);
  assert.equal(isSupportedProviderTabUrl('https://example.com'), false);
});

test('cloud client family detection', () => {
  assert.equal(detectCloudClientFamily({ profileParam: 'deepseek_dom' }), 'deepseek');
  assert.equal(detectCloudClientFamily({ origin: 'https://chatgpt.com' }), 'chatgpt');
  assert.equal(detectCloudClientFamily({ clientName: 'OpenAI Codex' }), 'chatgpt');
  assert.equal(detectCloudClientFamily({ userAgent: 'Mozilla DeepSeek' }), 'deepseek');
  assert.equal(detectCloudClientFamily({ clientName: 'Gemini IDE' }), 'gemini');
  assert.equal(detectCloudClientFamily({ clientName: 'IDE' }), 'ide');
  assert.equal(detectCloudClientFamily({}), 'cloud');
  assert.equal(isCloudWebFamily('chatgpt'), true);
  assert.equal(isCloudWebFamily('ide'), false);
});

test('ChatGPT aliases and tool projection', () => {
  assert.equal(resolveProviderToolAlias(CHATGPT_TOOL_ALIASES.dsh_exec), 'dsh_exec');
  assert.equal(resolveProviderToolAlias('read_files'), 'read_files');
  const tools = [
    { name: 'dsh_exec', description: 'Run Gemini tasks', inputSchema: { type: 'object', properties: {} } },
    { name: 'read_file', description: 'Read one', inputSchema: { type: 'object', properties: {} } },
    { name: 'read_files', description: 'Read many', inputSchema: { type: 'object', properties: {} } },
    { name: 'subagent_exec', description: 'Delegate', inputSchema: { type: 'object', properties: {} } },
    { name: 'write_file', description: 'Write', inputSchema: { type: 'object', properties: {} } }
  ];
  const projected = projectToolsForChatGpt(tools);
  assert.equal(projected.some(tool => tool.name === 'read_file'), false);
  assert.equal(projected.some(tool => tool.name === 'workspace_run_project_task'), true);
  assert.equal(projected.find(tool => tool.name === 'read_files').annotations.readOnlyHint, true);
  assert.ok(projected.length <= 16);
  assert.ok(projected.every(tool => tool.description.length <= 512));
});

test('DeepSeek DOM projection and prompt', () => {
  const tools = DEEPSEEK_DOM_TOOL_NAMES.map(name => ({ name, description: 'test', inputSchema: { type: 'object', properties: {} } }));
  const projected = projectToolsForDeepSeekDom(tools);
  assert.deepEqual(projected.map(tool => tool.name), [...DEEPSEEK_DOM_TOOL_NAMES]);
  const prompt = buildDomToolSystemPrompt({ provider: 'deepseek', workspace: 'C:\\repo', tools: projected });
  assert.match(prompt, /nwa_tool_call/);
  assert.match(prompt, /NWA_TOOL_RESULT/);
  assert.match(prompt, /batch_action/);
});

test('provider instructions remove web-provider jargon', () => {
  const text = buildProviderInstructions('chatgpt', 'Use the Gemini tab. Carbon blank-thinking lockup. @Local MCP');
  assert.equal(text.includes('Gemini tab'), false);
  assert.equal(text.includes('Carbon blank-thinking lockup'), false);
  assert.equal(text.includes('@Local MCP'), false);
});
