/**
 * CLI Bot 适配器注册表、本机有界历史会话扫描器、安全参数构建器与输出解析器。
 * 覆盖 22 款主流热门与小众开源 Coding/Agent CLI（不含本地 API 密钥持久化）。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { readDshLocalModels } from './dsh-config.js';

const execFileAsync = promisify(execFile);

const MAX_HEAD_BYTES = 24 * 1024;
const MAX_ZSTD_FILE_BYTES = 8 * 1024 * 1024;
const MAX_JSON_FILE_BYTES = 2 * 1024 * 1024;

export const CLI_BOT_ADAPTERS = [
  // ── mainstream（主流热门 6 款）────────────────────────────────────────
  {
    id: 'agy',
    name: 'Antigravity (AGY)',
    category: 'mainstream',
    harnessId: 'agy-cli',
    binNames: ['agy'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'stream-json',
    description: 'Google Antigravity CLI，支持 `agy conversations list` 读取全部历史对话与 `--resume` 无缝续聊。',
  },
  {
    id: 'claude',
    name: 'Claude Code',
    category: 'mainstream',
    harnessId: 'claude-cli',
    binNames: ['claude'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: true,
    promptVia: 'stdin',
    outputMode: 'stream-json',
    description: 'Anthropic 官方 Claude Code CLI，自动扫描 `~/.claude/projects/*.jsonl`，支持 `--resume` 与 `--fork-session`。',
  },
  {
    id: 'codex',
    name: 'Codex CLI',
    category: 'mainstream',
    harnessId: 'codex-cli',
    binNames: ['codex'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'jsonl',
    description: 'OpenAI Codex CLI，扫描 `~/.codex/sessions/**/*.jsonl`，通过 `codex exec resume <id>` 接管原会话。',
  },
  {
    id: 'deepseek',
    name: 'DeepSeek Harness (DSH)',
    category: 'mainstream',
    harnessId: 'deepseek-cli',
    binNames: ['dsh', 'dsh.cmd'],
    supportsResume: true,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'jsonl',
    description: 'DeepSeek Harness 桌面/CLI，支持直接解压读取 `~/.dsh/sessions` 的 zstd 历史会话并用 `--session-id` 续跑。',
  },
  {
    id: 'gemini',
    name: 'Gemini CLI',
    category: 'mainstream',
    harnessId: 'gemini-cli',
    binNames: ['gemini'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'stream-json',
    description: 'Google 官方 Gemini CLI，扫描 `~/.gemini/tmp/*/chats/session-*.json` 并支持 `--resume`。',
  },
  {
    id: 'cursor-agent',
    name: 'Cursor Agent CLI',
    category: 'mainstream',
    harnessId: 'cursor-agent-cli',
    binNames: ['cursor-agent', 'agent'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'stream-json',
    description: 'Cursor 官方终端 Agent (`cursor-agent` / `agent`)，扫描 `~/.cursor/chats` 与 `cursor-agent ls`。',
  },

  // ── popular（热门新兴 7 款）──────────────────────────────────────────
  {
    id: 'opencode',
    name: 'OpenCode',
    category: 'popular',
    harnessId: 'opencode-cli',
    binNames: ['opencode'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'jsonl',
    description: '热门开源终端 Agent OpenCode，扫描 `opencode/storage/session/` 并使用 `run --format json --session`。',
  },
  {
    id: 'qwen',
    name: 'Qwen Code',
    category: 'popular',
    harnessId: 'qwen-cli',
    binNames: ['qwen'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'stream-json',
    description: '阿里通义千问开源 Qwen Code CLI，扫描 `~/.qwen/tmp/*/chats/session-*.json`。',
  },
  {
    id: 'kimi',
    name: 'Kimi CLI',
    category: 'popular',
    harnessId: 'kimi-cli',
    binNames: ['kimi'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'text',
    description: 'Moonshot AI 官方 Kimi CLI，扫描 `~/.kimi/sessions/` 并支持 `--print --session`。',
  },
  {
    id: 'workbuddy',
    name: 'WorkBuddy / CodeBuddy',
    category: 'popular',
    harnessId: 'workbuddy-cli',
    binNames: ['codebuddy', 'workbuddy', 'cbc'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: true,
    promptVia: 'stdin',
    outputMode: 'stream-json',
    description: '腾讯 WorkBuddy / CodeBuddy CLI，扫描 `~/.codebuddy/projects/*/*.jsonl`，原生支持 `--resume` 与 `--fork-session`。',
  },
  {
    id: 'qoder',
    name: 'Qoder CLI',
    category: 'popular',
    harnessId: 'qoder-cli',
    binNames: ['qodercli', 'qoder'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'stream-json',
    description: 'Qoder 命令行 Agent，扫描 `~/.qoder/projects/*/*.jsonl`，支持 `--resume` 与 `-c` 续聊。',
  },
  {
    id: 'zcode',
    name: 'ZCode CLI',
    category: 'popular',
    harnessId: 'zcode-cli',
    binNames: ['zcode'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'json',
    description: '智谱 ZCode CLI，扫描 `~/.zcode/cli/agents/sess_*`，支持 `--resume` 与 `-c`。',
  },
  {
    id: 'openclaw',
    name: 'OpenClaw',
    category: 'popular',
    harnessId: 'openclaw-cli',
    binNames: ['openclaw'],
    supportsResume: true,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'json',
    description: '热门自托管 Agent Gateway OpenClaw，扫描 `~/.openclaw/agents/*/sessions/*.jsonl`。',
  },
  {
    id: 'doubao',
    name: '豆包 CLI (Doubao)',
    category: 'popular',
    harnessId: 'doubao-cli',
    binNames: ['doubao'],
    supportsResume: false,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'text',
    description: '字节跳动豆包官方命令行助手（`@bytedance/doubao-cli`），运行 `doubao login` 登录后即可在协作室、角色卡和终端一键调用。',
  },
  {
    id: 'trae',
    name: 'Trae CLI',
    category: 'popular',
    harnessId: 'trae-cli',
    binNames: ['trae-cli', 'trae'],
    supportsResume: false,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'text',
    description: '字节跳动 Trae 命令行 Code Agent，支持自然语言指令、代码编写、构建测试与协作室编排。',
  },
  {
    id: 'ark',
    name: '火山方舟 Ark CLI',
    category: 'popular',
    harnessId: 'ark-cli',
    binNames: ['arkcli', 'ark'],
    supportsResume: false,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'text',
    description: '字节火山方舟官方 CLI（`arkcli`），支持豆包/Seed 大模型对话、多模态与 Coding Plan 调度。',
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot CLI',
    category: 'popular',
    harnessId: 'copilot-cli',
    binNames: ['copilot'],
    supportsResume: false,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'text',
    description: 'GitHub 官方 Copilot CLI 终端编程助手。',
  },
  {
    id: 'iflow',
    name: '心流 iFlow CLI',
    category: 'popular',
    harnessId: 'iflow-cli',
    binNames: ['iflow'],
    supportsResume: false,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'text',
    description: '心流 iFlow 终端 AI 编程与对话 CLI。',
  },
  {
    id: 'comate',
    name: '文心快码 Comate CLI',
    category: 'popular',
    harnessId: 'comate-cli',
    binNames: ['comate'],
    supportsResume: false,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'text',
    description: '百度文心快码 Comate 命令行智能编程助手。',
  },
  {
    id: 'minimax',
    name: 'MiniMax CLI',
    category: 'popular',
    harnessId: 'minimax-cli',
    binNames: ['minimax'],
    supportsResume: false,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'text',
    description: 'MiniMax 官方/社区命令行助手，支持长上下文编程与角色对话。',
  },

  // ── niche（小众实力开源 8 款）────────────────────────────────────────
  {
    id: 'cline',
    name: 'Cline CLI',
    category: 'niche',
    harnessId: 'cline-cli',
    binNames: ['cline'],
    supportsResume: true,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'text',
    description: 'Cline 官方 CLI，读取 `~/.cline/data/tasks/` 并通过 `cline task -t <id>` 接管任务。',
  },
  {
    id: 'aider',
    name: 'Aider',
    category: 'niche',
    harnessId: 'aider-cli',
    binNames: ['aider'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'text',
    description: '老牌极客结对编程 CLI，扫描 `.aider.chat.history.md` 并带历史恢复对话。',
  },
  {
    id: 'goose',
    name: 'Goose (Block)',
    category: 'niche',
    harnessId: 'goose-cli',
    binNames: ['goose'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'arg',
    outputMode: 'text',
    description: 'Block 开源自主 Agent Goose，扫描本地 `goose/sessions/*.jsonl` 并用 `goose run --resume` 续跑。',
  },
  {
    id: 'amp',
    name: 'Sourcegraph Amp',
    category: 'niche',
    harnessId: 'amp-cli',
    binNames: ['amp'],
    supportsResume: true,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'text',
    description: 'Sourcegraph Amp Coding Agent，读取 `~/.local/share/amp/threads/` 并支持 `threads continue`。',
  },
  {
    id: 'droid',
    name: 'Factory Droid',
    category: 'niche',
    harnessId: 'droid-cli',
    binNames: ['droid'],
    supportsResume: true,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'stream-json',
    description: 'Factory Droid CLI，扫描 `~/.factory/sessions/*.jsonl`，支持 `droid exec -s <id>` 续跑。',
  },
  {
    id: 'pi',
    name: 'Pi / Oh-My-Pi',
    category: 'niche',
    harnessId: 'pi-cli',
    binNames: ['pi'],
    supportsResume: true,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'text',
    description: '极简可扩展终端 Agent Pi，扫描 `~/.pi/agent/sessions/*/*.jsonl`，支持 `--session` 与 `-c`。',
  },
  {
    id: 'kiro',
    name: 'Kiro CLI / Amazon Q',
    category: 'niche',
    harnessId: 'kiro-cli',
    binNames: ['kiro-cli', 'kiro', 'q'],
    supportsResume: false,
    supportsLatest: true,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'text',
    description: 'AWS Kiro CLI / Amazon Q Developer，支持 `chat --no-interactive --resume` 续聊最近会话。',
  },
  {
    id: 'grok',
    name: 'Grok CLI',
    category: 'niche',
    harnessId: 'grok-cli',
    binNames: ['grok'],
    supportsResume: false,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'text',
    description: 'xAI Grok CLI 命令行助手。',
  },

  // ── custom（自定义模板 1 款）──────────────────────────────────────────
  {
    id: 'custom',
    name: '自定义 CLI 模板',
    category: 'custom',
    harnessId: 'custom-cli',
    binNames: [],
    supportsResume: true,
    supportsLatest: false,
    supportsFork: false,
    promptVia: 'stdin',
    outputMode: 'text',
    description: '接入任意第三方或自研 CLI：自定义可执行文件与参数模板，支持 `{prompt}` / `{session}` / `{cwd}`。',
  },
];

const ADAPTER_MAP = new Map(CLI_BOT_ADAPTERS.map((a) => [a.id, a]));

export function getCliBotAdapter(id) {
  return ADAPTER_MAP.get(String(id || '').trim().toLowerCase()) || null;
}

export function stripAnsi(text) {
  return String(text || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '');
}

export function cleanSessionTitle(raw, maxLen = 110) {
  let s = stripAnsi(String(raw || ''))
    .replace(/<\/?(?:USER_REQUEST|CONTEXT_SUMMARY|SYSTEM_MESSAGE|ADDITIONAL_METADATA)>/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '';
  if (s.length > maxLen) s = `${s.slice(0, maxLen - 1)}…`;
  return s;
}

export function validateSessionId(id, { allowPath = false } = {}) {
  const val = String(id || '').trim();
  if (!val || val.length > 260) return '';
  if (/[\x00-\x1f\x7f&|;`$<>!*\r\n]/.test(val)) return '';
  if (val.includes('..')) return '';
  if (!allowPath) {
    if (!/^[A-Za-z0-9._:@/-]{1,200}$/.test(val)) return '';
    if (val.startsWith('-')) return '';
  }
  return val;
}

