#!/usr/bin/env node
/**
 * setup-opencode.mjs — Non-destructive OpenCode provider & MCP setup helper for Native Web Agent
 * Merges `native-web-agent` OpenAI-compatible provider (http://127.0.0.1:8788/v1) and MCP server
 * into ~/.config/opencode/opencode.json (preserving existing user providers/keys untouched).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripJsonComments } from '../src/ide/ide-mcp-setup.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function buildNativeWebAgentOpenCodePatch({
  guiPort = Number(process.env.GUI_PORT || 8788),
  entryPath = path.join(REPO_ROOT, 'acp-entry.mjs')
} = {}) {
  return {
    providerKey: 'native-web-agent',
    providerConfig: {
      package: '@opencode/ai/providers/openai-compatible',
      settings: {
        baseURL: `http://127.0.0.1:${guiPort}/v1`,
        apiKey: 'nwa-local-loopback'
      },
      models: {
        'web-auto': { name: 'Auto Online Web Tab (Gemini -> ChatGPT -> DeepSeek)' },
        'gemini-web': { name: 'Gemini Web (Current Tab Model)' },
        'gemini-web-heli-low': { name: 'Gemini Web — Heli (Thinking Low)' },
        'gemini-web-heli-medium': { name: 'Gemini Web — Heli (Thinking Medium)' },
        'gemini-web-heli-high': { name: 'Gemini Web — Heli (Thinking High)' },
        'gemini-web-neon-low': { name: 'Gemini Web — Neon (Thinking Low)' },
        'gemini-web-neon-medium': { name: 'Gemini Web — Neon (Thinking Medium)' },
        'gemini-web-neon-high': { name: 'Gemini Web — Neon (Thinking High)' },
        'gemini-web-task': { name: 'Gemini Web (Task Mode / Nhiệm vụ)' },
        'chatgpt-web': { name: 'ChatGPT Web (Logged-In Tab)' },
        'deepseek-web': { name: 'DeepSeek Web (Standard Tab)' },
        'deepseek-web-think': { name: 'DeepSeek Web (DeepThink Tab)' }
      }
    },
    mcpKey: 'native-web-agent',
    mcpConfig: {
      type: 'local',
      command: ['node', entryPath]
    }
  };
}

export function configureOpenCode({
  homeDir = os.homedir(),
  guiPort = Number(process.env.GUI_PORT || 8788),
  entryPath = path.join(REPO_ROOT, 'acp-entry.mjs'),
  dryRun = false,
  setDefaultModel = false
} = {}) {
  const cfgDir = path.join(homeDir, '.config', 'opencode');
  const jsoncPath = path.join(cfgDir, 'opencode.jsonc');
  const jsonPath = path.join(cfgDir, 'opencode.json');
  const targetPath = fs.existsSync(jsoncPath) ? jsoncPath : jsonPath;

  let doc = { $schema: 'https://opencode.ai/config.json' };
  const existed = fs.existsSync(targetPath);
  if (existed) {
    const raw = fs.readFileSync(targetPath, 'utf8');
    if (raw.trim()) {
      doc = JSON.parse(stripJsonComments(raw));
    }
  }

  const patch = buildNativeWebAgentOpenCodePatch({ guiPort, entryPath });
  if (!doc.providers || typeof doc.providers !== 'object') doc.providers = {};
  doc.providers[patch.providerKey] = patch.providerConfig;

  if (!doc.mcp || typeof doc.mcp !== 'object') doc.mcp = {};
  doc.mcp[patch.mcpKey] = patch.mcpConfig;

  if (setDefaultModel && !doc.model) {
    doc.model = 'native-web-agent/gemini-web';
  }

  let backupPath = null;
  if (!dryRun) {
    fs.mkdirSync(cfgDir, { recursive: true });
    if (existed) {
      backupPath = `${targetPath}.bak`;
      fs.copyFileSync(targetPath, backupPath);
    }
    fs.writeFileSync(targetPath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  }

  return {
    ok: true,
    targetPath,
    backupPath,
    dryRun,
    baseURL: patch.providerConfig.settings.baseURL,
    models: Object.keys(patch.providerConfig.models)
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  const dryRun = process.argv.includes('--dry-run');
  const setDefaultModel = process.argv.includes('--set-default');
  const result = configureOpenCode({ dryRun, setDefaultModel });
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
}
