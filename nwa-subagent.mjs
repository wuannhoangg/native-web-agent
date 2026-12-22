#!/usr/bin/env node
/**
 * nwa-subagent.mjs — First-Class Web-Quota Subagent Runner for Native Web Agent
 *
 * Allows any orchestrator brain (Antigravity, JARVIS, Claude Code, OpenCode, scripts)
 * to offload reasoning or full coding tasks onto logged-in web tabs (Gemini Web, ChatGPT Web, DeepSeek Web)
 * via http://127.0.0.1:8788/v1 with automatic online-tab selection, failover, and Auto-New-Chat support.
 *
 * Examples:
 *   node nwa-subagent.mjs --model auto --prompt "Summarize this module"
 *   node nwa-subagent.mjs --model gemini-web --new-chat --json --prompt "Explain X"
 *   node nwa-subagent.mjs --model chatgpt-web --mode opencode --cwd C:\repo --prompt "Fix tests"
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_BASE_URL = process.env.NWA_PROXY_URL || `http://127.0.0.1:${process.env.GUI_PORT || 8788}`;
const DEFAULT_ORDER = String(process.env.NWA_WEB_SUBAGENT_ORDER || 'gemini-web,chatgpt-web,deepseek-web')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean);

export async function listOnlineWebModels(baseUrl = DEFAULT_BASE_URL) {
  const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/v1/models`, {
    signal: AbortSignal.timeout(4000)
  });
  if (!res.ok) throw new Error(`Web proxy /v1/models returned HTTP ${res.status}`);
  const data = await res.json();
  return (data.data || []).filter(m => m && m.id !== 'web-auto' && m.online);
}

export async function runDirectWebSubagent({
  prompt,
  system = '',
  model = 'auto',
  sessionKey = '',
  newChat = false,
  timeoutMs = 75000,
  baseUrl = DEFAULT_BASE_URL,
  fallbackOrder = DEFAULT_ORDER
} = {}) {
  if (!prompt || !String(prompt).trim()) throw new Error('prompt is required');
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const reqModel = String(model || 'auto').trim();
  const isAuto = ['auto', 'web-auto', 'web'].includes(reqModel.toLowerCase());

  let candidates;
  if (isAuto) {
    const online = await listOnlineWebModels(cleanBase);
    const onlineIds = new Set(online.map(m => m.id));
    candidates = fallbackOrder.filter(id => onlineIds.has(id));
    for (const m of online) {
      if (!candidates.includes(m.id)) candidates.push(m.id);
    }
    if (!candidates.length) {
      throw new Error('No online web tabs found on Native Web Agent (:8788). Open Gemini/ChatGPT/DeepSeek in Edge/Chrome with the extension loaded.');
    }
  } else {
    candidates = [reqModel.includes('/') ? reqModel.slice(reqModel.lastIndexOf('/') + 1) : reqModel];
  }

  const errors = [];
  for (const candidate of candidates) {
    const started = Date.now();
    try {
      const messages = [];
      if (system && String(system).trim()) messages.push({ role: 'system', content: String(system) });
      messages.push({ role: 'user', content: String(prompt) });

      const res = await fetch(`${cleanBase}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(newChat ? { 'X-NWA-New-Chat': '1' } : {})
        },
        signal: AbortSignal.timeout(timeoutMs + 5000),
        body: JSON.stringify({
          model: candidate,
          user: sessionKey || `nwa-subagent-${candidate}`,
          new_chat: Boolean(newChat),
          timeoutMs,
          messages
        })
      });
      const raw = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(raw); } catch {}
      if (!res.ok) {
        const msg = parsed?.error?.message || raw.slice(0, 240);
        errors.push(`${candidate}: HTTP ${res.status} ${msg}`);
        if (isAuto) continue;
        throw new Error(`${candidate} failed (HTTP ${res.status}): ${msg}`);
      }
      const reply = parsed?.choices?.[0]?.message?.content ?? '';
      const reasoning = parsed?.choices?.[0]?.message?.reasoning_content ?? '';
      return {
        ok: true,
        mode: 'direct',
        model: candidate,
        durMs: Date.now() - started,
        reply,
        ...(reasoning ? { reasoning } : {}),
        attempted: [...errors.map(e => e.split(':')[0]), candidate]
      };
    } catch (err) {
      errors.push(`${candidate}: ${err?.message || err}`);
      if (!isAuto) throw err;
    }
  }
  throw new Error(`All online web subagents failed: ${errors.join(' | ')}`);
}

export async function runOpenCodeWebSubagent({
  prompt,
  model = 'auto',
  cwd = process.cwd(),
  timeoutMs = 120000,
  baseUrl = DEFAULT_BASE_URL,
  fallbackOrder = DEFAULT_ORDER
} = {}) {
  if (!prompt || !String(prompt).trim()) throw new Error('prompt is required');
  let targetModel = String(model || 'auto').trim();
  if (['auto', 'web-auto', 'web'].includes(targetModel.toLowerCase())) {
    const online = await listOnlineWebModels(baseUrl);
    const onlineIds = new Set(online.map(m => m.id));
    const picked = fallbackOrder.find(id => onlineIds.has(id)) || online[0]?.id;
    if (!picked) {
      throw new Error('No online web tabs found on Native Web Agent (:8788).');
    }
    targetModel = `native-web-agent/${picked}`;
  } else if (!targetModel.includes('/')) {
    targetModel = `native-web-agent/${targetModel}`;
  }

  const started = Date.now();
  return await new Promise((resolve, reject) => {
    const isWin = process.platform === 'win32';
    const safePrompt = String(prompt).replace(/"/g, '\\"');
    const child = isWin
      ? spawn('cmd.exe', ['/c', `opencode run --auto --format json -m ${targetModel} "${safePrompt}" < NUL`], {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        })
      : spawn('opencode', ['run', '--auto', '--format', 'json', '-m', targetModel, String(prompt)], {
          cwd,
          stdio: ['ignore', 'pipe', 'pipe']
        });

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', d => { stdout += d.toString(); });
    child.stderr.on('data', d => { stderr += d.toString(); });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (isWin) spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
        else child.kill('SIGKILL');
      } catch {}
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      const texts = [];
      const toolCalls = [];
      for (const line of stdout.split(/\r?\n/)) {
        try {
          const ev = JSON.parse(line);
          if (ev.type === 'text' && ev.part?.text) texts.push(ev.part.text);
          if (ev.type === 'tool_use' || ev.part?.type === 'tool') toolCalls.push(ev.part?.tool || ev.part?.name || 'tool');
        } catch {}
      }
      const reply = texts.join('\n').trim();
      if (timedOut) {
        return reject(new Error(`OpenCode web subagent (${targetModel}) timed out after ${Math.round(timeoutMs / 1000)}s`));
      }
      if (code !== 0 && !reply) {
        return reject(new Error(`OpenCode web subagent (${targetModel}) exited ${code}: ${stderr.trim().slice(0, 300)}`));
      }
      resolve({
        ok: true,
        mode: 'opencode',
        model: targetModel,
        durMs: Date.now() - started,
        reply,
        toolCalls
      });
    });
  });
}

function parseCliArgs(argv) {
  const out = { model: 'auto', mode: 'direct', prompt: '', promptFile: '', system: '', cwd: process.cwd(), newChat: false, json: false, session: '', timeoutMs: 75000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--model' || a === '-m') out.model = argv[++i] || 'auto';
    else if (a === '--mode') out.mode = argv[++i] || 'direct';
    else if (a === '--prompt' || a === '-p') out.prompt = argv[++i] || '';
    else if (a === '--prompt-file') out.promptFile = argv[++i] || '';
    else if (a === '--system') out.system = argv[++i] || '';
    else if (a === '--cwd') out.cwd = argv[++i] || process.cwd();
    else if (a === '--session') out.session = argv[++i] || '';
    else if (a === '--timeout-ms') out.timeoutMs = Number(argv[++i]) || 75000;
    else if (a === '--new-chat') out.newChat = true;
    else if (a === '--json') out.json = true;
    else if (a === '--list-models') out.listModels = true;
    else if (!a.startsWith('-') && !out.prompt) out.prompt = a;
  }
  if (!out.prompt && out.promptFile) {
    out.prompt = fs.readFileSync(path.resolve(out.promptFile), 'utf8');
  }
  return out;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const args = parseCliArgs(process.argv.slice(2));
  try {
    if (args.listModels) {
      const models = await listOnlineWebModels();
      console.log(JSON.stringify({ ok: true, online: models }, null, 2));
      process.exitCode = 0;
    } else {
      const res = args.mode === 'opencode'
        ? await runOpenCodeWebSubagent({ prompt: args.prompt, model: args.model, cwd: args.cwd, timeoutMs: Math.max(args.timeoutMs, 90000) })
        : await runDirectWebSubagent({ prompt: args.prompt, system: args.system, model: args.model, sessionKey: args.session, newChat: args.newChat, timeoutMs: args.timeoutMs });
      if (args.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(res.reply);
      }
      process.exitCode = 0;
    }
  } catch (err) {
    if (args.json) {
      console.log(JSON.stringify({ ok: false, error: String(err?.message || err) }, null, 2));
    } else {
      console.error(`[nwa-subagent] ${err?.message || err}`);
    }
    process.exitCode = 1;
  }
}