export function splitShellArgs(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const out = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < s.length && (s[i + 1] === '"' || s[i + 1] === '\\')) {
        cur += s[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = '';
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) out.push(cur);
  return out;
}

function readHeadText(filePath, maxBytes = MAX_HEAD_BYTES) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function readJsonBounded(filePath, maxBytes = MAX_JSON_FILE_BYTES) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > maxBytes) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function parseHumanSizeToBytes(raw) {
  const m = /^\s*([\d.]+)\s*([KMGT]?B)\s*$/i.exec(String(raw || ''));
  if (!m) return 0;
  const num = Number(m[1]);
  if (!Number.isFinite(num)) return 0;
  const unit = m[2].toUpperCase();
  const mult = unit === 'TB' ? 1024 ** 4 : unit === 'GB' ? 1024 ** 3 : unit === 'MB' ? 1024 ** 2 : unit === 'KB' ? 1024 : 1;
  return Math.round(num * mult);
}

/**
 * 解析 `agy conversations list` 输出表格。
 */
export function parseAgyConversationsList(stdout) {
  const lines = stripAnsi(stdout).split(/\r?\n/);
  const items = [];
  const rowRe = /^([a-f0-9-]{8,64})\s+([\d.]+\s*[KMGT]?B)\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$/i;
  for (const line of lines) {
    const m = rowRe.exec(line.trim());
    if (!m) continue;
    const [, id, sizeStr, modifiedStr, status, titleRaw] = m;
    const parsedTs = Date.parse(modifiedStr.replace(' ', 'T'));
    items.push({
      id: id.trim(),
      title: cleanSessionTitle(titleRaw) || `会话 ${id.slice(0, 8)}`,
      cwd: '',
      updatedAt: Number.isFinite(parsedTs) ? parsedTs : 0,
      sizeBytes: parseHumanSizeToBytes(sizeStr),
      status: status.trim(),
      source: 'agy-cli',
      resumable: true,
    });
  }
  items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return items;
}

function extractTextFromMsgContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const c of content) {
      if (typeof c === 'string') parts.push(c);
      else if (c && typeof c.text === 'string') parts.push(c.text);
      else if (c && typeof c.input_text === 'string') parts.push(c.input_text);
      else if (c && typeof c.content === 'string') parts.push(c.content);
    }
    return parts.join(' ');
  }
  if (content && typeof content === 'object') {
    return String(content.text || content.content || '');
  }
  return '';
}

function pickUserPromptSnippet(text) {
  const raw = String(text || '');
  const reqMatch = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i.exec(raw);
  if (reqMatch?.[1]) return cleanSessionTitle(reqMatch[1]);
  // 跳过 AGENTS.md / environment_context 等系统前置注入块
  const trimmed = raw.trim();
  if (/^(?:# AGENTS\.md|<environment_context>|<permissions instructions>|<app-context>)/i.test(trimmed)) {
    return '';
  }
  return cleanSessionTitle(trimmed);
}

function parseJsonlHeadMetadata(headText) {
  let id = '';
  let cwd = '';
  let title = '';
  let updatedAt = 0;
  for (const line of String(headText || '').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || !t.startsWith('{')) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    const p = obj.payload && typeof obj.payload === 'object' ? obj.payload : obj;
    if (!id) {
      id = String(p.session_id || obj.sessionId || p.sessionId || (obj.type === 'session' ? obj.id : '') || '').trim();
    }
    if (!cwd && typeof (p.cwd || obj.cwd || p.working_dir || obj.projectPath) === 'string') {
      cwd = String(p.cwd || obj.cwd || p.working_dir || obj.projectPath).trim();
    }
    const ts = Number(obj.timestamp || obj.time || p.timestamp) || Date.parse(obj.timestamp || obj.time || p.timestamp || '');
    if (Number.isFinite(ts) && ts > updatedAt) updatedAt = ts;

    if (!title) {
      const role = String(obj.role || p.role || obj.message?.role || '').toLowerCase();
      const evType = String(obj.type || p.type || '').toLowerCase();
      if (role === 'user' || evType === 'user_message' || (evType === 'message' && role === 'user')) {
        const candidate = pickUserPromptSnippet(
          extractTextFromMsgContent(obj.message?.content ?? p.content ?? obj.content ?? p.message ?? obj.text),
        );
        if (candidate) title = candidate;
      } else if (typeof obj.prompt === 'string' || typeof p.prompt === 'string') {
        const candidate = pickUserPromptSnippet(obj.prompt || p.prompt);
        if (candidate) title = candidate;
      }
    }
    if (id && cwd && title) break;
  }
  return { id, cwd, title, updatedAt };
}

