import { buildDomToolSystemPrompt, projectToolsForDeepSeekDom, projectToolsForChatGpt } from './provider-profiles.mjs';

function jsonText(value) {
  try { return typeof value === 'string' ? value : JSON.stringify(value, null, 2); } catch { return String(value ?? ''); }
}

function messageText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => {
    if (typeof part === 'string') return part;
    if (part?.text) return part.text;
    if (part?.type === 'tool_result') return `[tool_result id="${part.tool_use_id || ''}"]${jsonText(part.content)}[/tool_result]`;
    return '';
  }).filter(Boolean).join('\n');
  return content == null ? '' : jsonText(content);
}

export function extractAnthropicSystemAndMessages(body = {}) {
  let system = '';
  if (typeof body.system === 'string') system = body.system;
  else if (Array.isArray(body.system)) system = body.system.map(part => part?.text || '').filter(Boolean).join('\n');

  const messages = (Array.isArray(body.messages) ? body.messages : []).map(message => {
    if (Array.isArray(message.content)) {
      const content = message.content.map(part => {
        if (part?.type === 'text') return { type: 'text', text: part.text || '' };
        if (part?.type === 'tool_use') return { type: 'text', text: `[tool_use id="${part.id}" name="${part.name}"]${jsonText(part.input)}[/tool_use]` };
        if (part?.type === 'tool_result') return { type: 'text', text: `[tool_result id="${part.tool_use_id || ''}"]${jsonText(part.content)}[/tool_result]` };
        return { type: 'text', text: jsonText(part) };
      });
      return { role: message.role, content };
    }
    return { role: message.role, content: messageText(message.content) };
  });
  return { system, messages };
}

function compactSystemTextForWeb(text) {
  let out = String(text || '');
  // If this is OpenCode's huge (~14-40KB) default harness prompt, preserve essential <env>, skills IDs, and user turns in <1.2KB
  if (/You are an AI agent running in OpenCode/i.test(out)) {
    const envMatch = out.match(/<env>[\s\S]*?<\/env>/i);
    const skillsMatch = out.match(/<available_skills>[\s\S]*?<\/available_skills>/i);
    const skillIds = skillsMatch ? [...skillsMatch[0].matchAll(/<id>([^<]+)<\/id>/gi)].map(m => m[1].trim()).filter(Boolean) : [];
    const userIdx = out.lastIndexOf('\nuser:');
    const tail = userIdx >= 0 ? out.slice(userIdx) : '';
    const header = [
      'system: You are a concise local coding agent running in OpenCode.',
      'Answer normally for chat/questions. Only emit ```nwa_tool_call JSON blocks when you actually need to inspect/edit files or run commands.',
      envMatch ? envMatch[0] : '',
      skillIds.length ? `<available_skills>${skillIds.slice(0, 20).join(', ')}</available_skills>` : ''
    ].filter(Boolean).join('\n');
    return `${header}${tail}`;
  }
  out = out.replace(/<available_skills>[\s\S]*?<\/available_skills>/gi, (block) => {
    const ids = [...block.matchAll(/<id>([^<]+)<\/id>/gi)].map(m => m[1].trim()).filter(Boolean);
    return ids.length ? `<available_skills>${ids.join(', ')}</available_skills>` : '';
  });
  out = out.replace(/<mcp_instructions>[\s\S]*?<\/mcp_instructions>/gi, '<mcp_instructions>(MCP tools available via host harness)</mcp_instructions>');
  return out;
}

function formatCompactToolSignature(tool) {
  const schema = tool.inputSchema || tool.parameters || {};
  const props = schema && typeof schema.properties === 'object' && schema.properties ? schema.properties : {};
  const req = new Set(Array.isArray(schema.required) ? schema.required : []);
  const params = Object.keys(props).slice(0, 8).map(k => (req.has(k) ? k : `${k}?`)).join(', ');
  const desc = String(tool.description || '').replace(/\s+/g, ' ').trim().slice(0, 90);
  return `- ${tool.name}(${params})${desc ? `: ${desc}` : ''}`;
}