function decodeEncodedProjectDir(folderName) {
  const name = String(folderName || '').trim();
  if (!name) return '';
  if (name.startsWith('--') && name.endsWith('--')) {
    const inner = name.slice(2, -2);
    const winMatch = /^([A-Za-z])-(.+)$/.exec(inner);
    if (winMatch) {
      const guess = `${winMatch[1]}:\\${winMatch[2].replace(/-/g, '\\')}`;
      if (fs.existsSync(guess)) return guess;
      return `${winMatch[1]}:/${winMatch[2]}`;
    }
  }
  return '';
}

function collectFilesLimited(rootDir, { ext = '', maxDepth = 4, maxFiles = 120 } = {}) {
  const out = [];
  if (!rootDir || !fs.existsSync(rootDir)) return out;
  const walk = (dir, depth) => {
    if (depth > maxDepth || out.length >= maxFiles) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => b.name.localeCompare(a.name));
    for (const e of entries) {
      if (out.length >= maxFiles) break;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        walk(full, depth + 1);
      } else if (e.isFile() && (!ext || e.name.toLowerCase().endsWith(ext))) {
        try {
          const st = fs.statSync(full);
          out.push({ path: full, name: e.name, sizeBytes: st.size, mtimeMs: st.mtimeMs });
        } catch {}
      }
    }
  };
  walk(rootDir, 0);
  out.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return out.slice(0, maxFiles);
}

function parseDshSessions(home, limit) {
  const root = path.join(home, '.dsh', 'sessions');
  if (!fs.existsSync(root)) return [];
  const items = [];
  let projDirs = [];
  try {
    projDirs = fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory());
  } catch {
    return [];
  }
  const candDirs = [];
  for (const proj of projDirs) {
    const projPath = path.join(root, proj.name);
    let sessDirs = [];
    try {
      sessDirs = fs.readdirSync(projPath, { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith('session-'));
    } catch {
      continue;
    }
    for (const sDir of sessDirs) {
      const full = path.join(projPath, sDir.name);
      try {
        const st = fs.statSync(full);
        candDirs.push({ path: full, dirName: sDir.name, projFolder: proj.name, mtimeMs: st.mtimeMs });
      } catch {}
    }
  }
  candDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);

  for (const cand of candDirs.slice(0, limit * 2)) {
    const zstdFile = path.join(cand.path, 'session.v4.jsonl.zstd');
    const jsonlFile = path.join(cand.path, 'session.jsonl');
    let text = '';
    let sizeBytes = 0;
    let mtimeMs = cand.mtimeMs;
    if (fs.existsSync(zstdFile)) {
      try {
        const st = fs.statSync(zstdFile);
        sizeBytes = st.size;
        mtimeMs = st.mtimeMs;
        if (st.size <= MAX_ZSTD_FILE_BYTES && typeof zlib.zstdDecompressSync === 'function') {
          text = zlib.zstdDecompressSync(fs.readFileSync(zstdFile)).subarray(0, 65536).toString('utf8');
        }
      } catch {}
    } else if (fs.existsSync(jsonlFile)) {
      try {
        const st = fs.statSync(jsonlFile);
        sizeBytes = st.size;
        mtimeMs = st.mtimeMs;
        text = readHeadText(jsonlFile, 32768);
      } catch {}
    }
    const meta = parseJsonlHeadMetadata(text);
    const id = meta.id || cand.dirName;
    const cwd = meta.cwd || decodeEncodedProjectDir(cand.projFolder);
    const title = meta.title || (cwd ? `${path.basename(cwd)} · ${id.slice(0, 14)}` : id);
    items.push({
      id,
      title,
      cwd,
      updatedAt: meta.updatedAt || Math.round(mtimeMs),
      sizeBytes,
      source: 'dsh-sessions',
      resumable: true,
    });
  }
  return items;
}

function parseCodexSessions(home, limit) {
  const root = path.join(home, '.codex', 'sessions');
  const files = collectFilesLimited(root, { ext: '.jsonl', maxDepth: 4, maxFiles: limit * 2 });
  return files.map((f) => {
    const head = readHeadText(f.path, MAX_HEAD_BYTES);
    const meta = parseJsonlHeadMetadata(head);
    const nameMatch = /([a-f0-9-]{36})\.jsonl$/i.exec(f.name);
    const id = meta.id || nameMatch?.[1] || path.basename(f.name, '.jsonl');
    return {
      id,
      title: meta.title || (meta.cwd ? `${path.basename(meta.cwd)} · ${id.slice(0, 8)}` : f.name),
      cwd: meta.cwd,
      updatedAt: meta.updatedAt || Math.round(f.mtimeMs),
      sizeBytes: f.sizeBytes,
      source: 'codex-sessions',
      resumable: true,
    };
  });
}

function parseProjectJsonlSessions(rootDir, source, limit) {
  const files = collectFilesLimited(rootDir, { ext: '.jsonl', maxDepth: 2, maxFiles: limit * 2 });
  return files.map((f) => {
    const head = readHeadText(f.path, MAX_HEAD_BYTES);
    const meta = parseJsonlHeadMetadata(head);
    const stem = path.basename(f.name, '.jsonl');
    const id = meta.id || stem;
    return {
      id,
      title: meta.title || stem,
      cwd: meta.cwd,
      updatedAt: meta.updatedAt || Math.round(f.mtimeMs),
      sizeBytes: f.sizeBytes,
      source,
      resumable: true,
    };
  });
}

function parseGeminiLikeChats(rootDir, source, limit) {
  const files = collectFilesLimited(rootDir, { ext: '.json', maxDepth: 4, maxFiles: limit * 2 })
    .filter((f) => path.basename(f.path).startsWith('session-'));
  const items = [];
  for (const f of files) {
    const data = readJsonBounded(f.path);
    const msgs = Array.isArray(data?.messages) ? data.messages : [];
    const firstUser = msgs.find((m) => String(m?.type || m?.role || '').toLowerCase() === 'user');
    const title = cleanSessionTitle(extractTextFromMsgContent(firstUser?.content ?? firstUser?.text ?? ''))
      || path.basename(f.name, '.json');
    const id = String(data?.sessionId || path.basename(f.name, '.json')).trim();
    const updatedAt = Date.parse(data?.lastUpdated || data?.startTime || '') || Math.round(f.mtimeMs);
    items.push({
      id,
      title,
      cwd: String(data?.cwd || data?.projectPath || '').trim(),
      updatedAt,
      sizeBytes: f.sizeBytes,
      source,
      resumable: true,
    });
  }
  return items;
}

function parseZcodeSessions(home, limit) {
  const root = path.join(home, '.zcode', 'cli', 'agents');
  if (!fs.existsSync(root)) return [];
  let entries = [];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^(?:sess|session)_/i.test(e.name))
      .map((e) => {
        const full = path.join(root, e.name);
        const st = fs.statSync(full);
        return { name: e.name, path: full, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
  return entries.slice(0, limit * 2).map((e) => {
    let title = '';
    let cwd = '';
    for (const sub of collectFilesLimited(e.path, { ext: '', maxDepth: 2, maxFiles: 6 })) {
      const head = readHeadText(sub.path, 8192);
      const meta = parseJsonlHeadMetadata(head);
      if (meta.title && !title) title = meta.title;
      if (meta.cwd && !cwd) cwd = meta.cwd;
      if (title) break;
    }
    return {
      id: e.name,
      title: title || `ZCode 会话 ${e.name.slice(0, 14)}`,
      cwd,
      updatedAt: Math.round(e.mtimeMs),
      sizeBytes: 0,
      source: 'zcode-cli',
      resumable: true,
    };
  });
}

function parseAgyBrainFallback(home, limit) {
  const brainDir = path.join(home, '.gemini', 'antigravity', 'brain');
  if (!fs.existsSync(brainDir)) return [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(brainDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && /^[a-f0-9-]{16,}$/i.test(e.name))
      .map((e) => {
        const full = path.join(brainDir, e.name);
        const st = fs.statSync(full);
        return { id: e.name, path: full, mtimeMs: st.mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    return [];
  }
  return dirs.slice(0, limit).map((d) => ({
    id: d.id,
    title: `Antigravity 对话 ${d.id.slice(0, 8)}`,
    cwd: '',
    updatedAt: Math.round(d.mtimeMs),
    sizeBytes: 0,
    source: 'agy-brain',
    resumable: true,
  }));
}

function parseGenericDirOrJsonlSessions(rootDir, source, limit) {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  const files = collectFilesLimited(rootDir, { ext: '', maxDepth: 3, maxFiles: limit * 2 });
  const items = [];
  for (const f of files) {
    if (f.name.endsWith('.jsonl') || f.name.endsWith('.json')) {
      const head = readHeadText(f.path, MAX_HEAD_BYTES);
      const meta = parseJsonlHeadMetadata(head);
      const stem = f.name.replace(/\.(?:jsonl|json)$/i, '');
      items.push({
        id: meta.id || stem,
        title: meta.title || stem,
        cwd: meta.cwd,
        updatedAt: meta.updatedAt || Math.round(f.mtimeMs),
        sizeBytes: f.sizeBytes,
        source,
        resumable: true,
      });
    }
  }
  return items;
}

function parseAiderHistories(cwd, home) {
  const dirs = [...new Set([cwd, home].filter(Boolean))];
  const items = [];
  for (const d of dirs) {
    const hist = path.join(d, '.aider.chat.history.md');
    if (!fs.existsSync(hist)) continue;
    try {
      const st = fs.statSync(hist);
      const head = readHeadText(hist, 8192);
      const firstLine = head.split(/\r?\n/).find((l) => l.trim() && !l.startsWith('# aider chat')) || 'Aider 对话历史';
      items.push({
        id: hist,
        title: cleanSessionTitle(firstLine),
        cwd: d,
        updatedAt: Math.round(st.mtimeMs),
        sizeBytes: st.size,
        source: 'aider-history',
        resumable: true,
      });
    } catch {}
  }
  return items;
}

/**
 * 扫描并列出指定适配器在本机的历史会话（全部使用有界安全读取）。
 */
export async function listAdapterSessions(
  adapterId,
  { command = '', cwd = '', limit = 30, query = '', home = os.homedir(), env = process.env } = {},
) {
  const adapter = getCliBotAdapter(adapterId);
  if (!adapter) return [];
  const maxItems = Math.max(1, Math.min(100, Number(limit) || 30));
  let items = [];

  if (adapter.id === 'agy') {
    const agyBin = String(command || '').trim();
    if (agyBin) {
      try {
        const useShell = /\.cmd$|\.bat$/i.test(agyBin);
        const { stdout } = await execFileAsync(agyBin, ['conversations', 'list', '--limit', String(Math.max(maxItems, 50)), '--sort', 'age'], {
          encoding: 'utf8',
          timeout: 8000,
          windowsHide: true,
          shell: useShell,
        });
        items = parseAgyConversationsList(stdout);
      } catch {}
    }
    if (!items.length) {
      items = parseAgyBrainFallback(home, maxItems);
    }
  } else if (adapter.id === 'claude') {
    items = parseProjectJsonlSessions(path.join(home, '.claude', 'projects'), 'claude-projects', maxItems);
  } else if (adapter.id === 'codex') {
    items = parseCodexSessions(home, maxItems);
  } else if (adapter.id === 'deepseek') {
    items = parseDshSessions(home, maxItems);
  } else if (adapter.id === 'gemini') {
    items = parseGeminiLikeChats(path.join(home, '.gemini', 'tmp'), 'gemini-chats', maxItems);
  } else if (adapter.id === 'qwen') {
    items = parseGeminiLikeChats(path.join(home, '.qwen', 'tmp'), 'qwen-chats', maxItems);
  } else if (adapter.id === 'cursor-agent') {
    const curBin = String(command || '').trim();
    if (curBin) {
      try {
        const { stdout } = await execFileAsync(curBin, ['ls'], { encoding: 'utf8', timeout: 6000, windowsHide: true });
        for (const line of stripAnsi(stdout).split(/\r?\n/)) {
          const m = /^([A-Za-z0-9_-]{6,64})\s+(.+)$/.exec(line.trim());
          if (m) {
            items.push({ id: m[1], title: cleanSessionTitle(m[2]), cwd: '', updatedAt: 0, sizeBytes: 0, source: 'cursor-ls', resumable: true });
          }
        }
      } catch {}
    }
    if (!items.length) {
      items = parseGenericDirOrJsonlSessions(path.join(home, '.cursor', 'chats'), 'cursor-chats', maxItems);
    }
  } else if (adapter.id === 'opencode') {
    const base = process.platform === 'win32'
      ? path.join(env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'opencode', 'storage', 'session')
      : path.join(home, '.local', 'share', 'opencode', 'storage', 'session');
    items = parseGenericDirOrJsonlSessions(base, 'opencode', maxItems);
  } else if (adapter.id === 'kimi') {
    items = parseGenericDirOrJsonlSessions(path.join(home, '.kimi', 'sessions'), 'kimi', maxItems);
  } else if (adapter.id === 'workbuddy') {
    const wbMerged = new Map();
    for (const [projDir, srcName] of [
      [path.join(home, '.codebuddy', 'projects'), 'codebuddy-projects'],
      [path.join(home, '.workbuddy', 'projects'), 'workbuddy-projects'],
    ]) {
      for (const s of parseProjectJsonlSessions(projDir, srcName, maxItems)) {
        const prev = wbMerged.get(s.id);
        if (!prev || (s.updatedAt || 0) > (prev.updatedAt || 0)) wbMerged.set(s.id, s);
      }
    }
    items = [...wbMerged.values()];
  } else if (adapter.id === 'qoder') {
    items = parseProjectJsonlSessions(path.join(home, '.qoder', 'projects'), 'qoder-projects', maxItems);
  } else if (adapter.id === 'zcode') {
    items = parseZcodeSessions(home, maxItems);
  } else if (adapter.id === 'openclaw') {
    items = parseGenericDirOrJsonlSessions(path.join(home, '.openclaw', 'agents'), 'openclaw', maxItems);
  } else if (adapter.id === 'cline') {
    items = parseGenericDirOrJsonlSessions(path.join(home, '.cline', 'data', 'tasks'), 'cline-tasks', maxItems);
  } else if (adapter.id === 'aider') {
    items = parseAiderHistories(cwd, home);
  } else if (adapter.id === 'goose') {
    const base = process.platform === 'win32'
      ? path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'Block', 'goose', 'data', 'sessions')
      : path.join(home, '.local', 'share', 'goose', 'sessions');
    items = parseGenericDirOrJsonlSessions(base, 'goose', maxItems);
  } else if (adapter.id === 'amp') {
    const base = path.join(home, '.local', 'share', 'amp', 'threads');
    items = parseGenericDirOrJsonlSessions(base, 'amp', maxItems);
  } else if (adapter.id === 'droid') {
    items = parseGenericDirOrJsonlSessions(path.join(home, '.factory', 'sessions'), 'droid', maxItems);
  } else if (adapter.id === 'pi') {
    items = parseGenericDirOrJsonlSessions(path.join(home, '.pi', 'agent', 'sessions'), 'pi', maxItems);
  }

  const q = String(query || '').trim().toLowerCase();
  const filtered = q
    ? items.filter((it) =>
        it.id.toLowerCase().includes(q)
        || it.title.toLowerCase().includes(q)
        || it.cwd.toLowerCase().includes(q))
    : items;

  filtered.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  return filtered.slice(0, maxItems);
}

function findExecutableInDirs(names, dirs, platform = process.platform) {
  const exts = platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const name of names) {
      const hasExt = /\.[A-Za-z0-9]+$/.test(name);
      for (const ext of (hasExt ? [''] : exts)) {
        const candidate = path.join(dir, `${name}${ext}`);
        try {
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {}
      }
    }
  }
  return '';
}

/**
 * 探测全部 22 款 CLI Bot 适配器（优先复用协作室已发现路径 + PATH 与常见安装目录）。
 */
export function detectCliBotAdapters({
  existingHarnesses = null,
  customPaths = {},
  home = os.homedir(),
  env = process.env,
  platform = process.platform,
} = {}) {
  const existingMap = new Map();
  for (const item of existingHarnesses?.clis || []) {
    if (item && item.id) existingMap.set(item.id, item);
  }

  const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const pathEntries = String(env.PATH || env.Path || '')
    .split(platform === 'win32' ? ';' : ':')
    .map((s) => s.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
  const commonDirs = [
    ...pathEntries,
    path.join(home, '.local', 'bin'),
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    ...(platform === 'win32'
      ? [
          path.join(appData, 'npm'),
          path.join(localAppData, 'agy', 'bin'),
          path.join(localAppData, 'Programs', 'Antigravity', 'bin'),
          path.join(programFiles, 'Antigravity', 'bin'),
          path.join(programFiles, 'agy', 'bin'),
          path.join(home, '.agy', 'bin'),
          path.join(home, '.antigravity', 'bin'),
          path.join(home, '.gemini', 'antigravity', 'bin'),
          path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
          path.join(home, 'scoop', 'shims'),
          path.join(localAppData, 'Programs'),
          path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin'),
          path.join(programFiles, 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin'),
          path.join(env.USERPROFILE || home, '.bun', 'bin'),
        ]
      : [path.join(home, '.agy', 'bin'), path.join(home, '.antigravity', 'bin'), '/usr/local/bin', '/opt/homebrew/bin']),
  ];

  const categoryRank = { mainstream: 1, popular: 2, niche: 3, custom: 4 };

  const list = CLI_BOT_ADAPTERS.map((adapter) => {
    const h = adapter.harnessId ? existingMap.get(adapter.harnessId) : null;
    const customCmd = String(customPaths?.[adapter.id] || customPaths?.[adapter.harnessId] || '').trim();
    const hCmd = String(h?.command || '').trim();
    // agy 适配器不继承 agy-cli 回退出的 gemini.cmd，防止错配命令协议并掩盖未装 agy.exe 的提示
    const usableHarnessCmd = adapter.id === 'agy'
      ? (/(?:^|[\\/])agy(?:\.(?:exe|cmd|bat))?$/i.test(hCmd) ? hCmd : '')
      : hCmd;
    let command = customCmd || usableHarnessCmd;
    if (!command && adapter.binNames.length) {
      command = findExecutableInDirs(adapter.binNames, commonDirs, platform);
    }
    const available = adapter.id === 'custom'
      ? true
      : Boolean(command && (fs.existsSync(command) || Boolean(usableHarnessCmd && command === usableHarnessCmd && h?.available)));
    let guiPath = String(h?.guiPath || '');
    if (!guiPath && adapter.id === 'agy' && platform === 'win32') {
      guiPath = [
        path.join(localAppData, 'Programs', 'Antigravity', 'Antigravity.exe'),
        path.join(localAppData, 'Programs', 'antigravity', 'Antigravity.exe'),
        path.join(programFiles, 'Antigravity', 'Antigravity.exe'),
      ].find((p) => {
        try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; }
      }) || '';
    }
    const hasAgyDataDir = adapter.id === 'agy' && fs.existsSync(path.join(home, '.gemini', 'antigravity'));
    const detectedDesktopOnly = Boolean(!available && (guiPath || hasAgyDataDir));
    const installCmd = adapter.id === 'agy'
      ? (platform === 'win32' ? 'irm https://antigravity.google/cli/install.ps1 | iex' : 'curl -fsSL https://antigravity.google/cli/install.sh | sh')
      : '';
    const hint = adapter.id === 'agy' && !available
      ? (detectedDesktopOnly
        ? '已检测到本机 Antigravity 桌面端，但桌面端不包含独立命令行 agy.exe；请在终端运行下方命令安装官方 AGY CLI 后点击「↻ 重新扫描」即可自动识别。'
        : '未检测到独立 agy 命令行；可在终端运行下方官方命令安装 AGY CLI 后点击「↻ 重新扫描」，或在下方「高级选项」手填 agy.exe 路径。')
      : String(h?.hint || '');
    let models = Array.isArray(h?.models) ? h.models : [];
    let defaultModel = '';
    if (h?.defaultModel && typeof h.defaultModel === 'object') {
      const dp = String(h.defaultModel.provider || '').trim();
      const dm = String(h.defaultModel.model || '').trim();
      defaultModel = dp && dm ? `${dp}/${dm}` : (dm || dp);
    } else {
      defaultModel = String(h?.defaultModel || '');
    }
    if (adapter.id === 'deepseek') {
      const dshLocal = readDshLocalModels(home, env);
      if (!models.length && dshLocal.models.length) {
        models = dshLocal.models;
      } else if (dshLocal.defaultModel?.provider && dshLocal.defaultModel?.model) {
        const defId = `${dshLocal.defaultModel.provider}/${dshLocal.defaultModel.model}`;
        if (!models.some((m) => (typeof m === 'string' ? m : m?.id) === defId)) {
          models = [{
            id: defId,
            label: `${dshLocal.defaultModel.model} · ${dshLocal.defaultModel.provider} (DSH 当前默认)`,
            provider: dshLocal.defaultModel.provider,
            model: dshLocal.defaultModel.model,
          }, ...models];
        }
      }
      if (!defaultModel && dshLocal.defaultModel?.provider && dshLocal.defaultModel?.model) {
        defaultModel = `${dshLocal.defaultModel.provider}/${dshLocal.defaultModel.model}`;
      }
    }
    return {
      ...adapter,
      available,
      command,
      guiPath,
      detectedDesktopOnly,
      installCmd,
      hint,
      models,
      defaultModel,
    };
  });

  list.sort((a, b) => {
    const ca = a.id === 'custom' ? 2 : (a.available ? 0 : 1);
    const cb = b.id === 'custom' ? 2 : (b.available ? 0 : 1);
    if (ca !== cb) return ca - cb;
    return (categoryRank[a.category] || 9) - (categoryRank[b.category] || 9);
  });
  return list;
}

/**
 * 构建单轮调用命令、参数、stdin 与输出解析模式。
 */
export function buildCliInvocation({
  adapterId,
  command = '',
  prompt = '',
  cwd = '',
  sessionMode = 'new',
  sessionId = '',
  forkSession = false,
  permissionMode = 'workspace-write',
  model = '',
  extraArgs = '',
  customTemplate = '',
  dshPatchFile = '',
  nodeExecPath = process.execPath,
} = {}) {
  const adapter = getCliBotAdapter(adapterId);
  if (!adapter) {
    throw new Error(`未知 CLI 适配器: ${adapterId}`);
  }
  const rawCmd = String(command || '').trim();
  if (!rawCmd) {
    throw new Error(`适配器 ${adapter.name} 未配置可执行路径`);
  }

  const mode = ['new', 'latest', 'resume'].includes(sessionMode) ? sessionMode : 'new';
  const perm = ['readonly', 'workspace-write', 'full-auto'].includes(permissionMode) ? permissionMode : 'workspace-write';
  const cleanPrompt = String(prompt || '');
  const cleanModel = String(model || '').trim();
  const sid = mode === 'resume'
    ? validateSessionId(sessionId, { allowPath: adapter.id === 'aider' })
    : '';
  if (mode === 'resume' && !sid) {
    throw new Error('接管指定历史会话需要有效的 sessionId');
  }

  const isJsScript = /\.(?:mjs|cjs|js)$/i.test(rawCmd);
  const bin = isJsScript ? nodeExecPath : rawCmd;
  const args = isJsScript ? [rawCmd] : [];
  const useShell = !isJsScript && /\.(?:cmd|bat)$/i.test(rawCmd);
  let stdinText = '';

  const extraTokens = splitShellArgs(extraArgs);

  switch (adapter.id) {
    case 'agy': {
      // agy.exe 将 -p/--print/--prompt 解析为带值字符串参数，不能紧跟 --output-format，也不从 stdin 读 text prompt；
      // 先放全部选项，最后以 -p=<prompt> 紧贴传参（即使 prompt 以 -- 开头也不会误判为标志）。
      args.push('--output-format', 'stream-json');
      if (mode === 'resume') args.push('--resume', sid);
      else if (mode === 'latest') args.push('--continue');
      args.push('--mode', perm === 'readonly' ? 'plan' : (perm === 'full-auto' ? 'auto' : 'accept-edits'));
      if (cleanModel) args.push('--model', cleanModel);
      args.push(...extraTokens);
      args.push(`-p=${cleanPrompt}`);
      stdinText = '';
      break;
    }
    case 'claude':
    case 'workbuddy': {
      args.push('-p', '--output-format', 'stream-json', '--verbose');
      if (mode === 'resume') args.push('--resume', sid);
      else if (mode === 'latest') args.push('--continue');
      if (forkSession && (mode === 'resume' || mode === 'latest')) args.push('--fork-session');
      if (perm === 'readonly') args.push('--permission-mode', 'plan');
      else if (perm === 'full-auto') {
        args.push('--permission-mode', 'bypassPermissions');
        if (adapter.id === 'workbuddy') args.push('-y');
      } else args.push('--permission-mode', 'acceptEdits');
      if (cleanModel) args.push('--model', cleanModel);
      args.push(...extraTokens);
      stdinText = cleanPrompt;
      break;
    }
    case 'codex': {
      if (mode === 'resume') {
        args.push('exec', 'resume', sid);
      } else if (mode === 'latest') {
        args.push('exec', 'resume', '--last', '--all');
      } else {
        args.push('exec');
      }
      args.push('--skip-git-repo-check', '--json');
      if (perm === 'readonly') args.push('-c', 'sandbox_mode="read-only"');
      else if (perm === 'full-auto') args.push('--dangerously-bypass-approvals-and-sandbox');
      else args.push('-c', 'sandbox_mode="workspace-write"');
      if (cleanModel) args.push('-m', cleanModel);
      args.push(...extraTokens, '-');
      stdinText = cleanPrompt;
      break;
    }
    case 'deepseek': {
      // DSH 启动器使用 passThroughOptions()，--profile/--patch/--from-default-profile 必须放在应用参数之前
      let profileName = 'headless';
      const dshLauncherTokens = [];
      const dshAppExtra = [];
      for (let i = 0; i < extraTokens.length; i += 1) {
        const tok = extraTokens[i];
        if (tok === '--profile') {
          if (i + 1 < extraTokens.length && extraTokens[i + 1] && !extraTokens[i + 1].startsWith('-')) {
            profileName = extraTokens[++i];
          }
          continue;
        }
        if (tok.startsWith('--profile=')) {
          const val = tok.slice('--profile='.length).trim();
          if (val) profileName = val;
          continue;
        }
        if (tok === '--patch' || tok === '--from-default-profile') {
          if (i + 1 < extraTokens.length && extraTokens[i + 1]) {
            dshLauncherTokens.push(tok, extraTokens[++i]);
          }
          continue;
        }
        if (tok.startsWith('--patch=') || tok.startsWith('--from-default-profile=')) {
          dshLauncherTokens.push(tok);
          continue;
        }
        dshAppExtra.push(tok);
      }
      const hasUserPatch = dshLauncherTokens.some((t) => t === '--patch' || t.startsWith('--patch='));
      const cleanPatchFile = String(dshPatchFile || '').trim();
      const effectiveLauncherTokens = [...dshLauncherTokens];
      if (cleanPatchFile && !hasUserPatch) {
        effectiveLauncherTokens.push('--patch', cleanPatchFile);
      }
      const hasPermMode = dshAppExtra.some((t) => t === '--permission-mode' || t.startsWith('--permission-mode='));
      const hasApprovalPolicy = dshAppExtra.some((t) => t === '--approval-policy' || t.startsWith('--approval-policy='));
      args.push('--profile', profileName, ...effectiveLauncherTokens, '--json');
      if (mode === 'resume') args.push('--session-id', sid);
      if (!hasPermMode) {
        args.push('--permission-mode', perm === 'readonly' ? 'read-only' : (perm === 'full-auto' ? 'danger-full-access' : 'workspace-write'));
      }
      if (!hasApprovalPolicy) {
        args.push('--approval-policy', 'never');
      }
      args.push(...dshAppExtra);
      if (args[args.length - 1] !== '-') args.push('-');
      stdinText = cleanPrompt;
      break;
    }
    case 'gemini':
    case 'qwen': {
      args.push('-p', '', '--output-format', 'stream-json');
      if (mode === 'resume') args.push('--resume', sid);
      else if (mode === 'latest') args.push('--resume', 'latest');
      if (perm === 'full-auto') args.push('--yolo');
      if (cleanModel) args.push('--model', cleanModel);
      args.push(...extraTokens);
      stdinText = cleanPrompt;
      break;
    }
    case 'cursor-agent': {
      args.push('-p', '--output-format', 'stream-json');
      if (mode === 'resume') args.push('--resume', sid);
      else if (mode === 'latest') args.push('--continue');
      if (cleanModel) args.push('--model', cleanModel);
      args.push(...extraTokens);
      stdinText = cleanPrompt;
      break;
    }
    case 'opencode': {
      args.push('run', '--format', 'json');
      if (mode === 'resume') args.push('--session', sid);
      else if (mode === 'latest') args.push('--continue');
      if (cleanModel) args.push('--model', cleanModel);
      args.push(...extraTokens);
      stdinText = cleanPrompt;
      break;
    }
    case 'kimi': {
      args.push('--print');
      if (mode === 'resume') args.push('--session', sid);
      else if (mode === 'latest') args.push('--continue');
      if (cleanModel) args.push('--model', cleanModel);
      args.push(...extraTokens);
      stdinText = cleanPrompt;
      break;
    }
    case 'qoder': {
      args.push('-p', '--output-format', 'stream-json');
      if (mode === 'resume') args.push('--resume', sid);
      else if (mode === 'latest') args.push('-c');
      if (cleanModel) args.push('--model', cleanModel);
      args.push(...extraTokens);
      stdinText = cleanPrompt;
      break;
    }
    case 'zcode': {
      args.push('--no-color', '--json');
      args.push('--mode', perm === 'readonly' ? 'plan' : (perm === 'full-auto' ? 'yolo' : 'edit'));
      if (cwd) args.push('--cwd', cwd);
      if (mode === 'resume') args.push('--resume', sid);
      else if (mode === 'latest') args.push('-c');
      args.push(...extraTokens, '-p', cleanPrompt);
      break;
    }
    case 'openclaw': {
      args.push('agent', '--json');
      if (mode === 'resume') args.push('--session-id', sid);
      args.push(...extraTokens, '--message', cleanPrompt);
      break;
    }
    case 'cline': {
      args.push('task');
      if (mode === 'resume') args.push('-t', sid);
      if (perm === 'full-auto') args.push('-y');
      args.push(...extraTokens, cleanPrompt);
      break;
    }
    case 'aider': {
      args.push('--yes-always', '--no-auto-commits');
      if (mode === 'resume') args.push('--restore-chat-history', '--chat-history-file', sid);
      else if (mode === 'latest') args.push('--restore-chat-history');
      if (cleanModel) args.push('--model', cleanModel);
      args.push(...extraTokens, '--message', cleanPrompt);
      break;
    }
    case 'goose': {
      args.push('run');
      if (mode === 'resume') args.push('--resume', '--name', sid);
      else if (mode === 'latest') args.push('--resume');
      args.push(...extraTokens, '-t', cleanPrompt);
      break;
    }
    case 'amp': {
      if (mode === 'resume') args.push('threads', 'continue', sid, '-x');
      else args.push('-x');
      args.push(...extraTokens);
      stdinText = cleanPrompt;
      break;
    }
    case 'droid': {
      args.push('exec', '--output-format', 'stream-json');
      if (mode === 'resume') args.push('-s', sid);
      if (perm === 'full-auto') args.push('--auto', 'high');
      else if (perm === 'workspace-write') args.push('--auto', 'medium');
      if (cleanModel) args.push('-m', cleanModel);
      args.push(...extraTokens);
      stdinText = cleanPrompt;
      break;
    }
    case 'pi': {
      args.push('-p');
      if (mode === 'resume') args.push('--session', sid);
      else if (mode === 'latest') args.push('-c');
      if (cleanModel) args.push('--model', cleanModel);
      args.push(...extraTokens);
      stdinText = cleanPrompt;
      break;
    }
    case 'kiro': {
      args.push('chat', '--no-interactive');
      if (mode === 'latest' || mode === 'resume') args.push('--resume');
      args.push(...extraTokens);
      stdinText = cleanPrompt;
      break;
    }
    case 'grok': {
      args.push('-p', ...extraTokens);
      stdinText = cleanPrompt;
      break;
    }
    case 'doubao':
    case 'trae':
    case 'ark':
    case 'copilot':
    case 'iflow':
    case 'comate':
    case 'minimax': {
      if (cleanModel) args.push('--model', cleanModel);
      args.push('-p', cleanPrompt, ...extraTokens);
      break;
    }
    case 'custom': {
      const tpl = String(customTemplate || '').trim();
      const tokens = tpl ? splitShellArgs(tpl) : [];
      let usedPromptPlaceholder = false;
      for (const tok of tokens) {
        if (tok.includes('{prompt}')) usedPromptPlaceholder = true;
        if (tok.includes('{session}') && !sid) continue;
        args.push(
          tok
            .replaceAll('{prompt}', cleanPrompt)
            .replaceAll('{session}', sid)
            .replaceAll('{cwd}', String(cwd || '')),
        );
      }
      args.push(...extraTokens);
      if (!usedPromptPlaceholder) stdinText = cleanPrompt;
      break;
    }
    default: {
      args.push(...extraTokens);
      stdinText = cleanPrompt;
    }
  }

  return {
    bin,
    args,
    stdinText,
    useShell,
    isNodeScript: isJsScript,
    outputMode: adapter.outputMode || 'text',
  };
}

function extractSessionIdFromEvent(ev) {
  if (!ev || typeof ev !== 'object') return '';
  const candidates = [
    ev.session_id,
    ev.sessionId,
    ev.conversation_id,
    ev.conversationId,
    ev.thread_id,
    ev.threadId,
    ev.result?.session_id,
    ev.result?.conversation_id,
    ev.result?.thread_id,
    ev.payload?.session_id,
    ev.payload?.thread_id,
    ev.session?.id,
    ev.type === 'session' ? ev.id : '',
    ev.type === 'thread.started' ? ev.thread_id : '',
  ];
  for (const c of candidates) {
    const s = validateSessionId(c);
    if (s) return s;
  }
  return '';
}

/**
 * 解析单轮 CLI 执行 stdout，抽出干净文本回复与可复用 sessionId。
 */
export function parseCliTurnOutput(rawStdout, { outputMode = 'text' } = {}) {
  const cleanRaw = stripAnsi(String(rawStdout || '')).trim();
  if (!cleanRaw) return { text: '', capturedSessionId: '', isError: false };

  let capturedSessionId = '';
  if (outputMode === 'text') {
    return { text: cleanRaw, capturedSessionId: '', isError: false };
  }

  const lines = cleanRaw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  // 先尝试整体单 JSON（例如 openclaw agent --json / zcode --json），跳过流式事件结构与非字符串字段防止误转 "[object Object]"
  if (cleanRaw.startsWith('{') && lines.length === 1) {
    try {
      const obj = JSON.parse(cleanRaw);
      if (obj && typeof obj === 'object' && !obj.event && !['status', 'error', 'turn.failed', 'result'].includes(obj.type)) {
        capturedSessionId = extractSessionIdFromEvent(obj);
        const candidates = [
          obj.reply,
          obj.result,
          obj.response,
          obj.text,
          obj.output,
          obj.message?.content,
          Array.isArray(obj.payloads) ? obj.payloads.map((p) => p?.text || '').filter(Boolean).join('\n') : '',
        ];
        const firstStr = candidates.find((v) => typeof v === 'string' && v.trim()) || '';
        const txt = stripAnsi(firstStr).trim();
        if (txt) return { text: txt, capturedSessionId, isError: Boolean(obj.is_error || obj.error) };
      }
    } catch {}
  }

  const blocks = [];
  let deltaAcc = '';
  let finalResult = '';
  let sawJson = false;
  const nonJson = [];
  let isError = false;
  let errorText = '';
  const permissionDenials = [];

  for (const line of lines) {
    if (!line.startsWith('{')) {
      nonJson.push(line);
      continue;
    }
    let rawEv;
    try {
      rawEv = JSON.parse(line);
    } catch {
      nonJson.push(line);
      continue;
    }
    if (!rawEv || typeof rawEv !== 'object') continue;
    sawJson = true;

    const maybeSid = extractSessionIdFromEvent(rawEv) || (rawEv.event ? extractSessionIdFromEvent(rawEv.event) : '');
    if (maybeSid && !capturedSessionId) capturedSessionId = maybeSid;

    const ev = (rawEv.type === 'stream_event' && rawEv.event && typeof rawEv.event === 'object') ? rawEv.event : rawEv;

    // 1. Claude / WorkBuddy / Qoder style
    if (ev.type === 'assistant' && ev.message?.content) {
      if (Array.isArray(ev.message.content)) {
        const txt = ev.message.content
          .filter((b) => b?.type === 'text' || b?.type === 'output_text')
          .map((b) => b.text || '')
          .join('\n')
          .trim();
        if (txt) blocks.push(txt);
      } else if (typeof ev.message.content === 'string' && ev.message.content.trim()) {
        blocks.push(ev.message.content.trim());
      }
      continue;
    }
    if (ev.type === 'content_block_delta' && typeof ev.delta?.text === 'string') {
      deltaAcc += ev.delta.text;
      continue;
    }
    if (ev.type === 'result') {
      const r = ev.result && typeof ev.result === 'object' ? ev.result : ev;
      const denials = Array.isArray(ev.permission_denials)
        ? ev.permission_denials
        : (Array.isArray(r?.permission_denials) ? r.permission_denials : []);
      for (const d of denials) {
        const toolName = String(d?.tool_name || d?.tool || d?.name || '').trim();
        if (toolName) permissionDenials.push(toolName);
      }
      if (ev.is_error || r.is_error) {
        isError = true;
        const errs = Array.isArray(ev.errors)
          ? ev.errors.map((x) => (typeof x === 'string' ? x : (x?.message || JSON.stringify(x)))).filter(Boolean).join('\n')
          : '';
        const errCandidate = String(errs || ev.error?.message || r.error?.message || ev.subtype || '').trim();
        if (errCandidate && !errorText) errorText = errCandidate;
      }
      const t = typeof r === 'string' ? r : (typeof ev.result === 'string' ? ev.result : (r.response || r.result || r.text || ''));
      if (typeof t === 'string' && t.trim()) finalResult = t.trim();
      continue;
    }

    // 2. AGY style
    if (ev.event === 'step_update') {
      const su = ev.step_update || ev;
      if (String(su.step_type || '').toLowerCase() === 'user_input') continue;
      if (typeof su.text_delta === 'string') deltaAcc += su.text_delta;
      else if (typeof su.delta === 'string') deltaAcc += su.delta;
      else if (String(su.state || '').toUpperCase() === 'DONE' && (su.response || su.text)) {
        blocks.push(String(su.response || su.text).trim());
      }
      continue;
    }
    if (ev.event === 'result') {
      const r = ev.result || ev;
      if (String(r.status || '').toUpperCase() === 'ERROR' || r.is_error) {
        isError = true;
        const em = String(r.error || ev.error || '').trim();
        if (em && !errorText) errorText = em;
      }
      if (typeof r.response === 'string' && r.response.trim()) finalResult = r.response.trim();
      continue;
    }

    // 3. Codex JSONL
    if (ev.type === 'item.completed' && ev.item && ['agent_message', 'assistant_message'].includes(String(ev.item.type || '').toLowerCase())) {
      const txt = String(ev.item.text || extractTextFromMsgContent(ev.item.content) || '').trim();
      if (txt) blocks.push(txt);
      continue;
    }

    // 4. DSH / OpenCode / Gemini
    if (ev.type === 'final' && typeof ev.text === 'string' && ev.text.trim()) {
      finalResult = ev.text.trim();
      continue;
    }
    if (ev.type === 'text') {
      const t = String(ev.part?.text ?? ev.text ?? '').trim();
      if (t) blocks.push(t);
      continue;
    }
    if (ev.type === 'message' && String(ev.role || '').toLowerCase() !== 'user') {
      const t = extractTextFromMsgContent(ev.content).trim();
      if (t) {
        if (ev.delta) deltaAcc += t;
        else blocks.push(t);
      }
      continue;
    }
    if (ev.type === 'status' && ev.phase === 'turn_end' && ev.reason?.kind === 'error') {
      isError = true;
      const em = String(ev.reason?.error?.message || ev.reason?.message || '').trim();
      if (em && !errorText) errorText = em;
      continue;
    }
    if (ev.type === 'error' || ev.type === 'turn.failed') {
      isError = true;
      const em = String(ev.error?.message || ev.message || (typeof ev.error === 'string' ? ev.error : '') || '').trim();
      if (em && !errorText) errorText = em;
    }
  }

  const dedupedBlocks = [];
  for (const b of blocks) {
    if (b && dedupedBlocks[dedupedBlocks.length - 1] !== b) dedupedBlocks.push(b);
  }
  const body = dedupedBlocks.join('\n\n') || deltaAcc.trim();
  const text = finalResult || body || (sawJson ? '' : cleanRaw) || nonJson.join('\n').trim();
  const outText = stripAnsi(text).trim();
  if (!outText && !isError && permissionDenials.length > 0) {
    isError = true;
    errorText = `工具权限被拒绝（${[...new Set(permissionDenials)].join(', ')}），请在 CLI Bot 设置中切换权限为「完全放行」或添加 -y 参数`;
  }
  const out = { text: outText, capturedSessionId, isError };
  if (errorText) out.errorText = stripAnsi(errorText).trim();
  return out;
}

/**
 * 协作室扩展 CLI 引擎清单（除核心 8 款及自定义模板外的 13 款主流/新兴/小众 Agent）。
 * 与 CLI_BOT_ADAPTERS 中的 harnessId 一一对应，供协作室按“本机扫描即展示”统一探测与分发。
 */
export const EXTRA_COLLAB_CLI_SPECS = [
  {
    id: 'gemini-cli',
    adapterId: 'gemini',
    name: 'Gemini CLI',
    provider: 'Google',
    binNames: ['gemini'],
    argsTemplate: '-p "" --output-format stream-json',
    promptMode: 'stdin',
    modelFlag: '--model',
    configSubpaths: [['.gemini', 'settings.json'], ['.gemini', 'oauth_creds.json']],
  },
  {
    id: 'cursor-agent-cli',
    adapterId: 'cursor-agent',
    name: 'Cursor Agent CLI',
    provider: 'Cursor',
    binNames: ['cursor-agent', 'agent'],
    argsTemplate: '-p --output-format stream-json',
    promptMode: 'stdin',
    modelFlag: '--model',
    configSubpaths: [['.cursor', 'chats']],
  },
  {
    id: 'opencode-cli',
    adapterId: 'opencode',
    name: 'OpenCode CLI',
    provider: 'OpenCode',
    binNames: ['opencode'],
    argsTemplate: 'run --format json',
    promptMode: 'stdin',
    modelFlag: '--model',
    configSubpaths: [['.local', 'share', 'opencode'], ['.config', 'opencode']],
  },
  {
    id: 'qwen-cli',
    adapterId: 'qwen',
    name: 'Qwen Code CLI',
    provider: 'Alibaba Qwen',
    binNames: ['qwen'],
    argsTemplate: '-p "" --output-format stream-json',
    promptMode: 'stdin',
    modelFlag: '--model',
    configSubpaths: [['.qwen']],
  },
  {
    id: 'kimi-cli',
    adapterId: 'kimi',
    name: 'Kimi CLI',
    provider: 'Moonshot AI',
    binNames: ['kimi'],
    argsTemplate: '--print',
    promptMode: 'stdin',
    modelFlag: '--model',
    configSubpaths: [['.kimi']],
  },
  {
    id: 'openclaw-cli',
    adapterId: 'openclaw',
    name: 'OpenClaw CLI',
    provider: 'OpenClaw',
    binNames: ['openclaw'],
    argsTemplate: 'agent --json --message {prompt}',
    promptMode: 'arg',
    modelFlag: '',
    configSubpaths: [['.openclaw']],
  },
  {
    id: 'cline-cli',
    adapterId: 'cline',
    name: 'Cline CLI',
    provider: 'Cline',
    binNames: ['cline'],
    argsTemplate: 'task -y {prompt}',
    promptMode: 'arg',
    modelFlag: '',
    configSubpaths: [['.cline']],
  },
  {
    id: 'aider-cli',
    adapterId: 'aider',
    name: 'Aider CLI',
    provider: 'Aider',
    binNames: ['aider'],
    argsTemplate: '--yes-always --no-auto-commits --message {prompt}',
    promptMode: 'arg',
    modelFlag: '--model',
    configSubpaths: [['.aider.chat.history.md']],
  },
  {
    id: 'goose-cli',
    adapterId: 'goose',
    name: 'Goose CLI',
    provider: 'Block',
    binNames: ['goose'],
    argsTemplate: 'run -t {prompt}',
    promptMode: 'arg',
    modelFlag: '',
    configSubpaths: [['.config', 'goose']],
  },
  {
    id: 'amp-cli',
    adapterId: 'amp',
    name: 'Sourcegraph Amp CLI',
    provider: 'Sourcegraph',
    binNames: ['amp'],
    argsTemplate: '-x',
    promptMode: 'stdin',
    modelFlag: '',
    configSubpaths: [['.local', 'share', 'amp']],
  },
  {
    id: 'droid-cli',
    adapterId: 'droid',
    name: 'Factory Droid CLI',
    provider: 'Factory',
    binNames: ['droid'],
    argsTemplate: 'exec --output-format stream-json',
    promptMode: 'stdin',
    modelFlag: '-m',
    configSubpaths: [['.factory']],
  },
  {
    id: 'pi-cli',
    adapterId: 'pi',
    name: 'Pi / Oh-My-Pi CLI',
    provider: 'Pi',
    binNames: ['pi'],
    argsTemplate: '-p',
    promptMode: 'stdin',
    modelFlag: '--model',
    configSubpaths: [['.pi', 'agent']],
  },
  {
    id: 'kiro-cli',
    adapterId: 'kiro',
    name: 'Kiro / Amazon Q CLI',
    provider: 'AWS',
    binNames: ['kiro-cli', 'kiro', 'q'],
    argsTemplate: 'chat --no-interactive',
    promptMode: 'stdin',
    modelFlag: '',
    configSubpaths: [['.kiro'], ['.aws', 'amazonq']],
  },
  {
    id: 'doubao-cli',
    adapterId: 'doubao',
    name: '豆包 CLI (Doubao)',
    provider: 'ByteDance Doubao',
    binNames: ['doubao'],
    argsTemplate: '-p {prompt}',
    promptMode: 'arg',
    modelFlag: '--model',
    configSubpaths: [['.doubao'], ['.config', 'doubao']],
  },
  {
    id: 'trae-cli',
    adapterId: 'trae',
    name: 'Trae CLI',
    provider: 'ByteDance Trae',
    binNames: ['trae-cli', 'trae'],
    argsTemplate: '-p {prompt}',
    promptMode: 'arg',
    modelFlag: '--model',
    configSubpaths: [['.trae']],
  },
  {
    id: 'ark-cli',
    adapterId: 'ark',
    name: '火山方舟 Ark CLI',
    provider: 'Volcengine Ark',
    binNames: ['arkcli', 'ark'],
    argsTemplate: '-p {prompt}',
    promptMode: 'arg',
    modelFlag: '--model',
    configSubpaths: [['.ark'], ['.volc'], ['.config', 'arkcli']],
  },
  {
    id: 'copilot-cli',
    adapterId: 'copilot',
    name: 'GitHub Copilot CLI',
    provider: 'GitHub',
    binNames: ['copilot'],
    argsTemplate: '-p {prompt}',
    promptMode: 'arg',
    modelFlag: '--model',
    configSubpaths: [['.copilot'], ['.config', 'github-copilot']],
  },
  {
    id: 'iflow-cli',
    adapterId: 'iflow',
    name: '心流 iFlow CLI',
    provider: 'iFlow',
    binNames: ['iflow'],
    argsTemplate: '-p {prompt}',
    promptMode: 'arg',
    modelFlag: '--model',
    configSubpaths: [['.iflow']],
  },
  {
    id: 'comate-cli',
    adapterId: 'comate',
    name: '文心快码 Comate CLI',
    provider: 'Baidu Comate',
    binNames: ['comate'],
    argsTemplate: '-p {prompt}',
    promptMode: 'arg',
    modelFlag: '--model',
    configSubpaths: [['.comate']],
  },
  {
    id: 'minimax-cli',
    adapterId: 'minimax',
    name: 'MiniMax CLI',
    provider: 'MiniMax',
    binNames: ['minimax'],
    argsTemplate: '-p {prompt}',
    promptMode: 'arg',
    modelFlag: '--model',
    configSubpaths: [['.minimax']],
  },
];