function tryHandleUtilityTitleRequest(messages = []) {
  if (!Array.isArray(messages) || !messages.length) return null;
  const sysText = messages.filter(m => m?.role === 'system').map(m => messageText(m.content)).join('\n');
  if (!/You name conversations so the user can find them later/i.test(sysText)) return null;
  const userText = messages.filter(m => m?.role === 'user').map(m => messageText(m.content)).join('\n');
  const msgMatch = userText.match(/<message>\s*([\s\S]*?)\s*<\/message>/i);
  const raw = (msgMatch ? msgMatch[1] : userText).replace(/\s+/g, ' ').trim();
  if (!raw || /^(hi|hello|hey|alo|chào|test|ping)[!.?]*$/i.test(raw)) return 'Greeting';
  const words = raw.split(/\s+/).slice(0, 5).join(' ').replace(/["'`.,!?:;]+$/g, '');
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'New coding session';
}

export function formatOpenAiTurnForWeb(input = {}) {
  const messages = Array.isArray(input.messages) ? input.messages : [];
  const tools = Array.isArray(input.tools) ? input.tools : [];
  const provider = input.provider || 'gemini';
  const deltaPrompt = typeof input.deltaPrompt === 'string' ? input.deltaPrompt : '';
  const isContinuation = Boolean(input.isContinuation);
  const transcript = compactSystemTextForWeb(deltaPrompt || messages.map(message => {
    const role = message.role || 'message';
    return `${role}: ${messageText(message.content)}`;
  }).join('\n\n'));

  if (!tools.length || isContinuation) return transcript;
  const normalizedTools = tools.map(tool => ({
    name: tool?.name || tool?.function?.name || '',
    description: String(tool?.description || tool?.function?.description || '').replace(/\s+/g, ' ').trim().slice(0, 180),
    inputSchema: tool?.function?.parameters || tool?.inputSchema || tool?.input_schema || tool?.parameters || { type: 'object', properties: {} }
  })).filter(t => t.name);
  if (!normalizedTools.length) return transcript;
  // Preserve caller's exact OpenCode/Claude tool names (never alias them to ChatGPT MCP connector names here!)
  const toolSignatures = normalizedTools.slice(0, 20).map(formatCompactToolSignature).join('\n');
  const protocol = [
    'OUTPUT FORMAT FOR EXTERNAL CLI PARSER:',
    'I am running an external CLI harness on my computer that parses your text response.',
    'You do not execute tools yourself — when a step needs a local tool from LOCAL_TOOLS below, simply output a fenced ```nwa_tool_call JSON code block with the exact tool name and parameter keys so my CLI can parse it, run it locally, and paste the output back to you as [NWA_TOOL_RESULT ...]:',
    '```nwa_tool_call',
    '{"id":"call_1","tool":"tool_name","arguments":{}}',
    '```',
    'When a local action is needed, reply with ONLY the ```nwa_tool_call JSON block for the next step and wait for me to paste [NWA_TOOL_RESULT ...].',
    'When no tool is needed or all required results are already pasted, reply normally in plain text.'
  ].join('\n');
  return `${protocol}\n\nLOCAL_TOOLS\n${toolSignatures}\n\nTURN\n${transcript}`;
}

export function parseWebResponseToToolCalls(text, allowedToolNames = null) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const calls = [];
  const seen = new Set();
  const allowedSet = Array.isArray(allowedToolNames) && allowedToolNames.length
    ? new Set(allowedToolNames.map(n => String(n).trim()).filter(Boolean))
    : null;
  const blockPattern = /```(?:nwa_tool_call|nwa_tool_calls|mcp_call|json)\s*\n([\s\S]*?)```/gi;
  let match;
  while ((match = blockPattern.exec(text))) {
    const langTag = match[0].slice(3).split(/\s/)[0].toLowerCase();
    const isFallbackJson = langTag === 'json';
    const block = match[1].trim();
    const candidates = [];
    try {
      const parsed = JSON.parse(block);
      if (Array.isArray(parsed)) candidates.push(...parsed);
      else candidates.push(parsed);
    } catch {
      for (const line of block.split(/\r?\n/)) {
        if (!line.trim()) continue;
        try { candidates.push(JSON.parse(line)); } catch {}
      }
    }
    for (const candidate of candidates) {
      const name = candidate?.tool || candidate?.name || candidate?.function?.name;
      if (!name) continue;
      if (isFallbackJson) {
        const hasArgs = candidate?.arguments !== undefined || candidate?.input !== undefined;
        if (!hasArgs) continue;
        if (allowedSet && !allowedSet.has(String(name))) continue;
      }
      let args = candidate?.arguments ?? candidate?.input ?? candidate?.function?.arguments ?? {};
      if (typeof args === 'string') {
        try { args = JSON.parse(args); } catch { args = {}; }
      }
      const id = candidate?.id || `call_${calls.length + 1}`;
      if (!seen.has(id)) {
        seen.add(id);
        calls.push({ id: String(id), type: 'function', function: { name: String(name), arguments: JSON.stringify(args ?? {}) } });
      }
    }
  }
  // Fallback: if a web UI stripped triple-backticks (e.g. "nwa_tool_callCopyDownload{\"id\":\"call_1\",\"tool\":\"read\",...}")
  if (calls.length === 0 && /"tool"\s*:\s*"/.test(text) && /"arguments"\s*:\s*\{/.test(text)) {
    const startIdx = text.indexOf('{');
    const endIdx = text.lastIndexOf('}');
    if (startIdx >= 0 && endIdx > startIdx) {
      try {
        const parsed = JSON.parse(text.slice(startIdx, endIdx + 1));
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const candidate of items) {
          const name = candidate?.tool || candidate?.name;
          if (!name) continue;
          if (allowedSet && !allowedSet.has(String(name))) continue;
          const args = candidate?.arguments ?? candidate?.input ?? {};
          const id = candidate?.id || `call_${calls.length + 1}`;
          if (!seen.has(id)) {
            seen.add(id);
            calls.push({ id: String(id), type: 'function', function: { name: String(name), arguments: JSON.stringify(args ?? {}) } });
          }
        }
      } catch {}
    }
  }
  return calls;
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function openAiError(error) {
  const status = error?.status || 500;
  return { status, body: { error: { message: error?.message || 'Web provider request failed', type: 'web_proxy_error', code: error?.errorCode || null } } };
}

export function createWebOpenAiProxy({ broker, logger = console }) {
  if (!broker) throw new Error('createWebOpenAiProxy requires a broker');

  async function handleHttpRequest(req, res, parsedUrl) {
    const url = parsedUrl || new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;

    try {
      if (req.method === 'GET' && pathname === '/v1/models') {
        return sendJson(res, 200, { object: 'list', data: broker.listAvailableModels() });
      }

      if (req.method === 'POST' && pathname === '/v1/chat/completions') {
        const body = await readJson(req);
        const spec = broker.resolveModelSpec(body.model);
        const fastTitle = tryHandleUtilityTitleRequest(body.messages);
        if (fastTitle !== null) {
          const now = Math.floor(Date.now() / 1000);
          if (body.stream) {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'text/event-stream');
            res.setHeader('Cache-Control', 'no-cache');
            res.setHeader('Connection', 'keep-alive');
            res.write(`data: ${JSON.stringify({ id: `chatcmpl-${now}`, object: 'chat.completion.chunk', created: now, model: spec.modelId, choices: [{ index: 0, delta: { role: 'assistant', content: fastTitle }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: `chatcmpl-${now}`, object: 'chat.completion.chunk', created: now, model: spec.modelId, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
            res.write('data: [DONE]\n\n');
            return res.end();
          }
          return sendJson(res, 200, {
            id: `chatcmpl-${now}`,
            object: 'chat.completion',
            created: now,
            model: spec.modelId,
            choices: [{ index: 0, message: { role: 'assistant', content: fastTitle }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
          });
        }
        const sessionKey = body.user || body.metadata?.session_id || 'openai-default';
        const forceNewChat = Boolean(body.new_chat || body.start_new_chat || req.headers['x-nwa-new-chat'] === '1');
        const rot = typeof broker.shouldRotateChat === 'function'
          ? broker.shouldRotateChat({ provider: spec.provider, sessionKey, forceNewChat })
          : { rotate: forceNewChat, reason: '' };
        let prompt = formatOpenAiTurnForWeb({ messages: body.messages, tools: body.tools, provider: spec.provider, workspace: sessionKey });
        if (broker.computeDeltaPrompt) {
          const deltaText = broker.computeDeltaPrompt({
            sessionKey,
            messages: body.messages,
            tools: body.tools,
            provider: spec.provider,
            forceNewChat: rot.rotate
          });
          const isContinuation = !rot.rotate && !String(deltaText || '').startsWith('[NWA_WEB_SESSION ');
          prompt = formatOpenAiTurnForWeb({ messages: body.messages, tools: body.tools, provider: spec.provider, workspace: sessionKey, deltaPrompt: deltaText, isContinuation });
        }

        let chunks = [];
        let reasoning = [];
        if (body.stream) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/event-stream');
          res.setHeader('Cache-Control', 'no-cache');
          res.setHeader('Connection', 'keep-alive');
        }
        let activeJobId = null;
        const onClientAbort = () => {
          if (activeJobId && !res.writableEnded && typeof broker.cancelJob === 'function') {
            broker.cancelJob(activeJobId);
          }
        };
        res.on('close', onClientAbort);
        const result = await broker.enqueueTurn({
          provider: spec.provider,
          mode: spec.mode,
          modelTier: spec.modelTier || '',
          thinkingLevel: spec.thinkingLevel || '',
          uiMode: spec.uiMode || '',
          prompt,
          sessionKey,
          startNewChat: rot.rotate,
          timeoutMs: body.timeoutMs,
          onJobCreated: (id) => { activeJobId = id; },
          onChunk: body.stream ? ({ delta, reasoningDelta }) => {
            if (delta) {
              chunks.push(delta);
              res.write(`data: ${JSON.stringify({ id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: spec.modelId, choices: [{ index: 0, delta: { content: delta }, finish_reason: null }] })}\n\n`);
            }
            if (reasoningDelta) {
              reasoning.push(reasoningDelta);
              res.write(`data: ${JSON.stringify({ id: `chatcmpl-${Date.now()}`, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: spec.modelId, choices: [{ index: 0, delta: { reasoning_content: reasoningDelta }, finish_reason: null }] })}\n\n`);
            }
          } : null
        });
        const declaredToolNames = Array.isArray(body.tools) ? body.tools.map(t => t?.name || t?.function?.name).filter(Boolean) : null;
        const toolCalls = parseWebResponseToToolCalls(result.text, declaredToolNames);
        const now = Math.floor(Date.now() / 1000);
        if (body.stream) {
          if (toolCalls.length) {
            res.write(`data: ${JSON.stringify({ id: `chatcmpl-${now}`, object: 'chat.completion.chunk', created: now, model: spec.modelId, choices: [{ index: 0, delta: { tool_calls: toolCalls.map((call, index) => ({ index, id: call.id, type: 'function', function: call.function })) }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: `chatcmpl-${now}`, object: 'chat.completion.chunk', created: now, model: spec.modelId, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })}\n\n`);
          } else {
            if (!chunks.length && result.text) res.write(`data: ${JSON.stringify({ id: `chatcmpl-${now}`, object: 'chat.completion.chunk', created: now, model: spec.modelId, choices: [{ index: 0, delta: { content: result.text }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ id: `chatcmpl-${now}`, object: 'chat.completion.chunk', created: now, model: spec.modelId, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
          }
          res.write('data: [DONE]\n\n');
          return res.end();
        }

        const response = {
          id: `chatcmpl-${now}`,
          object: 'chat.completion',
          created: now,
          model: spec.modelId,
          choices: [{
            index: 0,
            message: toolCalls.length
              ? { role: 'assistant', content: null, tool_calls: toolCalls }
              : { role: 'assistant', content: result.text || '' },
            finish_reason: toolCalls.length ? 'tool_calls' : 'stop'
          }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
        };
        if (spec.provider === 'deepseek' && result.reasoningText) response.choices[0].message.reasoning_content = result.reasoningText;
        return sendJson(res, 200, response);
      }

      if (req.method === 'POST' && pathname === '/v1/messages/count_tokens') {
        const body = await readJson(req);
        const approx = Math.max(1, Math.ceil(JSON.stringify(body || {}).length / 4));
        return sendJson(res, 200, { input_tokens: approx });
      }

      if (req.method === 'POST' && pathname === '/v1/messages') {
        const body = await readJson(req);
        const { system, messages } = extractAnthropicSystemAndMessages(body);
        const modelId = body.model || 'web-auto';
        const spec = broker.resolveModelSpec(/(?:web-auto|auto|gemini|chatgpt|gpt-web|deepseek)/i.test(modelId) ? modelId : 'web-auto');
        const sessionKey = body.metadata?.session_id || body.metadata?.user_id || 'anthropic-default';
        const forceNewChat = Boolean(body.new_chat || req.headers['x-nwa-new-chat'] === '1');
        const rot = typeof broker.shouldRotateChat === 'function'
          ? broker.shouldRotateChat({ provider: spec.provider, sessionKey, forceNewChat })
          : { rotate: forceNewChat, reason: '' };
        const compactSys = system.length > 3500
          ? `${system.slice(0, 2200)}\n...[system prompt compacted for web tab]...\n${system.slice(-800)}`
          : system;
        const allMsgs = compactSys ? [{ role: 'system', content: compactSys }, ...messages] : messages;
        let prompt = formatOpenAiTurnForWeb({ messages: allMsgs, tools: body.tools, provider: spec.provider, workspace: body.metadata?.workspace || 'active' });
        if (broker.computeDeltaPrompt) {
          const deltaText = broker.computeDeltaPrompt({ sessionKey, messages: allMsgs, tools: body.tools, provider: spec.provider, forceNewChat: rot.rotate });
          const isContinuation = !rot.rotate && !String(deltaText || '').startsWith('[NWA_WEB_SESSION ');
          prompt = formatOpenAiTurnForWeb({ messages: allMsgs, tools: body.tools, provider: spec.provider, deltaPrompt: deltaText, isContinuation });
        }
        let activeJobId = null;
        res.on('close', () => {
          if (activeJobId && !res.writableEnded && typeof broker.cancelJob === 'function') broker.cancelJob(activeJobId);
        });
        const result = await broker.enqueueTurn({
          provider: spec.provider,
          mode: spec.mode,
          modelTier: spec.modelTier || '',
          thinkingLevel: spec.thinkingLevel || '',
          uiMode: spec.uiMode || '',
          prompt,
          sessionKey,
          startNewChat: rot.rotate,
          timeoutMs: body.timeoutMs,
          onJobCreated: (id) => { activeJobId = id; }
        });
        const declaredToolNames = Array.isArray(body.tools) ? body.tools.map(t => t?.name || t?.function?.name).filter(Boolean) : null;
        const toolCalls = parseWebResponseToToolCalls(result.text, declaredToolNames);
        const content = [];
        if (!toolCalls.length) content.push({ type: 'text', text: result.text || '' });
        else {
          for (const call of toolCalls) {
            content.push({ type: 'tool_use', id: call.id, name: call.function.name, input: JSON.parse(call.function.arguments || '{}') });
          }
        }

        if (body.stream) {
          res.statusCode = 200;
          res.setHeader('Content-Type', 'text/event-stream');
          res.setHeader('Cache-Control', 'no-cache');
          res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { id: `msg_${Date.now()}`, type: 'message', role: 'assistant', content: [], model: modelId, stop_reason: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`);
          let blockIndex = 0;
          for (const block of content) {
            if (block.type === 'text') {
              res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: blockIndex, content_block: { type: 'text', text: '' } })}\n\n`);
              res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: block.text } })}\n\n`);
            } else {
              res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: blockIndex, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } })}\n\n`);
              res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: blockIndex, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })}\n\n`);
            }
            res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: blockIndex })}\n\n`);
            blockIndex++;
          }
          res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: toolCalls.length ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 0 } })}\n\n`);
          res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
          return res.end();
        }
        return sendJson(res, 200, {
          id: `msg_${Date.now()}`,
          type: 'message',
          role: 'assistant',
          model: modelId,
          content,
          stop_reason: toolCalls.length ? 'tool_use' : 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 0, output_tokens: 0 }
        });
      }

      if (pathname === '/api/web-proxy/next' && req.method === 'GET') {
        const remote = req.socket?.remoteAddress || '';
        if (remote && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
          return sendJson(res, 403, { error: { message: 'Extension endpoints are loopback-only', type: 'forbidden' } });
        }
        const provider = url.searchParams.get('provider');
        const tabId = url.searchParams.get('tabId') || '';
        const convId = url.searchParams.get('convId') || '';
        const mode = url.searchParams.get('mode') || '';
        const activeModel = url.searchParams.get('activeModel') || '';
        return sendJson(res, 200, broker.claimNextJob({ provider, tabId, convId, mode, activeModel }));
      }

      if (req.method === 'POST' && ['/api/web-proxy/chunk', '/api/web-proxy/complete', '/api/web-proxy/heartbeat'].includes(pathname)) {
        const remote = req.socket?.remoteAddress || '';
        if (remote && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
          return sendJson(res, 403, { error: { message: 'Extension endpoints are loopback-only', type: 'forbidden' } });
        }
        const body = await readJson(req);
        if (pathname.endsWith('/heartbeat')) return sendJson(res, 200, broker.registerTabHeartbeat(body));
        if (pathname.endsWith('/chunk')) return sendJson(res, 200, broker.pushJobChunk(body));
        return sendJson(res, 200, broker.completeJob(body));
      }

      if (req.method === 'POST' && pathname === '/api/web-proxy/clear') {
        const remote = req.socket?.remoteAddress || '';
        if (remote && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
          return sendJson(res, 403, { error: { message: 'Extension endpoints are loopback-only', type: 'forbidden' } });
        }
        const body = await readJson(req).catch(() => ({}));
        return sendJson(res, 200, typeof broker.clearQueue === 'function' ? broker.clearQueue(body.provider || '') : { ok: true, cleared: 0 });
      }

      if (req.method === 'GET' && pathname === '/api/web-proxy/status') {
        const remote = req.socket?.remoteAddress || '';
        if (remote && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
          return sendJson(res, 403, { error: { message: 'Extension endpoints are loopback-only', type: 'forbidden' } });
        }
        return sendJson(res, 200, broker.getStatus());
      }

      sendJson(res, 404, { error: { message: 'Not found', type: 'not_found' } });
    } catch (error) {
      logger.error?.('web proxy error', error);
      if (res.headersSent) {
        try { res.end(); } catch {}
        return;
      }
      const mapped = openAiError(error);
      sendJson(res, mapped.status, mapped.body);
    }
  }

  return { handleHttpRequest };
}
