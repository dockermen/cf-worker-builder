/**
 * agent-core —— cf-worker-builder Agent V1 内核
 *
 * 一份内核，两个壳（GitHub Actions / CNB runner 只负责环境准备与启动）。
 * 契约：
 *   runAgent(task, deps) -> result
 *   probeModelCapability(settings, fetchImpl?) -> {toolCalling, streaming?, checkedAt, error?}
 *
 * 设计要点：
 * - 三档工具协议自动降级：原生 function calling（chat/completions 与 responses 两种接口）
 *   → 结构化 JSON 文本协议（```agent-tool {...}```）→ 旧 ```test-http / ```deploy-repo 代码块兜底。
 * - 工作区为真相：project.code 落盘 src/index.js，project.files 多文件落盘，
 *   project.repo.url 时 git clone --depth 1；结束回传 diff + changedFiles。
 * - 预算闸门：步数 / 时长 / token 任一超限即停机并报告已完成部分。
 *   等待用户答复/审批与暂停的时间不计入时长预算（那是用户的时间，不是 Agent 的工作时间）。
 * - 权限：读、写工作区、预览部署自动；正式部署类操作内核绝不直接执行，
 *   必须走 request_approval，批准后也只记录在 result.approvals，由构建器执行生产部署。
 * - 凭据隔离：run_command / git 子进程环境从零构造，不透传 CF / 模型密钥；
 *   所有事件、工具结果、回复都做密钥打码。
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const AGENT_CORE_VERSION = '1.2.0';

const IGNORE_DIRS = new Set(['.git', 'node_modules', '.agent-home', '.wrangler']);
const MAX_SNAPSHOT_FILE = 256 * 1024;
const MAX_CHANGED_FILE = 200 * 1024;
const MAX_CHANGED_TOTAL = 1024 * 1024;
const MAX_RESULT_FILES_TOTAL = 2 * 1024 * 1024;
const MAX_DIFF_CHARS = 100 * 1024;
const MAX_TOOL_RESULT_CHARS = 8000;
const DEFAULT_BUDGET = { maxSteps: 40, maxMs: 30 * 60 * 1000, maxTokens: 250000 }; // 默认 token 上限 25 万；task.budget.maxTokens 显式 0/null = 不限
const ENTRY_CANDIDATES = ['src/index.js', 'src/index.ts', 'index.js', '_worker.js', 'worker.js', 'src/worker.js'];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class StopRun extends Error {
  constructor(reason, message) {
    super(message || reason);
    this.reason = reason;
  }
}

/* ---------------- 通用工具 ---------------- */

function redact(text, secrets) {
  let s = String(text ?? '');
  for (const secret of secrets || []) {
    if (secret && secret.length >= 4) s = s.split(secret).join('***');
  }
  return s;
}

/** 头尾截断：保留头 60% + 尾 40%，中间注明省略字符数 */
function truncateMiddle(text, max = MAX_TOOL_RESULT_CHARS) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  const head = Math.floor(max * 0.6);
  const tail = Math.floor(max * 0.4);
  return `${s.slice(0, head)}\n…[省略 ${s.length - head - tail} 字符]…\n${s.slice(s.length - tail)}`;
}

function sanitizeDetail(value, secrets, depth = 0) {
  if (value == null) return value;
  if (typeof value === 'string') return redact(truncateMiddle(value, 600), secrets);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    if (depth > 3) return `[${value.length} 项]`;
    return value.slice(0, 30).map((v) => sanitizeDetail(v, secrets, depth + 1));
  }
  if (typeof value === 'object') {
    if (depth > 3) return '[对象]';
    const out = {};
    for (const [k, v] of Object.entries(value).slice(0, 30)) out[k] = sanitizeDetail(v, secrets, depth + 1);
    return out;
  }
  return String(value);
}

function normalizeBaseUrl(url) {
  let u = String(url || '').trim().replace(/\/+$/, '');
  if (!u) return '';
  if (!/^https?:\/\//i.test(u)) u = 'https://' + u;
  return u;
}

/** 由 settings 推导模型接口地址（容忍 base 已带 /chat/completions 或 /responses 后缀） */
function modelEndpoint(settings) {
  const base = normalizeBaseUrl(settings.openaiBaseUrl);
  const isResponses = settings.openaiApiType === 'responses';
  if (base.endsWith('/chat/completions') || base.endsWith('/responses')) return base;
  return base + (isResponses ? '/responses' : '/chat/completions');
}

function collectSecrets(task) {
  const secrets = [];
  const s = task.settings || {};
  if (s.openaiKey) secrets.push(String(s.openaiKey));
  const cf = task.cf || {};
  for (const v of Object.values(cf)) if (typeof v === 'string' && v.length >= 8) secrets.push(v);
  return secrets;
}

/* ---------------- 工作区 / 路径安全 ---------------- */

/** 把相对路径解析到工作区内；越界（绝对路径、.. 逃逸、空字节、.git）抛错 */
function resolveInside(workspaceDir, relPath) {
  const rel = String(relPath ?? '').trim();
  if (!rel || rel.includes('\0')) throw new Error('路径为空或非法');
  if (path.isAbsolute(rel)) throw new Error(`禁止使用绝对路径：${rel}（请用工作区相对路径）`);
  const normalized = rel.replace(/\\/g, '/').replace(/^\.\//, '');
  if (normalized === '.git' || normalized.startsWith('.git/')) throw new Error('禁止访问 .git 目录');
  const abs = path.resolve(workspaceDir, normalized);
  const root = path.resolve(workspaceDir);
  if (abs !== root && !abs.startsWith(root + path.sep)) {
    throw new Error(`路径越界，禁止访问工作区外：${rel}`);
  }
  return { abs, rel: path.relative(root, abs).split(path.sep).join('/') };
}

/** 符号链接逃逸检查：目标（或最近存在祖先）的真实路径必须仍在工作区内 */
async function assertRealInside(workspaceDir, abs) {
  const rootReal = await fs.realpath(workspaceDir).catch(() => path.resolve(workspaceDir));
  let probe = abs;
  for (;;) {
    try {
      const real = await fs.realpath(probe);
      if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
        throw new Error('路径经符号链接指向工作区外，已拦截');
      }
      return;
    } catch (e) {
      if (e && /符号链接/.test(e.message)) throw e;
      const parent = path.dirname(probe);
      if (parent === probe) return;
      probe = parent;
    }
  }
}

async function walkFiles(workspaceDir, subRel = '') {
  const out = [];
  const startAbs = subRel ? resolveInside(workspaceDir, subRel).abs : workspaceDir;
  async function walk(absDir, relDir) {
    let entries;
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= 2000) return;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (IGNORE_DIRS.has(entry.name)) continue;
        await walk(path.join(absDir, entry.name), rel);
      } else if (entry.isFile()) {
        const st = await fs.stat(path.join(absDir, entry.name)).catch(() => null);
        out.push({ path: rel, size: st ? st.size : 0 });
      }
    }
  }
  await walk(startAbs, subRel.replace(/\/$/, ''));
  return out;
}

/** 工作区快照：path -> {size, hash, content|null}，用于 diff / changedFiles */
async function takeSnapshot(workspaceDir) {
  const files = await walkFiles(workspaceDir);
  const map = new Map();
  for (const f of files) {
    try {
      const buf = await fs.readFile(path.join(workspaceDir, f.path));
      const hash = createHash('sha256').update(buf).digest('hex');
      const binary = buf.includes(0);
      map.set(f.path, {
        size: buf.length,
        hash,
        binary,
        content: !binary && buf.length <= MAX_SNAPSHOT_FILE ? buf.toString('utf8') : null,
      });
    } catch {
      /* 读取失败的文件跳过 */
    }
  }
  return map;
}

function changedPaths(baseline, current) {
  const paths = new Set([...baseline.keys(), ...current.keys()]);
  const changed = [];
  for (const p of paths) {
    const a = baseline.get(p);
    const b = current.get(p);
    if (!a || !b || a.hash !== b.hash) changed.push(p);
  }
  return changed.sort();
}

/** 简单 LCS 行 diff（文件过大时降级为增删行数摘要） */
function lineDiff(oldText, newText, filePath) {
  const a = String(oldText ?? '').split('\n');
  const b = String(newText ?? '').split('\n');
  const header = [`--- a/${filePath}`, `+++ b/${filePath}`];
  if (a.length > 800 || b.length > 800) {
    return [...header, `@@ 文件较大，仅摘要：${a.length} 行 → ${b.length} 行 @@`].join('\n');
  }
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lines = [...header];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      lines.push(' ' + a[i]);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push('-' + a[i]);
      i++;
    } else {
      lines.push('+' + b[j]);
      j++;
    }
  }
  while (i < a.length) lines.push('-' + a[i++]);
  while (j < b.length) lines.push('+' + b[j++]);
  // 只保留变更行附近 3 行上下文，避免整文件刷屏
  const keep = new Array(lines.length).fill(false);
  lines.forEach((line, idx) => {
    if (line.startsWith('+') || line.startsWith('-')) {
      for (let k = Math.max(0, idx - 3); k <= Math.min(lines.length - 1, idx + 3); k++) keep[k] = true;
    }
  });
  keep[0] = keep[1] = true;
  const out = [];
  let skipped = 0;
  lines.forEach((line, idx) => {
    if (keep[idx]) {
      if (skipped > 0) out.push(`@@ 省略 ${skipped} 行未变更 @@`);
      skipped = 0;
      out.push(line);
    } else skipped++;
  });
  if (skipped > 0) out.push(`@@ 省略 ${skipped} 行未变更 @@`);
  return out.join('\n');
}

function snapshotDiff(baseline, current, paths) {
  const parts = [];
  for (const p of paths) {
    const a = baseline.get(p);
    const b = current.get(p);
    if ((a && a.binary) || (b && b.binary)) {
      parts.push(`--- a/${p}\n+++ b/${p}\n@@ 二进制文件变更（${a ? a.size : 0} → ${b ? b.size : 0} 字节）@@`);
    } else if (!a) {
      parts.push(lineDiff('', b.content ?? `[文件过大，${b.size} 字节，内容未纳入 diff]`, p));
    } else if (!b) {
      parts.push(lineDiff(a.content ?? `[文件过大，${a.size} 字节]`, '', p));
    } else {
      parts.push(lineDiff(a.content ?? `[文件过大，${a.size} 字节]`, b.content ?? `[文件过大，${b.size} 字节]`, p));
    }
  }
  return parts.join('\n');
}

/** 子进程干净环境：只给 PATH 等必需项，绝不透传 CF / 模型密钥 */
function cleanEnv(workspaceDir) {
  const home = path.join(workspaceDir, '.agent-home');
  const env = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    LANG: 'C.UTF-8',
    TERM: 'dumb',
    CI: 'true',
    NO_COLOR: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_NOSYSTEM: '1',
    npm_config_cache: path.join(home, '.npm'),
  };
  if (process.platform === 'win32') {
    for (const k of ['SystemRoot', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP']) {
      if (process.env[k]) env[k] = process.env[k];
    }
  }
  return env;
}

/** 跑子进程（非 shell 或 shell），带超时、进程组击杀、输出上限 */
function spawnCapture(cmd, args, { cwd, env, timeoutMs = 60000, shell = false } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = spawn(cmd, args, {
        cwd,
        env,
        shell,
        detached: process.platform !== 'win32',
        windowsHide: true,
      });
    } catch (e) {
      resolve({ exitCode: -1, stdout: '', stderr: String(e.message || e), durationMs: 0, timedOut: false });
      return;
    }
    let stdout = '';
    let stderr = '';
    let totalBytes = 0;
    let timedOut = false;
    const cap = 1024 * 1024;
    const onData = (which) => (chunk) => {
      totalBytes += chunk.length;
      if (which === 'out' && stdout.length < cap) stdout += chunk.toString('utf8').slice(0, cap - stdout.length);
      if (which === 'err' && stderr.length < cap) stderr += chunk.toString('utf8').slice(0, cap - stderr.length);
    };
    child.stdout?.on('data', onData('out'));
    child.stderr?.on('data', onData('err'));
    const killTree = (signal) => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal);
        else child.kill(signal);
      } catch {
        try { child.kill(signal); } catch { /* 已退出 */ }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      setTimeout(() => killTree('SIGKILL'), 2000).unref?.();
    }, timeoutMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ exitCode: -1, stdout, stderr: stderr + String(e.message || e), durationMs: Date.now() - started, timedOut, totalBytes });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? -1, stdout, stderr, durationMs: Date.now() - started, timedOut, totalBytes });
    });
  });
}

/* ---------------- 命令沙箱 ---------------- */

const DANGEROUS_COMMANDS = [
  [/\brm\s+(-[a-z]*\s+)*-[a-z]*r[a-z]*f[a-z]*\s+(\/|~|\$HOME|\/\*|\.\s*$)/i, 'rm -rf 根目录/家目录'],
  [/\brm\s+(-[a-z]*\s+)*-[a-z]*f[a-z]*r[a-z]*\s+(\/|~|\$HOME|\/\*)/i, 'rm -rf 根目录/家目录'],
  [/\bmkfs(\.[a-z0-9]+)?\b/i, '格式化文件系统 mkfs'],
  [/\b(shutdown|poweroff|halt|reboot)\b/i, '关机/重启'],
  [/\binit\s+[06]\b/i, 'init 0/6'],
  [/\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(sh|bash|zsh|python3?|node)\b/i, '下载脚本直接管道执行 curl|sh'],
  [/\bdd\b[^;&]*\bof=\/dev\//i, 'dd 写设备'],
  [/>\s*\/dev\/(sd|nvme|hd|vd)/i, '重定向写磁盘设备'],
  [/:\s*\(\s*\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;/, 'fork 炸弹'],
  [/\bsudo\b/i, 'sudo 提权'],
  [/\bchmod\s+(-[a-z]*\s+)*777\s+\//i, 'chmod 777 根目录'],
  [/\bchown\s+(-[a-z]*\s+)*[^\s]+\s+\/(\s|$)/i, 'chown 根目录'],
  [/\b(fdisk|parted|wipefs)\b/i, '磁盘分区工具'],
  [/\bsystemctl\s+(stop|disable|mask|poweroff|reboot)\b/i, 'systemctl 停服务'],
  [/\bkill\s+(-9\s+)?1(\s|$)/, 'kill init 进程'],
  [/(~|\$HOME)\/\.ssh\b/i, '访问 SSH 密钥目录'],
  [/\/etc\/(shadow|sudoers)\b/i, '访问系统敏感文件'],
  [/\bcat\b[^;&]*\.env(\.|\s|$)/i, '读取 .env 密钥文件'],
];

const PRODUCTION_COMMANDS = [
  [/\bwrangler\s+(deploy|publish)\b/i, 'wrangler deploy 正式部署'],
  [/\bwrangler\s+pages\s+deploy\b/i, 'wrangler pages deploy 正式部署'],
  [/\bwrangler\s+(secret|kv|d1|r2|queues)\b/i, 'wrangler 改生产绑定/数据'],
  [/\bgit\s+push\b/i, 'git push 推送仓库'],
  [/\bnpm\s+publish\b/i, 'npm publish 发布'],
];

/** 返回拦截原因字符串，null = 放行 */
function checkCommand(command, cwdDepth) {
  const cmd = String(command || '');
  if (!cmd.trim()) return '命令为空';
  for (const [re, label] of DANGEROUS_COMMANDS) {
    if (re.test(cmd)) return `危险命令已拦截（${label}）。请改用工作区内的安全操作。`;
  }
  for (const [re, label] of PRODUCTION_COMMANDS) {
    if (re.test(cmd)) {
      return `正式部署/生产变更类操作已拦截（${label}）：内核不直接部署生产。请先用 preview_deploy 预览，再用 request_approval 申请正式部署，由构建器在用户确认后执行。`;
    }
  }
  // .. 逃逸：连续 ../ 层数超过 cwd 在工作区内的深度即越界
  const dotdot = cmd.match(/(?:\.\.\/)+/g) || [];
  for (const seq of dotdot) {
    const levels = seq.split('../').length - 1;
    if (levels > cwdDepth) return '路径越界已拦截：../ 超出工作区范围。请用工作区相对路径。';
  }
  if (/(^|[\s'";|&])\.\.(\s|$|;|&|\|)/.test(cmd) && cwdDepth === 0) {
    return '路径越界已拦截：已在工作区根目录，不能再 cd ..。';
  }
  // 家目录与敏感绝对路径
  if (/(^|[\s'";|&(])~(\/|\s|$)/.test(cmd) || /\$HOME\b/.test(cmd)) {
    return '路径越界已拦截：禁止访问家目录（~ / $HOME），请用工作区相对路径。';
  }
  const sensitiveAbs = /(^|[\s'";|&(])\/(etc|root|proc|sys|boot|var\/log|home)(\/|\s|$)/;
  if (sensitiveAbs.test(cmd)) {
    return '路径越界已拦截：禁止访问工作区外的系统目录，请用工作区相对路径。';
  }
  return null;
}

/* ---------------- HTTP 工具 ---------------- */

const PRIVATE_HOST =
  /^(localhost|127(\.\d{1,3}){3}|10(\.\d{1,3}){3}|192\.168(\.\d{1,3}){2}|172\.(1[6-9]|2\d|3[01])(\.\d{1,3}){2}|169\.254(\.\d{1,3}){2}|0\.0\.0\.0|::1)$/i;

function validateHttpUrl(url, state) {
  let u;
  try {
    u = new URL(String(url || ''));
  } catch {
    return { ok: false, error: 'URL 无效' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { ok: false, error: '仅支持 http/https' };
  const host = u.hostname.toLowerCase();
  const isPrivate = PRIVATE_HOST.test(host) || host.endsWith('.local') || host.endsWith('.internal');
  if (isPrivate) {
    // 例外：当前预览地址本身（本地 wrangler dev / 测试预览服务）允许探测
    let previewOrigin = null;
    try { previewOrigin = state.previewUrl ? new URL(state.previewUrl).origin : null; } catch { /* 忽略 */ }
    if (previewOrigin && u.origin === previewOrigin) return { ok: true, url: u };
    if (state.deps.allowPrivateHttp === true) return { ok: true, url: u };
    return { ok: false, error: '出于安全考虑，禁止访问内网/本地地址（预览地址本身除外）' };
  }
  return { ok: true, url: u };
}

function isChallengePage(status, body) {
  if (status !== 403 && status !== 503) return false;
  return /just a moment/i.test(body) || /challenges\.cloudflare\.com/i.test(body) || /cf-chl[-_]/i.test(body);
}

async function fetchText(state, url, { method = 'GET', headers = {}, body, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await state.fetchImpl(url, {
      method,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
        ...headers,
      },
      body: method === 'GET' || method === 'HEAD' ? undefined : body,
      signal: controller.signal,
      redirect: 'follow',
    });
    const text = await res.text().catch(() => '');
    return {
      status: res.status,
      statusText: res.statusText || '',
      finalUrl: res.url || url,
      contentType: res.headers?.get?.('content-type') || '',
      body: text,
    };
  } finally {
    clearTimeout(timer);
  }
}

function htmlToText(html) {
  return String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
}

/* ---------------- 工具注册表 ---------------- */

const TOOL_DEFINITIONS = [
  { name: 'list_files', description: '列出工作区文件（相对路径+大小），可指定子目录', parameters: { type: 'object', properties: { path: { type: 'string', description: '子目录相对路径，默认根目录' } } } },
  { name: 'read_file', description: '读工作区文件内容，可分页（offset 起始行，limit 行数）', parameters: { type: 'object', properties: { path: { type: 'string' }, offset: { type: 'number' }, limit: { type: 'number' } }, required: ['path'] } },
  { name: 'search_code', description: '在工作区代码中搜索文本或正则，返回 path:line 匹配', parameters: { type: 'object', properties: { query: { type: 'string' }, path: { type: 'string' }, regex: { type: 'boolean' } }, required: ['query'] } },
  { name: 'write_file', description: '写入/覆盖工作区文件（自动建父目录）', parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } },
  { name: 'apply_patch', description: '精确替换文件片段：oldText 必须与文件内容完全一致且只出现一次（或设 replaceAll），匹配失败不写文件', parameters: { type: 'object', properties: { path: { type: 'string' }, oldText: { type: 'string' }, newText: { type: 'string' }, replaceAll: { type: 'boolean' } }, required: ['path', 'oldText', 'newText'] } },
  { name: 'run_command', description: '在工作区内执行 shell 命令（构建/测试/lint），有超时与输出上限，禁止危险命令与正式部署命令，环境不含任何密钥', parameters: { type: 'object', properties: { command: { type: 'string' }, cwd: { type: 'string', description: '工作区相对子目录' }, timeoutMs: { type: 'number' } }, required: ['command'] } },
  { name: 'http_test', description: '发起 HTTP 请求探测接口（method/url/headers/body），禁止内网地址（预览地址除外）', parameters: { type: 'object', properties: { method: { type: 'string' }, url: { type: 'string' }, headers: { type: 'object' }, body: { type: 'string' } }, required: ['url'] } },
  { name: 'browser_fetch', description: '抓取网页并提取纯文本（识别 Cloudflare 人机验证挑战页）', parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] } },
  { name: 'browser_screenshot', description: '用无头浏览器截图（需 runner 装有 playwright，无则返回 unavailable）', parameters: { type: 'object', properties: { url: { type: 'string' }, path: { type: 'string', description: '截图保存相对路径' } }, required: ['url'] } },
  { name: 'preview_deploy', description: '把当前工作区代码部署为预览并返回预览地址（自动允许）；正式部署不在此工具内', parameters: { type: 'object', properties: { workerName: { type: 'string' } } } },
  { name: 'run_acceptance', description: '跑验收：JS 语法检查、Worker 入口检查、预览路由探测、需求卡验收项状态', parameters: { type: 'object', properties: {} } },
  { name: 'ask_user', description: '向用户提问并暂停等待答复（可带选项）', parameters: { type: 'object', properties: { question: { type: 'string' }, options: { type: 'array', items: { type: 'string' } } }, required: ['question'] } },
  { name: 'request_approval', description: '申请用户审批危险/正式操作（如正式部署生产）；内核不直接执行生产部署，批准后由构建器执行', parameters: { type: 'object', properties: { action: { type: 'string' }, detail: { type: 'string' }, risk: { type: 'string' } }, required: ['action'] } },
  { name: 'update_todo', description: '维护任务清单：传 todos 数组整体更新，或传 title+status 更新单项。status: pending/doing/done/blocked', parameters: { type: 'object', properties: { todos: { type: 'array', items: { type: 'object', properties: { title: { type: 'string' }, status: { type: 'string' } }, required: ['title'] } }, title: { type: 'string' }, status: { type: 'string' } } } },
];

const TOOL_NAMES = new Set(TOOL_DEFINITIONS.map((t) => t.name));

function normalizeTodoStatus(s) {
  const v = String(s || 'pending').toLowerCase();
  if (['done', 'completed', 'complete', 'finished'].includes(v)) return 'done';
  if (['doing', 'in_progress', 'in-progress', 'running', 'active'].includes(v)) return 'doing';
  if (['blocked', 'failed', 'error'].includes(v)) return 'blocked';
  return 'pending';
}

/** todo 合并：单项/子集更新不覆盖完整清单；多项新清单才整体替换（按 title 保留旧 id） */
export function mergeTodoList(existing, incoming) {
  const cur = Array.isArray(existing) ? existing : [];
  const inc = (Array.isArray(incoming) ? incoming : []).filter((t) => t && String(t.title || '').trim());
  if (!inc.length) return cur;
  if (!cur.length) return inc;
  const curTitles = new Set(cur.map((t) => t.title));
  const isSubset = inc.every((t) => curTitles.has(String(t.title).trim()));
  if (inc.length === 1 || isSubset) {
    const out = cur.map((t) => ({ ...t }));
    for (const item of inc) {
      const title = String(item.title).trim();
      const found = out.find((t) => t.title === title || (item.id && t.id === String(item.id)));
      if (found) { if (item.status) found.status = normalizeTodoStatus(item.status); }
      else out.push({ id: String(item.id || `todo-${out.length + 1}`), title: title.slice(0, 200), status: normalizeTodoStatus(item.status) });
    }
    return out.slice(0, 30);
  }
  return inc.slice(0, 30).map((t, i) => {
    const title = String(t.title).trim();
    const old = cur.find((c) => c.title === title);
    return { id: String(t.id || (old && old.id) || `todo-${i + 1}`), title: title.slice(0, 200), status: normalizeTodoStatus(t.status) };
  });
}

function createTools(state) {
  const ws = state.workspaceDir;

  async function readWorkspaceFile(relPath) {
    const { abs, rel } = resolveInside(ws, relPath);
    await assertRealInside(ws, abs);
    const buf = await fs.readFile(abs);
    if (buf.includes(0)) throw new Error(`文件是二进制，无法按文本读取：${rel}`);
    return { abs, rel, content: buf.toString('utf8'), bytes: buf.length };
  }

  async function writeWorkspaceFile(relPath, content) {
    const { abs, rel } = resolveInside(ws, relPath);
    await assertRealInside(ws, abs);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await assertRealInside(ws, abs);
    await fs.writeFile(abs, String(content ?? ''), 'utf8');
    state.recordWrite();
    await state.emit('file_change', `写入 ${rel}（${Buffer.byteLength(String(content ?? ''))} 字节）`, { path: rel });
    return rel;
  }

  const impl = {
    async list_files(args) {
      const sub = args.path ? resolveInside(ws, args.path).rel : '';
      const files = await walkFiles(ws, sub);
      return { ok: true, count: files.length, files: files.slice(0, 500), truncated: files.length > 500 };
    },

    async read_file(args) {
      const { rel, content, bytes } = await readWorkspaceFile(args.path);
      const lines = content.split('\n');
      const offset = Math.max(1, Number(args.offset) || 1);
      const limit = Math.min(1000, Math.max(1, Number(args.limit) || 400));
      const slice = lines.slice(offset - 1, offset - 1 + limit);
      return {
        ok: true, path: rel, bytes, totalLines: lines.length,
        startLine: offset, endLine: offset + slice.length - 1,
        truncated: offset - 1 + slice.length < lines.length,
        content: truncateMiddle(slice.join('\n'), 12000),
      };
    },

    async search_code(args) {
      const query = String(args.query || '');
      if (!query) return { ok: false, error: 'query 为空' };
      let matcher;
      if (args.regex) {
        let re;
        try { re = new RegExp(query, 'i'); } catch (e) { return { ok: false, error: `正则无效：${e.message}` }; }
        matcher = (line) => re.test(line);
      } else {
        const q = query.toLowerCase();
        matcher = (line) => line.toLowerCase().includes(q);
      }
      const sub = args.path ? resolveInside(ws, args.path).rel : '';
      const files = await walkFiles(ws, sub);
      const matches = [];
      for (const f of files) {
        if (matches.length >= 100) break;
        if (f.size > MAX_SNAPSHOT_FILE) continue;
        let content;
        try {
          const buf = await fs.readFile(path.join(ws, f.path));
          if (buf.includes(0)) continue;
          content = buf.toString('utf8');
        } catch { continue; }
        const lines = content.split('\n');
        for (let i = 0; i < lines.length && matches.length < 100; i++) {
          if (matcher(lines[i])) matches.push({ path: f.path, line: i + 1, text: lines[i].trim().slice(0, 200) });
        }
      }
      return { ok: true, query, count: matches.length, matches, truncated: matches.length >= 100 };
    },

    async write_file(args) {
      const content = String(args.content ?? '');
      if (Buffer.byteLength(content) > 1024 * 1024) return { ok: false, error: '文件内容超过 1MB 上限' };
      const rel = await writeWorkspaceFile(args.path, content);
      return { ok: true, path: rel, bytes: Buffer.byteLength(content) };
    },

    async apply_patch(args) {
      const oldText = String(args.oldText ?? args.find ?? args.search ?? '');
      const newText = String(args.newText ?? args.replace ?? '');
      if (!oldText) return { ok: false, error: 'oldText 为空' };
      const { rel, content } = await readWorkspaceFile(args.path);
      const occurrences = content.split(oldText).length - 1;
      if (occurrences === 0) {
        return { ok: false, path: rel, error: '补丁上下文未找到（oldText 与文件内容不完全一致），未修改文件。请先 read_file 确认原文后重试。' };
      }
      if (occurrences > 1 && !args.replaceAll) {
        return { ok: false, path: rel, occurrences, error: `oldText 在文件中出现 ${occurrences} 次，无法确定替换位置，未修改文件。请扩大上下文使其唯一，或设 replaceAll:true。` };
      }
      const next = args.replaceAll ? content.split(oldText).join(newText) : content.replace(oldText, newText);
      await writeWorkspaceFile(rel, next);
      return { ok: true, path: rel, replacements: args.replaceAll ? occurrences : 1 };
    },

    async run_command(args) {
      const command = String(args.command || '');
      let cwdAbs = ws;
      let cwdRel = '';
      if (args.cwd) {
        const resolved = resolveInside(ws, args.cwd);
        cwdAbs = resolved.abs;
        cwdRel = resolved.rel;
        await assertRealInside(ws, cwdAbs);
      }
      const cwdDepth = cwdRel ? cwdRel.split('/').length : 0;
      const blocked = checkCommand(command, cwdDepth);
      if (blocked) return { ok: false, blocked: true, command, error: blocked };
      const timeoutMs = Math.min(300000, Math.max(1000, Number(args.timeoutMs) || 60000));
      await fs.mkdir(path.join(ws, '.agent-home'), { recursive: true }).catch(() => {});
      const isWin = process.platform === 'win32';
      const result = await spawnCapture(
        isWin ? (process.env.ComSpec || 'cmd.exe') : '/bin/sh',
        isWin ? ['/d', '/s', '/c', command] : ['-c', command],
        { cwd: cwdAbs, env: cleanEnv(ws), timeoutMs },
      );
      return {
        ok: result.exitCode === 0 && !result.timedOut,
        command,
        cwd: cwdRel || '.',
        exitCode: result.exitCode,
        timedOut: result.timedOut,
        durationMs: result.durationMs,
        stdout: truncateMiddle(redact(result.stdout, state.secrets), 6000),
        stderr: truncateMiddle(redact(result.stderr, state.secrets), 3000),
        outputTruncated: (result.totalBytes || 0) > 9000,
      };
    },

    async http_test(args) {
      let method = String(args.method || 'GET').toUpperCase();
      let url = String(args.url || '');
      if (method === 'MARKDOWN') {
        url = `https://r.jina.ai/${url}`;
        method = 'GET';
      }
      const check = validateHttpUrl(url, state);
      if (!check.ok) return { ok: false, error: check.error, url };
      try {
        const r = await fetchText(state, url, {
          method,
          headers: args.headers && typeof args.headers === 'object' ? args.headers : {},
          body: args.body != null ? String(args.body) : undefined,
          timeoutMs: Math.min(60000, Math.max(1000, Number(args.timeoutMs) || 15000)),
        });
        const challenge = isChallengePage(r.status, r.body);
        return {
          ok: true, method, url, finalUrl: r.finalUrl, status: r.status, statusText: r.statusText,
          contentType: r.contentType, challenge,
          ...(challenge ? { note: '目标站启用了 Cloudflare 人机验证（JS Challenge），普通请求拿不到真实内容，不代表网站不可访问；不要反复请求同一 URL，可改用 browser_fetch 或基于已有信息继续。' } : {}),
          body: truncateMiddle(redact(r.body, state.secrets), 6000),
        };
      } catch (e) {
        return { ok: false, method, url, error: e?.name === 'AbortError' ? '请求超时' : redact(String(e.message || e), state.secrets) };
      }
    },

    async browser_fetch(args) {
      const check = validateHttpUrl(args.url, state);
      if (!check.ok) return { ok: false, error: check.error, url: String(args.url || '') };
      try {
        const r = await fetchText(state, String(args.url), { timeoutMs: 20000 });
        const challenge = isChallengePage(r.status, r.body);
        const title = (r.body.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim().slice(0, 200);
        return {
          ok: true, url: String(args.url), finalUrl: r.finalUrl, status: r.status, title, challenge,
          ...(challenge ? { note: '目标站是 Cloudflare 人机验证挑战页，抓不到真实内容，不代表网站不可访问；不要反复抓同一 URL。' } : {}),
          text: truncateMiddle(redact(htmlToText(r.body), state.secrets), 8000),
        };
      } catch (e) {
        return { ok: false, url: String(args.url || ''), error: e?.name === 'AbortError' ? '抓取超时' : redact(String(e.message || e), state.secrets) };
      }
    },

    async browser_screenshot(args) {
      const check = validateHttpUrl(args.url, state);
      if (!check.ok) return { ok: false, error: check.error, url: String(args.url || '') };
      let playwright = null;
      for (const mod of ['playwright', 'playwright-core']) {
        try {
          playwright = await import(mod);
          break;
        } catch { /* 未安装，继续尝试下一个 */ }
      }
      if (!playwright?.chromium) {
        return { ok: false, unavailable: true, error: 'browser_screenshot 不可用：runner 未安装 playwright。请用 http_test / browser_fetch 验证，或请管理员在执行器预装 Playwright Chromium。' };
      }
      const rel = args.path ? resolveInside(ws, args.path).rel : `screenshots/${Date.now()}.png`;
      const { abs } = resolveInside(ws, rel);
      await assertRealInside(ws, abs);
      await fs.mkdir(path.dirname(abs), { recursive: true });
      let browser;
      try {
        browser = await playwright.chromium.launch({ headless: true });
        const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
        await page.goto(String(args.url), { waitUntil: 'domcontentloaded', timeout: 30000 });
        await page.screenshot({ path: abs, fullPage: false });
        const st = await fs.stat(abs);
        return { ok: true, url: String(args.url), path: rel, bytes: st.size, note: '截图已保存到工作区；当前模型通道不回传图片像素，请结合 browser_fetch 文本判断页面状态。' };
      } catch (e) {
        return { ok: false, unavailable: true, error: `截图失败（浏览器不可用或页面打不开）：${redact(String(e.message || e), state.secrets).slice(0, 300)}` };
      } finally {
        await browser?.close().catch(() => {});
      }
    },

    async preview_deploy(args) {
      if (typeof state.deps.previewDeploy !== 'function') {
        return { ok: false, unavailable: true, error: 'preview_deploy 不可用：runner 未提供 previewDeploy 部署通道。请先完成代码与本地测试，预览部署由构建器在任务结束后处理。' };
      }
      if (state.permissions.autoPreview === false) {
        const verdict = await state.waitForApproval('部署预览', '权限设置为预览部署也需审批', '中');
        if (!verdict.approved) return { ok: false, error: `用户未批准预览部署${verdict.text ? `：${verdict.text}` : ''}` };
      }
      await state.refreshSnapshot();
      const { code, files } = await collectCodeAndFiles(state);
      const workerName = String(args.workerName || state.task.project?.workerName || '');
      let deployed;
      try {
        deployed = await state.deps.previewDeploy({ code, files, workerName });
      } catch (e) {
        return { ok: false, error: `预览部署失败：${redact(String(e.message || e), state.secrets).slice(0, 500)}` };
      }
      const url = deployed?.url ? String(deployed.url) : '';
      if (!url) return { ok: false, error: '预览部署未返回地址' };
      state.previewUrl = url;
      state.previewTests = deployed.tests ?? null;
      if (deployed.tests) {
        await state.emit('test', `预览自动测试：${deployed.tests.passed ? '通过' : '未通过'}`, { previewUrl: url, tests: deployed.tests });
      }
      return { ok: true, url, workerName, tests: deployed.tests ?? undefined, note: '这是预览地址，不是正式生产。正式部署需 request_approval 后由构建器执行。' };
    },

    async run_acceptance() {
      const result = await state.runAcceptance();
      return result;
    },

    async ask_user(args) {
      const question = String(args.question || '').trim();
      if (!question) return { ok: false, error: 'question 为空' };
      const options = Array.isArray(args.options) ? args.options.map(String).slice(0, 8) : undefined;
      const answer = await state.waitForAnswer(question, options);
      if (answer.unavailable) return { ok: false, unavailable: true, error: '当前无指令通道（pollCommands 未提供），无法等待用户答复。请基于已有信息做合理默认并在总结中说明。' };
      return { ok: true, question, answer: answer.text || '' };
    },

    async request_approval(args) {
      const action = String(args.action || '').trim();
      if (!action) return { ok: false, error: 'action 为空' };
      const verdict = await state.waitForApproval(action, String(args.detail || ''), String(args.risk || ''));
      if (verdict.unavailable) {
        return { ok: false, unavailable: true, approved: false, error: '当前无指令通道（pollCommands 未提供），无法等待审批。正式部署/生产变更不得执行，请在总结中说明待用户在构建器确认。' };
      }
      state.approvals.push({ action, approved: verdict.approved, text: verdict.text || '' });
      return {
        ok: true, action, approved: verdict.approved, text: verdict.text || '',
        note: verdict.approved
          ? '用户已批准。注意：内核不直接执行正式部署，批准记录会随结果回传构建器，由构建器完成生产部署；你只需完成代码与预览验收后总结。'
          : '用户未批准该操作，不要执行；请按用户意见调整或总结说明。',
      };
    },

    async update_todo(args) {
      if (Array.isArray(args.todos) && args.todos.length) {
        // 合并而非覆盖：模型只传单项更新时保留完整清单
        state.todos = mergeTodoList(state.todos, args.todos.map((t, i) => ({
          id: t.id ? String(t.id) : undefined,
          title: String(t.title || `任务 ${i + 1}`).slice(0, 200),
          status: normalizeTodoStatus(t.status),
        })));
      } else if (args.title) {
        const title = String(args.title);
        const existing = state.todos.find((t) => t.title === title || t.id === String(args.id || ''));
        if (existing) {
          if (args.status) existing.status = normalizeTodoStatus(args.status);
        } else {
          state.todos.push({ id: `todo-${state.todos.length + 1}`, title: title.slice(0, 200), status: normalizeTodoStatus(args.status) });
        }
      } else {
        return { ok: false, error: '请传 todos 数组，或 title+status' };
      }
      await state.emit('todo', `任务清单更新：${state.todos.filter((t) => t.status === 'done').length}/${state.todos.length} 已完成`, { todos: state.todos });
      return { ok: true, todos: state.todos };
    },
  };

  async function execute(name, args) {
    if (!TOOL_NAMES.has(name)) {
      return { ok: false, error: `未知工具：${name}。可用工具：${[...TOOL_NAMES].join(', ')}` };
    }
    try {
      return await impl[name](args && typeof args === 'object' ? args : {});
    } catch (e) {
      if (e instanceof StopRun) throw e;
      return { ok: false, error: redact(String(e.message || e), state.secrets).slice(0, 800) };
    }
  }

  return { execute, definitions: TOOL_DEFINITIONS };
}

/** 收集当前入口代码 + 全部文本文件（供 previewDeploy / 结果回传） */
async function collectCodeAndFiles(state) {
  const snapshot = state.currentSnapshot || (await takeSnapshot(state.workspaceDir));
  const files = [];
  let total = 0;
  let truncated = false;
  for (const p of [...snapshot.keys()].sort()) {
    const entry = snapshot.get(p);
    if (entry.binary) continue;
    if (total >= MAX_RESULT_FILES_TOTAL) { truncated = true; break; }
    let content = entry.content;
    let fileTruncated = false;
    if (content == null) {
      const buf = await fs.readFile(path.join(state.workspaceDir, p)).catch(() => Buffer.alloc(0));
      content = buf.subarray(0, MAX_CHANGED_FILE).toString('utf8');
      fileTruncated = buf.length > MAX_CHANGED_FILE;
    } else if (content.length > MAX_CHANGED_FILE) {
      content = content.slice(0, MAX_CHANGED_FILE);
      fileTruncated = true;
    }
    total += content.length;
    files.push(fileTruncated ? { path: p, content, truncated: true, originalBytes: entry.size } : { path: p, content });
  }
  const entryPath = await findEntryPath(state);
  let code = '';
  if (entryPath) {
    code = await fs.readFile(path.join(state.workspaceDir, entryPath), 'utf8').catch(() => '');
  }
  return { code, files, filesTruncated: truncated, entryPath };
}

async function findEntryPath(state) {
  // wrangler.toml / wrangler.jsonc 的 main 优先
  for (const cfg of ['wrangler.toml', 'wrangler.jsonc', 'wrangler.json']) {
    const text = await fs.readFile(path.join(state.workspaceDir, cfg), 'utf8').catch(() => '');
    const m = text.match(/main\s*[:=]\s*["']([^"']+)["']/);
    if (m) {
      try {
        const { rel, abs } = resolveInside(state.workspaceDir, m[1]);
        await fs.access(abs);
        return rel;
      } catch { /* 配置指向不存在文件，继续候选 */ }
    }
  }
  for (const candidate of ENTRY_CANDIDATES) {
    try {
      await fs.access(path.join(state.workspaceDir, candidate));
      return candidate;
    } catch { /* 继续 */ }
  }
  return null;
}

/* ---------------- 验收 ---------------- */

const ROUTE_FIELD_SEGMENTS = new Set(['id','title','name','done','status','createdat','updatedat','text','content','value','count','total','time','date','type','data','result','error']);
export function isPlausibleRoute(p) {
  const route = String(p || '').trim();
  if (route === '/') return true;
  if (!route.startsWith('/') || route.startsWith('//') || route.length > 60) return false;
  if (route.endsWith('/') || /[\s:'"`<>\\]/.test(route)) return false;
  const segments = route.slice(1).split('/').filter(Boolean);
  if (!segments.length) return false;
  if (segments.every((seg) => ROUTE_FIELD_SEGMENTS.has(seg.toLowerCase()))) return false;
  return segments.every((seg) => /^[A-Za-z0-9._~-]+$/.test(seg));
}
function extractRoutes(code) {
  const routes = new Set(['/']);
  const re = /pathname\s*(?:===|==)\s*['"`]([^'"`]+)['"`]|pathname\.startsWith\s*\(\s*['"`]([^'"`]+)['"`]/g;
  let m;
  while ((m = re.exec(String(code || ''))) !== null) {
    const p = m[1] || m[2];
    if (isPlausibleRoute(p)) routes.add(p);
    if (routes.size >= 8) break;
  }
  return [...routes];
}

async function runAcceptanceImpl(state) {
  await state.refreshSnapshot();
  const checks = [];
  const changed = changedPaths(state.baseline, state.currentSnapshot);
  const entryPath = await findEntryPath(state);
  const entryCode = entryPath
    ? await fs.readFile(path.join(state.workspaceDir, entryPath), 'utf8').catch(() => '')
    : '';

  // 1) Worker 入口
  if (!entryPath) {
    checks.push({ name: 'Worker 入口', status: 'fail', detail: '未找到入口文件（src/index.js / index.js / _worker.js 或 wrangler main）' });
  } else if (/export\s+default/.test(entryCode) || /addEventListener\s*\(\s*['"]fetch/.test(entryCode)) {
    checks.push({ name: 'Worker 入口', status: 'pass', detail: entryPath });
  } else {
    checks.push({ name: 'Worker 入口', status: 'fail', detail: `${entryPath} 缺少 export default 或 fetch 监听入口` });
  }

  // 2) JS 语法检查（变更的 JS + 入口）
  const jsFiles = [...new Set([...changed, ...(entryPath ? [entryPath] : [])])]
    .filter((p) => /\.(js|mjs|cjs)$/.test(p) && state.currentSnapshot.has(p))
    .slice(0, 20);
  for (const file of jsFiles) {
    const r = await spawnCapture(process.execPath, ['--check', path.join(state.workspaceDir, file)], {
      cwd: state.workspaceDir, env: cleanEnv(state.workspaceDir), timeoutMs: 15000,
    });
    if (r.exitCode === 0) {
      checks.push({ name: `语法检查 ${file}`, status: 'pass', detail: 'node --check 通过' });
    } else {
      checks.push({ name: `语法检查 ${file}`, status: 'fail', detail: truncateMiddle(redact(r.stderr || r.stdout, state.secrets), 600) });
    }
  }

  // 3) 硬编码密钥扫描（变更文件）
  const secretRe = /(sk-[A-Za-z0-9]{16,}|api[_-]?key\s*[:=]\s*['"][^'"]{12,}['"])/i;
  const secretFiles = changed.filter((p) => {
    const entry = state.currentSnapshot.get(p);
    return entry?.content && secretRe.test(entry.content);
  });
  if (secretFiles.length) {
    checks.push({ name: '硬编码密钥', status: 'fail', detail: `疑似硬编码密钥：${secretFiles.join('、')}，请改用环境变量/Secret` });
  } else if (changed.length) {
    checks.push({ name: '硬编码密钥', status: 'pass', detail: '变更文件中未发现疑似密钥' });
  }

  // 4) 预览路由探测
  const previewAvailable = typeof state.deps.previewDeploy === 'function';
  if (state.previewUrl) {
    let origin = '';
    try { origin = new URL(state.previewUrl).origin; } catch { /* 预览地址非法 */ }
    const cardRoutes = (state.task.requirementCard?.routes || [])
      .map((r) => String(r).trim())
      .filter((r) => r.startsWith('/') && !r.includes(':') && !r.includes('待确认') && r.length <= 60);
    const routes = [...new Set([...extractRoutes(entryCode), ...cardRoutes])].slice(0, 8);
    for (const route of routes) {
      try {
        const r = await fetchText(state, origin + route, { timeoutMs: 10000 });
        if (r.status >= 500) {
          checks.push({ name: `预览路由 ${route}`, status: 'fail', detail: `HTTP ${r.status}` });
        } else if (r.status === 404 && route !== '/') {
          checks.push({ name: `预览路由 ${route}`, status: 'warn', detail: 'HTTP 404（可能是代理透传上游或路由需参数）' });
        } else {
          checks.push({ name: `预览路由 ${route}`, status: 'pass', detail: `HTTP ${r.status}` });
        }
      } catch (e) {
        checks.push({ name: `预览路由 ${route}`, status: 'fail', detail: e?.name === 'AbortError' ? '探测超时' : redact(String(e.message || e), state.secrets).slice(0, 200) });
      }
    }
  } else if (changed.length && previewAvailable && state.permissions.autoPreview !== false) {
    checks.push({ name: '预览部署', status: 'fail', detail: '代码已变更但尚未 preview_deploy 预览验证，请先预览部署再宣称完成' });
  } else if (changed.length) {
    checks.push({ name: '预览部署', status: 'pending', detail: previewAvailable ? '预览需审批，未自动预览' : 'runner 未提供预览通道，跳过预览探测' });
  }

  // 5) 需求卡验收项状态
  const items = state.task.requirementCard?.acceptance;
  if (Array.isArray(items)) {
    for (const item of items.slice(0, 10)) {
      const text = String(item);
      if (/正式部署|人工确认|上线确认/.test(text)) {
        checks.push({ name: `需求卡：${text.slice(0, 60)}`, status: 'pending', detail: '待用户在构建器确认正式部署' });
      } else if (/预览|根路径|路由.*探测|可访问/.test(text)) {
        const probeFailed = checks.some((c) => c.name.startsWith('预览路由') && c.status === 'fail');
        if (state.previewUrl && !probeFailed) checks.push({ name: `需求卡：${text.slice(0, 60)}`, status: 'pass', detail: '预览探测已覆盖' });
        else if (state.previewUrl) checks.push({ name: `需求卡：${text.slice(0, 60)}`, status: 'fail', detail: '预览路由探测有失败项' });
        else checks.push({ name: `需求卡：${text.slice(0, 60)}`, status: 'pending', detail: '尚无预览地址，未探测' });
      } else {
        checks.push({ name: `需求卡：${text.slice(0, 60)}`, status: 'pending', detail: '需模型自测/人工核对，内核无法自动判定' });
      }
    }
  }

  const failures = checks.filter((c) => c.status === 'fail');
  const result = {
    ok: failures.length === 0,
    checks,
    failures: failures.map((c) => `${c.name}：${c.detail}`),
    previewUrl: state.previewUrl || undefined,
    changedFiles: changed,
  };
  state.lastAcceptance = result;
  await state.emit(
    'test',
    `验收${result.ok ? '通过' : '未通过'}（${checks.filter((c) => c.status === 'pass').length} 通过 / ${failures.length} 失败 / ${checks.filter((c) => c.status === 'pending' || c.status === 'warn').length} 待确认）`,
    { ok: result.ok, failures: result.failures },
  );
  return result;
}

/* ---------------- 模型调用 ---------------- */

class ModelError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body || '';
  }
}

function historyToTextMessages(history) {
  return history.map((msg) => {
    if (msg.role === 'tool') {
      return { role: 'user', content: `[工具结果 ${msg.name || ''}]\n${msg.content}` };
    }
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      const calls = msg.tool_calls.map((c) => `${c.function?.name || c.name}(${c.function?.arguments || ''})`).join('\n');
      return { role: 'assistant', content: `${msg.content || ''}\n[调用工具]\n${calls}`.trim() };
    }
    return { role: msg.role, content: typeof msg.content === 'string' ? msg.content : '' };
  });
}

function historyToResponsesInput(history, systemPrompt, native) {
  const input = [{ role: 'system', content: systemPrompt }];
  if (!native) {
    for (const msg of historyToTextMessages(history)) input.push({ role: msg.role, content: msg.content });
    return input;
  }
  for (const msg of history) {
    if (msg.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: msg.tool_call_id, output: String(msg.content ?? '') });
    } else if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      if (msg.content) input.push({ role: 'assistant', content: msg.content });
      for (const call of msg.tool_calls) {
        input.push({ type: 'function_call', call_id: call.id, name: call.function?.name || call.name, arguments: call.function?.arguments || '{}' });
      }
    } else {
      input.push({ role: msg.role, content: typeof msg.content === 'string' ? msg.content : '' });
    }
  }
  return input;
}

async function callModel(state, systemPrompt) {
  const settings = state.settings;
  const isResponses = settings.openaiApiType === 'responses';
  const native = state.protocol === 'native';
  const url = modelEndpoint(settings);

  let body;
  if (isResponses) {
    body = { model: settings.openaiModel, input: historyToResponsesInput(state.history, systemPrompt, native), stream: false };
    if (native) {
      body.tools = TOOL_DEFINITIONS.map((t) => ({ type: 'function', name: t.name, description: t.description, parameters: t.parameters }));
      body.tool_choice = 'auto';
    }
  } else {
    const messages = native
      ? [{ role: 'system', content: systemPrompt }, ...state.history]
      : [{ role: 'system', content: systemPrompt }, ...historyToTextMessages(state.history)];
    body = { model: settings.openaiModel, messages, stream: false };
    if (native) {
      body.tools = TOOL_DEFINITIONS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.parameters } }));
      body.tool_choice = 'auto';
    }
  }

  const remainingMs = state.budget.maxMs > 0 ? state.budget.maxMs - state.elapsedMs() : 180000;
  const timeoutMs = Math.max(50, Math.min(180000, remainingMs));
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const requestChars = JSON.stringify(body).length;
  let res;
  try {
    res = await state.fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(settings.openaiKey ? { Authorization: `Bearer ${settings.openaiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (e) {
    if (e?.name === 'AbortError') {
      if (state.budget.maxMs > 0 && state.elapsedMs() >= state.budget.maxMs) {
        throw new StopRun('budget_time', '时长预算超限，停机');
      }
      throw new ModelError(`大模型响应超时（${Math.round(timeoutMs / 1000)} 秒）`);
    }
    throw new ModelError(`大模型请求失败：${redact(String(e.message || e), state.secrets).slice(0, 300)}`);
  } finally {
    clearTimeout(timer);
  }

  const rawText = await res.text().catch(() => '');
  if (!res.ok) {
    throw new ModelError(
      `大模型调用失败（HTTP ${res.status}）：${redact(rawText, state.secrets).slice(0, 400)}`,
      res.status,
      redact(rawText, state.secrets),
    );
  }
  let data;
  try {
    data = JSON.parse(rawText);
  } catch {
    throw new ModelError('大模型返回非 JSON 内容');
  }

  const usage = data.usage || {};
  const usageTokens = Number(usage.total_tokens)
    || (Number(usage.prompt_tokens) || 0) + (Number(usage.completion_tokens) || 0)
    || (Number(usage.input_tokens) || 0) + (Number(usage.output_tokens) || 0)
    || Math.ceil((requestChars + rawText.length) / 3);

  let content = '';
  const toolCalls = [];
  let assistantMessage = null;
  if (isResponses) {
    for (const item of data.output || []) {
      if (item?.type === 'function_call') {
        toolCalls.push({ id: item.call_id || item.id || `call-${toolCalls.length + 1}`, name: item.name, argsRaw: item.arguments || '{}' });
      } else if (item?.type === 'message') {
        for (const part of item.content || []) {
          if (part?.type === 'output_text' || part?.type === 'text') content += part.text || '';
        }
      }
    }
    if (!content && typeof data.output_text === 'string') content = data.output_text;
  } else {
    const message = data.choices?.[0]?.message || {};
    assistantMessage = message;
    if (typeof message.content === 'string') content = message.content;
    else if (Array.isArray(message.content)) {
      content = message.content.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('');
    }
    for (const call of message.tool_calls || []) {
      toolCalls.push({
        id: call.id || `call-${toolCalls.length + 1}`,
        name: call.function?.name || call.name,
        argsRaw: call.function?.arguments ?? call.arguments ?? '{}',
      });
    }
  }
  for (const call of toolCalls) {
    if (call.argsRaw && typeof call.argsRaw === 'object') {
      call.args = call.argsRaw;
      call.argsRaw = JSON.stringify(call.argsRaw);
    } else {
      try {
        call.args = JSON.parse(call.argsRaw || '{}');
        if (!call.args || typeof call.args !== 'object') call.args = {};
      } catch {
        call.args = {};
        call.argsParseError = '工具参数不是合法 JSON';
      }
    }
  }
  return { content: content || '', toolCalls, usageTokens, assistantMessage };
}

/**
 * 探测模型是否支持原生 tool calling（极短请求，不打印/不回传 key）。
 * @returns {Promise<{toolCalling:boolean, streaming?:boolean, checkedAt:number, error?:string, detail?:string}>}
 */
export async function probeModelCapability(settings, fetchImpl = fetch) {
  const checkedAt = Date.now();
  const secrets = settings?.openaiKey ? [String(settings.openaiKey)] : [];
  if (!settings?.openaiBaseUrl || !settings?.openaiModel) {
    return { toolCalling: false, checkedAt, error: '模型配置不完整（缺 Base URL 或模型名）' };
  }
  const isResponses = settings.openaiApiType === 'responses';
  const pingTool = {
    name: 'ping',
    description: '连通性探测工具，收到要求时调用它',
    parameters: { type: 'object', properties: { ok: { type: 'boolean' } } },
  };
  const body = isResponses
    ? {
        model: settings.openaiModel,
        input: [{ role: 'user', content: 'Call the ping tool with ok=true.' }],
        tools: [{ type: 'function', ...pingTool }],
        tool_choice: 'auto',
        stream: false,
      }
    : {
        model: settings.openaiModel,
        messages: [{ role: 'user', content: 'Call the ping tool with ok=true.' }],
        tools: [{ type: 'function', function: pingTool }],
        tool_choice: 'auto',
        stream: false,
      };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetchImpl(modelEndpoint(settings), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(settings.openaiKey ? { Authorization: `Bearer ${settings.openaiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const rawText = await res.text().catch(() => '');
    if (!res.ok) {
      return {
        toolCalling: false, checkedAt,
        error: `HTTP ${res.status}：${redact(rawText, secrets).slice(0, 300)}`,
      };
    }
    let data = {};
    try { data = JSON.parse(rawText); } catch { /* 非 JSON 按不支持处理 */ }
    const chatCalls = data.choices?.[0]?.message?.tool_calls;
    const responsesCalls = (data.output || []).filter((o) => o?.type === 'function_call');
    if ((Array.isArray(chatCalls) && chatCalls.length) || responsesCalls.length) {
      return { toolCalling: true, checkedAt };
    }
    return { toolCalling: false, checkedAt, detail: '接口可达但模型未调用工具（可能不支持 tool calling 或未遵循指令），将使用结构化文本协议' };
  } catch (e) {
    return {
      toolCalling: false, checkedAt,
      error: e?.name === 'AbortError' ? '探测超时（30 秒）' : redact(String(e.message || e), secrets).slice(0, 300),
    };
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------- 文本 / 旧代码块协议解析 ---------------- */

function parseHttpTestSpec(spec) {
  const lines = String(spec || '').split('\n');
  const first = (lines.shift() || '').trim();
  const fm = first.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|MARKDOWN)\s+(\S+)/i);
  if (!fm) return null;
  const headers = {};
  let body = '';
  let readingBody = false;
  for (const line of lines) {
    if (readingBody) { body += line + '\n'; continue; }
    if (line.trim() === '') { readingBody = true; continue; }
    const hm = line.match(/^([^:]+):\s*(.+)$/);
    if (hm) headers[hm[1].trim()] = hm[2].trim();
  }
  return { method: fm[1].toUpperCase(), url: fm[2], headers, body: body.trim() };
}

/**
 * 解析模型文本中的工具调用：
 * - ```agent-tool {name,args}```（可多个）
 * - 严格 JSON（整段或 ```json 块）：{name,args} / {tool,args} / 数组
 * - 旧块：```test-http / ```deploy-repo / ```javascript 完整 Worker 代码
 * 返回 {calls, parseError, legacy:{httpSpecs, deployRepo, codeBlock}}
 */
function parseTextProtocol(content) {
  const text = String(content || '');
  const result = { calls: [], parseError: null, legacy: { httpSpecs: [], deployRepo: null, codeBlock: null } };

  const agentToolBlocks = [...text.matchAll(/```agent-tool\s*\n?([\s\S]*?)```/gi)];
  if (agentToolBlocks.length) {
    for (const block of agentToolBlocks) {
      try {
        const parsed = JSON.parse(block[1].trim());
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const item of items) {
          const name = item?.name || item?.tool;
          if (!name || typeof name !== 'string') throw new Error('缺少工具名 name');
          const args = item.args ?? item.arguments ?? item.parameters ?? {};
          if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('args 必须是对象');
          result.calls.push({ name, args });
        }
      } catch (e) {
        result.parseError = `agent-tool 块解析失败：${e.message}。请严格输出 \`\`\`agent-tool\\n{"name":"工具名","args":{...}}\\n\`\`\`，JSON 内不要写注释或尾逗号。`;
        result.calls = [];
        return result;
      }
    }
    return result;
  }

  // 严格 JSON 整段 / json 代码块
  const jsonBlock = text.match(/```json\s*\n?([\s\S]*?)```/i);
  const candidate = (jsonBlock ? jsonBlock[1] : text).trim();
  if (candidate.startsWith('{') || candidate.startsWith('[')) {
    try {
      const parsed = JSON.parse(candidate);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      if (items.length && items.every((i) => i && typeof (i.name || i.tool) === 'string')) {
        for (const item of items) {
          const args = item.args ?? item.arguments ?? item.parameters ?? {};
          if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('args 必须是对象');
          result.calls.push({ name: item.name || item.tool, args });
        }
        return result;
      }
    } catch (e) {
      if (/"(name|tool)"\s*:/.test(candidate)) {
        result.parseError = `工具调用 JSON 解析失败：${e.message}。请用 \`\`\`agent-tool 块输出 {"name":"工具名","args":{...}}。`;
        return result;
      }
    }
  }

  // 旧代码块兜底
  for (const m of text.matchAll(/```test-http\s*\n([\s\S]*?)```/gi)) {
    const spec = parseHttpTestSpec(m[1]);
    if (spec) result.legacy.httpSpecs.push(spec);
  }
  const deployRepo = text.match(/```deploy-repo\s*\n([\s\S]*?)```/i);
  if (deployRepo) result.legacy.deployRepo = deployRepo[1].trim();
  for (const m of text.matchAll(/```(?:javascript|js)\s*\n([\s\S]*?)```/gi)) {
    if (/export\s+default/.test(m[1]) || /addEventListener\s*\(\s*['"]fetch/.test(m[1])) {
      result.legacy.codeBlock = m[1].trim();
      break;
    }
  }
  return result;
}

/* ---------------- 工作区初始化 ---------------- */

function validateRepoUrl(url) {
  const u = String(url || '').trim();
  if (!u) throw new Error('repo.url 为空');
  if (/\s/.test(u) || u.startsWith('-')) throw new Error('repo.url 非法');
  if (/^[^\s@]+@[^\s:]+:.+/.test(u) && !u.includes('://')) return u; // scp 风格 git@host:path
  if (u.startsWith('/') || u.startsWith('./') || u.startsWith('../')) return u; // 本地路径（runner 本地仓库）
  let parsed;
  try {
    parsed = new URL(u);
  } catch {
    throw new Error(`repo.url 无法解析：${u.slice(0, 120)}`);
  }
  if (!['https:', 'http:', 'git:', 'ssh:', 'file:'].includes(parsed.protocol)) {
    throw new Error(`repo.url 协议不支持：${parsed.protocol}`);
  }
  if (parsed.password) throw new Error('repo.url 不得包含凭据（密码），请改用无凭据 URL + 执行器侧凭据注入');
  if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.username) {
    throw new Error('repo.url 不得包含凭据（用户名/令牌），请改用无凭据 URL + 执行器侧凭据注入');
  }
  return u;
}

async function setupWorkspace(state) {
  const ws = state.workspaceDir;
  const project = state.task.project || {};
  await fs.mkdir(ws, { recursive: true });

  const hasRepo = Boolean(project.repo?.url);
  if (hasRepo) {
    const url = validateRepoUrl(project.repo.url);
    const branch = project.repo.branch ? String(project.repo.branch) : '';
    if (branch && (!/^[A-Za-z0-9._/-]+$/.test(branch) || branch.includes('..'))) {
      throw new Error(`repo.branch 非法：${branch}`);
    }
    const hasGit = await fs.access(path.join(ws, '.git')).then(() => true).catch(() => false);
    if (!hasGit) {
      const entries = (await fs.readdir(ws).catch(() => [])).filter((e) => e !== '.agent-home');
      if (entries.length) throw new Error('工作区非空且不是 git 仓库，无法 clone 仓库项目（请提供空目录或已有 clone）');
      await fs.rm(path.join(ws, '.agent-home'), { recursive: true, force: true }).catch(() => {});
      const args = ['clone', '--depth', '1'];
      if (branch) args.push('--branch', branch);
      args.push('--', url, ws);
      const r = await spawnCapture('git', args, { cwd: path.dirname(ws), env: cleanEnv(ws), timeoutMs: 180000 });
      if (r.exitCode !== 0) {
        throw new Error(`git clone 失败：${redact(truncateMiddle(r.stderr || r.stdout, 600), state.secrets)}`);
      }
      await state.emit('plan', `已 clone 仓库 ${url}${branch ? `（分支 ${branch}）` : ''}`, { repo: url, branch: branch || undefined });
    } else {
      await state.emit('plan', '工作区已有 git 仓库，跳过 clone（续跑）', { repo: url });
    }
  }

  await fs.mkdir(path.join(ws, '.agent-home'), { recursive: true }).catch(() => {});

  const files = Array.isArray(project.files) ? project.files : [];
  const filePaths = new Set();
  for (const file of files) {
    if (!file?.path) continue;
    const { abs, rel } = resolveInside(ws, file.path);
    await assertRealInside(ws, abs);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, String(file.content ?? ''), 'utf8');
    filePaths.add(rel);
  }

  if (!hasRepo) {
    if (project.code && !filePaths.has('src/index.js')) {
      const { abs } = resolveInside(ws, 'src/index.js');
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, String(project.code), 'utf8');
    } else if (!project.code && files.length === 0) {
      const { abs } = resolveInside(ws, 'src/index.js');
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, '// 待 Agent 实现的 Cloudflare Worker\n', 'utf8');
    }
  }
  // 仓库项目时忽略 project.code，避免单文件旧代码覆盖仓库入口；project.files 仍落盘（构建器状态优先）

  state.baseline = await takeSnapshot(ws);
  state.currentSnapshot = state.baseline;

  // 检查点续跑：把上次已改文件叠加到原始项目之上（baseline 仍是原始状态，diff 含续跑前变更）
  const cp = state.task.checkpoint;
  if (cp && Array.isArray(cp.changedFiles)) {
    for (const file of cp.changedFiles) {
      if (!file?.path) continue;
      const { abs } = resolveInside(ws, file.path);
      await assertRealInside(ws, abs);
      if (file.deleted) {
        await fs.rm(abs, { force: true }).catch(() => {});
      } else {
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.writeFile(abs, String(file.content ?? ''), 'utf8');
        if (file.truncated) {
          await state.emit('error', `检查点文件 ${file.path} 内容曾被截断，续跑恢复的可能是部分内容，请核对`, { path: file.path });
        }
      }
    }
    state.currentSnapshot = await takeSnapshot(ws);
    if (cp.changedFiles.length) state.wroteFiles = true;
  }
}

/* ---------------- 系统提示 / 上下文 ---------------- */

function buildSystemPrompt(state) {
  const project = state.task.project || {};
  const card = state.task.requirementCard;
  const files = state.currentSnapshot ? [...state.currentSnapshot.entries()] : [];
  const tree = files.slice(0, 150).map(([p, e]) => `- ${p} (${e.size}B)`).join('\n')
    + (files.length > 150 ? `\n…共 ${files.length} 个文件，其余用 list_files 查看` : '');
  const changed = state.baseline && state.currentSnapshot ? changedPaths(state.baseline, state.currentSnapshot) : [];
  const todos = state.todos.map((t) => `- [${t.status}] ${t.title}`).join('\n');
  const remainingSteps = Math.max(0, state.budget.maxSteps - state.step);
  const remainingMs = state.budget.maxMs > 0 ? Math.max(0, state.budget.maxMs - state.elapsedMs()) : null;

  const protocolSection = state.protocol === 'native'
    ? '你有原生工具可用（function calling）。需要行动时直接调用工具，不要只描述打算做什么。'
    : [
        '你没有原生工具通道，必须用结构化文本协议调用工具：输出如下代码块（可一次输出多个块）：',
        '```agent-tool',
        '{"name":"工具名","args":{...}}',
        '```',
        '可用工具：',
        ...TOOL_DEFINITIONS.map((t) => `- ${t.name}：${t.description}；参数 ${JSON.stringify(Object.keys(t.parameters.properties || {}))}${t.parameters.required ? `，必填 ${t.parameters.required.join('/')}` : ''}`),
        '规则：需要行动时只输出 agent-tool 块（可附一两句说明）；任务真正完成且验收通过后，再用普通文本总结，不要输出工具块。',
      ].join('\n');

  return [
    '你是「Worker 在线构建器」的 Agent，正在一个真实工作区里为用户开发 Cloudflare Worker 应用。你能规划、读代码、改多文件、跑命令与测试、看结果纠错。',
    '',
    '## 工作方式',
    '1. 先用 update_todo 制定具体任务清单，推进时更新状态（doing/done/blocked）。',
    '2. 改代码前先 list_files / read_file / search_code 摸清现状；小改动用 apply_patch（上下文必须精确），新文件或大改用 write_file。',
    '3. 改完必须验证：run_command 跑已有测试/构建（没有测试就写个最小验证脚本或用 node --check），失败就看输出自修复，不要宣称完成。',
    '4. 有 preview_deploy 时，代码变更后部署预览并用 http_test 探测关键路由；最后 run_acceptance 自检。',
    '5. 宣称完成（普通文本总结）时系统会自动跑验收，不通过会把失败项喂回让你继续修。',
    '6. 不确定且影响方向的问题用 ask_user 提问（会暂停等答复）；不要为小事打扰用户，能做合理默认就做并在总结说明。',
    '',
    '## 权限边界（硬规则）',
    '- 读文件、写工作区、跑命令测试、部署预览：自动允许。',
    '- 正式部署生产、改域名/绑定/生产数据、git push：内核绝不直接执行。必须先 request_approval 申请；批准后也只由构建器执行，你完成代码+预览验收后总结即可。',
    '- run_command 只能在工作区内，危险命令会被拦截；环境里没有任何密钥，不要试图读取密钥或 .env。',
    '- 代码里不要硬编码 API Key，用 env 绑定并在总结中说明。',
    '',
    '## Cloudflare Worker 约束',
    '- 入口必须是 export default { async fetch(request, env, ctx) {...} }（或项目已有约定），根路径 / 要有响应。',
    '- 只用 Workers Web API（fetch/Response/Request/URL/crypto 等），不要用 Node 专属模块（fs/path/process/require），除非项目已有构建配置明确支持。',
    '- 代理类 Worker 透传上游状态码，只转发必要请求头（UA/Referer/Accept/Cookie），删除 cf-* 注入头。',
    '- HTTP 403/503 且内容为 "Just a moment..." 是 Cloudflare 人机验证，不是网站不可访问，不要反复请求同一 URL。',
    '',
    '## 工具协议',
    protocolSection,
    '',
    '## 项目',
    `- 名称：${project.name || project.id || '未命名'}；Worker 名：${project.workerName || '未定'}${project.repo?.url ? `；仓库：${project.repo.url}` : '；单文件/多文件项目（入口 src/index.js）'}`,
    state.previewUrl ? `- 当前预览地址：${state.previewUrl}` : '- 尚无预览地址',
    `- 预算剩余：约 ${remainingSteps} 步${remainingMs != null ? `、${Math.round(remainingMs / 60000)} 分钟` : ''}${state.budget.maxTokens > 0 ? `、token 已用 ${state.tokensUsed}/${state.budget.maxTokens}` : ''}。预算有限，优先做关键路径，避免无意义重复调用。`,
    '',
    '## 需求卡',
    card ? JSON.stringify(card, null, 1).slice(0, 3000) : '（无需求卡，按用户消息理解）',
    '',
    '## 任务清单',
    todos || '（尚未制定，先 update_todo）',
    '',
    '## 工作区文件树',
    tree || '（空）',
    changed.length ? `\n## 已变更文件（相对任务开始）\n${changed.map((p) => `- ${p}`).join('\n')}` : '',
    state.resumeSummary ? `\n## 续跑上下文（上次中断的进度摘要）\n${state.resumeSummary}` : '',
  ].filter((part) => part !== '').join('\n');
}

function historyChars(history) {
  return history.reduce((sum, m) => sum + String(m.content || '').length
    + (Array.isArray(m.tool_calls) ? JSON.stringify(m.tool_calls).length : 0), 0);
}

/** 历史过长时把旧轮次压成摘要，保留首条用户消息与最近轮次（不拆散 tool_call/结果配对） */
async function compressHistory(state) {
  const limit = Number(state.deps.contextCharLimit) || 80000;
  if (historyChars(state.history) <= limit || state.history.length <= 14) return;
  let tailStart = state.history.length - 12;
  while (tailStart < state.history.length && state.history[tailStart].role === 'tool') tailStart++;
  if (tailStart <= 1) return;
  const middle = state.history.slice(1, tailStart);
  const summaryLines = middle.map((msg) => {
    if (msg.role === 'tool') return `[工具结果 ${msg.name || ''}] ${truncateMiddle(String(msg.content || ''), 200)}`;
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      return `[调用工具] ${msg.tool_calls.map((c) => c.function?.name || c.name).join(', ')} ${truncateMiddle(String(msg.content || ''), 150)}`;
    }
    return `[${msg.role}] ${truncateMiddle(String(msg.content || ''), 250)}`;
  });
  state.history = [
    state.history[0],
    { role: 'user', content: `[历史摘要：此前 ${middle.length} 条消息已压缩，关键进展如下]\n${summaryLines.join('\n').slice(0, 6000)}` },
    ...state.history.slice(tailStart),
  ];
  await state.emit('plan', `上下文已压缩（${middle.length} 条旧消息 → 摘要）`, {});
}

function summarizeHistory(state) {
  const lines = state.history.slice(-20).map((msg) => {
    if (msg.role === 'tool') return `[工具结果 ${msg.name || ''}] ${truncateMiddle(String(msg.content || ''), 250)}`;
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
      return `[调用工具] ${msg.tool_calls.map((c) => c.function?.name || c.name).join(', ')}`;
    }
    return `[${msg.role}] ${truncateMiddle(String(msg.content || ''), 300)}`;
  });
  const changed = state.baseline && state.currentSnapshot ? changedPaths(state.baseline, state.currentSnapshot) : [];
  return truncateMiddle([
    `任务清单：${state.todos.map((t) => `[${t.status}] ${t.title}`).join('；')}`,
    changed.length ? `已变更文件：${changed.join('、')}` : '尚无文件变更',
    state.previewUrl ? `预览地址：${state.previewUrl}` : '',
    ...lines,
  ].filter(Boolean).join('\n'), 6000);
}

/* ---------------- 检查点 / 变更收集 ---------------- */

function effectiveProtocol(state) {
  if (state.flags.nativeUsed) return 'native';
  if (state.flags.textUsed) return 'text';
  if (state.flags.legacyUsed) return 'legacy';
  return state.protocol;
}

async function buildChangedFiles(state) {
  await state.refreshSnapshot();
  const paths = changedPaths(state.baseline, state.currentSnapshot);
  const out = [];
  let total = 0;
  for (const p of paths) {
    const entry = state.currentSnapshot.get(p);
    if (!entry) {
      out.push({ path: p, content: '', deleted: true });
      continue;
    }
    if (entry.binary) {
      out.push({ path: p, content: '', truncated: true, originalBytes: entry.size, binary: true });
      continue;
    }
    let content = entry.content;
    let truncated = false;
    if (content == null || content.length > MAX_CHANGED_FILE || total + content.length > MAX_CHANGED_TOTAL) {
      const buf = await fs.readFile(path.join(state.workspaceDir, p)).catch(() => Buffer.alloc(0));
      const allowance = Math.max(0, Math.min(MAX_CHANGED_FILE, MAX_CHANGED_TOTAL - total));
      content = buf.subarray(0, allowance).toString('utf8');
      truncated = buf.length > allowance;
    }
    total += content.length;
    out.push(truncated ? { path: p, content, truncated: true, originalBytes: entry.size } : { path: p, content });
  }
  return out;
}

async function saveCheckpoint(state, force = false) {
  if (typeof state.deps.onCheckpoint !== 'function') return;
  // KV 写优化：检查点降频——步数推进 <3 且距上次 <60 秒跳过；
  // 暂停/等待用户/停机/完成等关键节点 force 写，保证续跑信息不丢。
  const now = state.nowFn();
  if (!force && state.lastCheckpointAt
    && state.step - (state.lastCheckpointStep || 0) < 3
    && now - state.lastCheckpointAt < 60_000) return;
  try {
    const cp = {
      step: state.step,
      todos: state.todos,
      tokensUsed: state.tokensUsed,
      protocol: effectiveProtocol(state),
      changedFiles: await buildChangedFiles(state),
      messagesSummary: summarizeHistory(state),
      updatedAt: state.nowFn(),
      ...(state.previewUrl ? { previewUrl: state.previewUrl } : {}),
    };
    await state.deps.onCheckpoint(cp);
    state.lastCheckpointAt = now;
    state.lastCheckpointStep = state.step;
  } catch (e) {
    await state.emit('error', `检查点保存失败：${redact(String(e.message || e), state.secrets).slice(0, 200)}`, {});
  }
}

async function buildDiff(state) {
  const paths = changedPaths(state.baseline, state.currentSnapshot);
  let diff = '';
  const hasGit = await fs.access(path.join(state.workspaceDir, '.git')).then(() => true).catch(() => false);
  if (hasGit) {
    const r = await spawnCapture('git', ['diff', 'HEAD', '--', '.'], {
      cwd: state.workspaceDir, env: cleanEnv(state.workspaceDir), timeoutMs: 30000,
    });
    if (r.exitCode === 0) {
      diff = r.stdout;
      // git diff 不含未跟踪新文件，补上快照里新增的文件
      const added = paths.filter((p) => !state.baseline.has(p) && state.currentSnapshot.has(p));
      if (added.length) {
        const extra = snapshotDiff(new Map(), state.currentSnapshot, added);
        diff = diff ? `${diff}\n${extra}` : extra;
      }
    }
  }
  if (!diff && paths.length) diff = snapshotDiff(state.baseline, state.currentSnapshot, paths);
  if (diff.length > MAX_DIFF_CHARS) diff = `${diff.slice(0, MAX_DIFF_CHARS)}\n…[diff 过长已截断，共 ${diff.length} 字符]`;
  return redact(diff, state.secrets);
}

/* ---------------- 指令轮询（暂停/继续/取消/插话/答复/审批） ---------------- */

async function processCommands(state, commands) {
  for (const cmd of commands || []) {
    if (!cmd || typeof cmd !== 'object') continue;
    // 重发去重：已采纳指令再次下发时只重发 ack，不重复执行（steer 不重复注入）
    if (cmd.id && state.processedCommandIds && state.processedCommandIds.has(cmd.id)) {
      await state.emit('command_ack', `指令已采纳（${cmd.type}）`, { commandId: cmd.id, commandType: cmd.type, duplicate: true });
      continue;
    }
    if (cmd.id && state.processedCommandIds) state.processedCommandIds.add(cmd.id);
    switch (cmd.type) {
      case 'pause':
        state.paused = true;
        await state.emit('pause', '用户暂停任务（指令已采纳）', { commandId: cmd.id });
        break;
      case 'resume':
        state.paused = false;
        await state.emit('resume', '用户继续任务（指令已采纳）', { commandId: cmd.id });
        break;
      case 'cancel':
        await state.emit('cancel', '用户取消任务（指令已采纳）', { commandId: cmd.id });
        throw new StopRun('cancelled', '用户取消了任务');
      case 'steer':
        if (cmd.text) {
          state.history.push({ role: 'user', content: `[用户插话] ${String(cmd.text)}` });
          await state.emit('steer', `指导已采纳：${truncateMiddle(String(cmd.text), 120)}`, { commandId: cmd.id });
        } else {
          await state.emit('command_ack', '指令已采纳（steer）', { commandId: cmd.id, commandType: 'steer' });
        }
        break;
      case 'answer':
      case 'approve':
      case 'reject':
        state.pendingAnswers.push(cmd);
        break;
      default:
        break;
    }
  }
}

async function pollCommandsOnce(state) {
  if (typeof state.deps.pollCommands !== 'function') return;
  let commands;
  try {
    commands = await state.deps.pollCommands();
  } catch (e) {
    if (!state.pollErrorShown) {
      state.pollErrorShown = true;
      await state.emit('error', `指令轮询失败（忽略，继续运行）：${redact(String(e.message || e), state.secrets).slice(0, 200)}`, {});
    }
    return;
  }
  if (Array.isArray(commands) && commands.length) await processCommands(state, commands);
}

async function waitWhilePaused(state) {
  if (!state.paused) return;
  await saveCheckpoint(state, true);
  const started = state.nowFn();
  try {
    while (state.paused) {
      await sleep(state.pollIntervalMs);
      await pollCommandsOnce(state);
    }
  } finally {
    state.excludedMs += state.nowFn() - started;
  }
}

/**
 * 等待用户答复/审批：先消费已排队指令，否则轮询 pollCommands。
 * 等待时长不计入预算。无指令通道时返回 {unavailable:true}，绝不无限挂起。
 */
async function waitForUserCommand(state, kind, id) {
  const matchIndex = () => state.pendingAnswers.findIndex((cmd) => {
    if (kind === 'answer') return cmd.type === 'answer' && (!cmd.questionId || cmd.questionId === id);
    return (cmd.type === 'approve' || cmd.type === 'reject') && (!cmd.approvalId || cmd.approvalId === id);
  });
  let idx = matchIndex();
  if (idx >= 0) return state.pendingAnswers.splice(idx, 1)[0];
  if (typeof state.deps.pollCommands !== 'function') return { unavailable: true };
  await saveCheckpoint(state, true);
  const started = state.nowFn();
  try {
    for (;;) {
      await sleep(state.pollIntervalMs);
      await pollCommandsOnce(state); // cancel 在此抛 StopRun；pause/resume/steer 同步处理
      idx = matchIndex();
      if (idx >= 0) return state.pendingAnswers.splice(idx, 1)[0];
    }
  } finally {
    state.excludedMs += state.nowFn() - started;
  }
}

/* ---------------- 工具批量执行 ---------------- */

function summarizeArgs(args) {
  const a = args || {};
  const pick = a.path || a.command || a.url || a.question || a.action || a.title || a.query || a.workerName || '';
  return pick ? truncateMiddle(String(pick), 120) : '';
}

function summarizeResult(result) {
  if (!result) return '无结果';
  if (result.error) return truncateMiddle(String(result.error), 200);
  const bits = [];
  if (result.url) bits.push(result.url);
  if (result.status != null) bits.push(`HTTP ${result.status}`);
  if (result.exitCode != null) bits.push(`exit ${result.exitCode}`);
  if (result.path) bits.push(result.path);
  if (result.count != null) bits.push(`${result.count} 项`);
  if (result.approved != null) bits.push(result.approved ? '已批准' : '未批准');
  if (result.answer) bits.push(truncateMiddle(String(result.answer), 80));
  if (result.ok != null && result.checks) bits.push(result.ok ? '验收通过' : `验收失败 ${result.failures?.length || 0} 项`);
  return bits.join(' · ') || '完成';
}

async function executeCalls(state, tools, calls, source) {
  if (source === 'native') state.flags.nativeUsed = true;
  if (source === 'text') state.flags.textUsed = true;
  if (source === 'legacy') state.flags.legacyUsed = true;
  const results = [];
  for (const call of calls) {
    await state.emit('tool', `${call.name}${summarizeArgs(call.args) ? ` ${summarizeArgs(call.args)}` : ''}`, {
      name: call.name, args: call.args, source,
    });
    let result;
    if (call.argsParseError) {
      result = { ok: false, error: `${call.argsParseError}，请重新输出合法 JSON 参数` };
    } else if (call.presetResult) {
      result = call.presetResult;
    } else {
      result = await tools.execute(call.name, call.args);
    }
    results.push(result);
    await state.emit('tool_result', `${call.name} ${result?.ok ? '✓' : '✗'} ${summarizeResult(result)}`, {
      name: call.name, ok: Boolean(result?.ok), result,
    });
    const content = truncateMiddle(redact(JSON.stringify(result), state.secrets), MAX_TOOL_RESULT_CHARS);
    if (source === 'native') {
      state.history.push({ role: 'tool', tool_call_id: call.id, name: call.name, content });
    } else {
      state.history.push({ role: 'user', content: `[工具结果 ${call.name}]\n${content}` });
    }
  }
  await state.refreshSnapshot();
  return results;
}

/* ---------------- 主循环 ---------------- */

function isToolUnsupportedError(e) {
  if (!e || e.status == null) return false;
  if ([401, 402, 403].includes(e.status)) return false; // 鉴权/额度问题换协议也解决不了
  if ([400, 404, 405, 422].includes(e.status)) return true;
  return /tool|function.?call/i.test(`${e.message} ${e.body || ''}`);
}

function checkBudget(state) {
  if (state.step >= state.budget.maxSteps) {
    throw new StopRun('budget_steps', `步数预算超限（上限 ${state.budget.maxSteps} 步），停机`);
  }
  if (state.budget.maxMs > 0 && state.elapsedMs() >= state.budget.maxMs) {
    throw new StopRun('budget_time', `时长预算超限（上限 ${Math.round(state.budget.maxMs / 60000)} 分钟），停机`);
  }
  if (state.budget.maxTokens > 0 && state.tokensUsed >= state.budget.maxTokens) {
    throw new StopRun('budget_tokens', `token 预算超限（已用 ${state.tokensUsed} / 上限 ${state.budget.maxTokens}），停机`);
  }
}

/**
 * 运行一次 Agent 任务。永不抛错：失败也返回结构化 result（含已完成部分与检查点可续跑信息）。
 * @param {object} task {id, project, userMessage, requirementCard, settings, cf?, budget, permissions, checkpoint?}
 * @param {object} deps {workspaceDir, fetchImpl?, onEvent?, onCheckpoint?, pollCommands?, previewDeploy?, now?, pollIntervalMs?}
 */
export async function runAgent(task, deps = {}) {
  const settings = task.settings || {};
  const budget = {
    maxSteps: Number(task.budget?.maxSteps) > 0 ? Number(task.budget.maxSteps) : DEFAULT_BUDGET.maxSteps,
    maxMs: Number(task.budget?.maxMs) > 0 ? Number(task.budget.maxMs) : (Number(task.budget?.maxDurationMs) > 0 ? Number(task.budget.maxDurationMs) : DEFAULT_BUDGET.maxMs),
    maxTokens: task.budget && 'maxTokens' in task.budget ? (Number(task.budget.maxTokens) > 0 ? Number(task.budget.maxTokens) : 0) : DEFAULT_BUDGET.maxTokens,
  };
  const permissions = {
    autoPreview: task.permissions?.autoPreview !== false,
    requireApprovalForProduction: task.permissions?.requireApprovalForProduction !== false,
  };
  const checkpoint = task.checkpoint || null;
  const capability = settings.modelCapability || {};

  const state = {
    task,
    deps,
    settings,
    budget,
    permissions,
    workspaceDir: deps.workspaceDir || (await fs.mkdtemp(path.join(os.tmpdir(), 'agent-core-'))),
    fetchImpl: deps.fetchImpl || fetch,
    nowFn: typeof deps.now === 'function' ? deps.now : Date.now,
    pollIntervalMs: Math.max(10, Number(deps.pollIntervalMs) || 500),
    secrets: collectSecrets(task),
    seq: 0,
    step: checkpoint?.step > 0 ? Number(checkpoint.step) : 0,
    tokensUsed: checkpoint?.tokensUsed > 0 ? Number(checkpoint.tokensUsed) : 0,
    protocol: capability.toolCalling === false
      ? 'text'
      : (checkpoint?.protocol === 'text' || checkpoint?.protocol === 'legacy' ? 'text' : 'native'),
    flags: { nativeUsed: false, textUsed: false, legacyUsed: checkpoint?.protocol === 'legacy' },
    todos: Array.isArray(checkpoint?.todos) && checkpoint.todos.length
      ? checkpoint.todos.map((t, i) => ({ id: String(t.id || `todo-${i + 1}`), title: String(t.title || ''), status: normalizeTodoStatus(t.status) }))
      : [
          { id: 'todo-1', title: '理解需求与项目现状', status: 'doing' },
          { id: 'todo-2', title: '制定修改方案', status: 'pending' },
          { id: 'todo-3', title: '修改代码', status: 'pending' },
          { id: 'todo-4', title: '运行测试并自修复', status: 'pending' },
          { id: 'todo-5', title: '预览部署与验收', status: 'pending' },
        ],
    history: [],
    baseline: new Map(),
    currentSnapshot: new Map(),
    previewUrl: checkpoint?.previewUrl || null,
    previewTests: null,
    lastAcceptance: null,
    approvals: [],
    pendingAnswers: [],
    processedCommandIds: new Set(), // 指令重发去重（delivered 未 ack 时 heartbeat 会重发）
    paused: false,
    pollErrorShown: false,
    questionSeq: 0,
    approvalSeq: 0,
    wroteFiles: false,
    resumeSummary: checkpoint?.messagesSummary ? String(checkpoint.messagesSummary) : '',
    startTs: 0,
    excludedMs: 0,
  };
  state.startTs = state.nowFn();
  state.elapsedMs = () => state.nowFn() - state.startTs - state.excludedMs;
  state.emit = async (type, summary, detail) => {
    const cleanDetail = detail !== undefined ? sanitizeDetail(detail, state.secrets) : undefined;
    const cleanSummary = redact(truncateMiddle(String(summary || ''), 300), state.secrets);
    const event = {
      seq: ++state.seq,
      ts: state.nowFn(),
      type,
      summary: cleanSummary,
      note: cleanSummary,
      usage: { steps: state.step, tokensUsed: state.tokensUsed },
      step: state.step,
      tokensUsed: state.tokensUsed,
      ...(cleanDetail && cleanDetail.name ? { tool: cleanDetail.name } : {}),
      ...(cleanDetail && cleanDetail.commandId ? { commandId: cleanDetail.commandId } : {}),
      ...(cleanDetail && Array.isArray(cleanDetail.todos) ? { todos: cleanDetail.todos } : {}),
      ...(cleanDetail && cleanDetail.stoppedReason ? { stoppedReason: cleanDetail.stoppedReason } : {}),
      ...(cleanDetail !== undefined ? { detail: cleanDetail } : {}),
    };
    try {
      await deps.onEvent?.(event);
    } catch { /* 事件通道失败不影响任务 */ }
  };
  state.refreshSnapshot = async () => {
    state.currentSnapshot = await takeSnapshot(state.workspaceDir);
    return state.currentSnapshot;
  };
  state.recordWrite = () => { state.wroteFiles = true; };
  state.runAcceptance = () => runAcceptanceImpl(state);
  state.waitForAnswer = async (question, options) => {
    const questionId = `q-${++state.questionSeq}`;
    await state.emit('question', `向用户提问：${truncateMiddle(question, 150)}`, { questionId, question, options });
    const cmd = await waitForUserCommand(state, 'answer', questionId);
    if (cmd.unavailable) return { unavailable: true };
    const text = String(cmd.text || '');
    await state.emit('question', `用户已答复（指令已采纳）：${truncateMiddle(text, 120)}`, { questionId, answer: text, answered: true, commandId: cmd.id });
    return { text };
  };
  state.waitForApproval = async (action, detail, risk) => {
    const approvalId = `a-${++state.approvalSeq}`;
    await state.emit('approval', `申请审批：${truncateMiddle(action, 150)}`, {
      approvalId, action, detail: detail || undefined, risk: risk || undefined, status: 'pending',
    });
    const cmd = await waitForUserCommand(state, 'approval', approvalId);
    if (cmd.unavailable) return { unavailable: true };
    const approved = cmd.type === 'approve';
    await state.emit('approval', `审批${approved ? '已批准' : '已拒绝'}（指令已采纳）：${truncateMiddle(action, 120)}`, {
      approvalId, action, approved, text: cmd.text || undefined, status: approved ? 'approved' : 'rejected', commandId: cmd.id,
    });
    return { approved, text: String(cmd.text || '') };
  };

  let ok = false;
  let reply = '';
  let stoppedReason;

  try {
    if (!settings.openaiBaseUrl || !settings.openaiModel) {
      throw new StopRun('config_error', '模型配置不完整（缺 openaiBaseUrl 或 openaiModel），无法运行 Agent');
    }
    await setupWorkspace(state);
    const tools = createTools(state);
    state.history.push({
      role: 'user',
      content: checkpoint
        ? `${String(task.userMessage || '继续完成上次任务')}\n\n[这是续跑任务：上次已执行 ${state.step} 步，进度摘要见系统提示的「续跑上下文」，已改文件已恢复到工作区。请核对现状后继续，不要重复已完成的工作。]`
        : String(task.userMessage || '请完成需求卡描述的任务'),
    });
    await state.emit('plan', checkpoint ? `续跑任务（上次 ${state.step} 步，协议 ${state.protocol}）` : `任务开始（协议 ${state.protocol}，预算 ${budget.maxSteps} 步 / ${Math.round(budget.maxMs / 60000)} 分钟${budget.maxTokens ? ` / ${budget.maxTokens} token` : ''}）`, {
      todos: state.todos, protocol: state.protocol, budget, resumed: Boolean(checkpoint),
    });
    await saveCheckpoint(state, true);

    let parseFailStreak = 0;
    let emptyStreak = 0;
    let acceptanceFailStreak = 0;

    for (;;) {
      await pollCommandsOnce(state);
      await waitWhilePaused(state);
      checkBudget(state);
      await compressHistory(state);

      state.step += 1;
      let response;
      let retriedTransient = false;
      for (;;) {
        try {
          response = await callModel(state, buildSystemPrompt(state));
          break;
        } catch (e) {
          if (e instanceof StopRun) throw e;
          if (state.protocol === 'native' && isToolUnsupportedError(e)) {
            state.protocol = 'text';
            await state.emit('error', `原生 tool calling 不可用（${truncateMiddle(e.message, 160)}），降级为结构化文本协议`, { protocol: 'text' });
            continue;
          }
          if (!retriedTransient && (e.status === 429 || (e.status >= 500 && e.status < 600))) {
            retriedTransient = true;
            await state.emit('error', `模型接口暂时失败（HTTP ${e.status}），1 秒后重试一次`, {});
            await sleep(1000);
            continue;
          }
          throw new StopRun('model_error', e.message);
        }
      }

      state.tokensUsed += response.usageTokens || 0;
      if (budget.maxTokens > 0 && state.tokensUsed > budget.maxTokens) {
        await saveCheckpoint(state, true);
        throw new StopRun('budget_tokens', `token 预算超限（已用 ${state.tokensUsed} / 上限 ${budget.maxTokens}），停机；本步工具调用未执行`);
      }

      if (response.toolCalls.length) {
        parseFailStreak = 0;
        emptyStreak = 0;
        acceptanceFailStreak = 0;
        const assistantMsg = { role: 'assistant', content: response.content || '' };
        if (response.assistantMessage?.reasoning_content) {
          assistantMsg.reasoning_content = response.assistantMessage.reasoning_content;
        }
        assistantMsg.tool_calls = response.toolCalls.map((c) => ({
          id: c.id, type: 'function', function: { name: c.name, arguments: c.argsRaw || JSON.stringify(c.args || {}) },
        }));
        state.history.push(assistantMsg);
        await executeCalls(state, tools, response.toolCalls, 'native');
        await saveCheckpoint(state);
        continue;
      }

      // 无原生工具调用：解析文本协议 / 旧代码块
      const parsed = parseTextProtocol(response.content);
      if (parsed.parseError) {
        parseFailStreak += 1;
        state.history.push({ role: 'assistant', content: response.content });
        if (parseFailStreak > 2) {
          throw new StopRun('protocol_parse_failed', `工具调用协议解析连续失败 ${parseFailStreak} 次，停机。最后错误：${parsed.parseError}`);
        }
        await state.emit('error', `工具协议解析失败（第 ${parseFailStreak} 次），已回喂纠正`, { error: parsed.parseError });
        state.history.push({ role: 'user', content: `[系统] ${parsed.parseError}` });
        await saveCheckpoint(state);
        continue;
      }

      if (parsed.calls.length) {
        const allUnknown = parsed.calls.every((c) => !TOOL_NAMES.has(c.name));
        if (allUnknown) {
          parseFailStreak += 1;
          state.history.push({ role: 'assistant', content: response.content });
          if (parseFailStreak > 2) {
            throw new StopRun('protocol_parse_failed', `模型连续调用未知工具（${parsed.calls.map((c) => c.name).join(', ')}），停机`);
          }
          state.history.push({
            role: 'user',
            content: `[系统] 未知工具：${parsed.calls.map((c) => c.name).join(', ')}。可用工具：${[...TOOL_NAMES].join(', ')}。请重新输出。`,
          });
          await saveCheckpoint(state);
          continue;
        }
        parseFailStreak = 0;
        emptyStreak = 0;
        acceptanceFailStreak = 0;
        state.history.push({ role: 'assistant', content: response.content });
        await executeCalls(state, tools, parsed.calls, 'text');
        await saveCheckpoint(state);
        continue;
      }

      // 旧代码块兜底
      const legacyCalls = [];
      for (const spec of parsed.legacy.httpSpecs) {
        legacyCalls.push({ name: 'http_test', args: spec });
      }
      if (parsed.legacy.deployRepo) {
        legacyCalls.push({
          name: 'request_approval',
          args: { action: '部署仓库项目（旧 deploy-repo 块）' },
          presetResult: {
            ok: false,
            error: '旧 ```deploy-repo 代码块已收到，但内核不直接部署仓库/生产。请改用工具：先 list_files/read_file 分析工作区，preview_deploy 预览验证，正式部署用 request_approval 申请后由构建器执行。',
            deployRepo: truncateMiddle(parsed.legacy.deployRepo, 300),
          },
        });
      }
      if (parsed.legacy.codeBlock && !state.wroteFiles) {
        legacyCalls.push({ name: 'write_file', args: { path: 'src/index.js', content: parsed.legacy.codeBlock } });
      }
      if (legacyCalls.length) {
        parseFailStreak = 0;
        emptyStreak = 0;
        acceptanceFailStreak = 0;
        state.history.push({ role: 'assistant', content: response.content });
        await executeCalls(state, tools, legacyCalls, 'legacy');
        state.history.push({ role: 'user', content: '[系统] 旧代码块已按上述工具结果执行。请继续：验证结果，必要时修正；全部完成后再用普通文本总结。' });
        await saveCheckpoint(state);
        continue;
      }

      // 模型宣称完成（普通文本）：自动验收
      if (!response.content.trim()) {
        emptyStreak += 1;
        state.history.push({ role: 'assistant', content: '' });
        if (emptyStreak > 2) throw new StopRun('model_error', '模型连续返回空内容，停机');
        state.history.push({ role: 'user', content: '[系统] 你的回复为空。请调用工具继续推进，或在真正完成时给出总结。' });
        continue;
      }
      state.history.push({ role: 'assistant', content: response.content });
      const acceptance = await runAcceptanceImpl(state);
      if (acceptance.ok) {
        ok = true;
        reply = redact(response.content.trim(), state.secrets);
        break;
      }
      acceptanceFailStreak += 1;
      if (acceptanceFailStreak >= 3) {
        stoppedReason = 'acceptance_failed';
        reply = `${redact(response.content.trim(), state.secrets)}\n\n[系统] 验收连续 ${acceptanceFailStreak} 次未通过，已停机。失败项：\n- ${acceptance.failures.join('\n- ')}`;
        break;
      }
      state.history.push({
        role: 'user',
        content: `[系统验收未通过] 请修复以下失败项后继续（修复后可 run_acceptance 自检，全部通过再总结）：\n- ${acceptance.failures.join('\n- ')}`,
      });
      await saveCheckpoint(state);
    }
  } catch (e) {
    if (e instanceof StopRun) {
      stoppedReason = e.reason;
      const changed = state.baseline && state.currentSnapshot
        ? changedPaths(state.baseline, state.currentSnapshot)
        : [];
      reply = `${e.message}。已执行 ${state.step} 步${changed.length ? `，已变更文件：${changed.join('、')}` : ''}。可凭检查点续跑。`;
      if (e.reason.startsWith('budget_')) {
        await state.emit('budget', e.message, { step: state.step, tokensUsed: state.tokensUsed, budget, stoppedReason: e.reason });
      } else if (e.reason !== 'cancelled') {
        await state.emit('error', e.message, { stoppedReason: e.reason });
      }
    } else {
      stoppedReason = 'error';
      reply = `Agent 运行出错：${redact(String(e.message || e), state.secrets).slice(0, 500)}。已执行 ${state.step} 步，可凭检查点续跑。`;
      await state.emit('error', reply, { stoppedReason });
    }
  }

  // 汇总结果（失败也回传已完成部分）
  let code = '';
  let files = [];
  let filesTruncated = false;
  let changedFiles = [];
  let diff = '';
  try {
    await state.refreshSnapshot();
    const collected = await collectCodeAndFiles(state);
    code = collected.code;
    files = collected.files;
    filesTruncated = collected.filesTruncated;
    changedFiles = await buildChangedFiles(state);
    diff = await buildDiff(state);
  } catch (e) {
    await state.emit('error', `结果汇总部分失败：${redact(String(e.message || e), state.secrets).slice(0, 200)}`, {});
  }
  await saveCheckpoint(state, true);

  const result = {
    ok,
    reply,
    code,
    files,
    ...(filesTruncated ? { filesTruncated: true } : {}),
    diff,
    changedFiles,
    todos: state.todos,
    steps: state.step,
    tokensUsed: state.tokensUsed,
    protocol: effectiveProtocol(state),
    ...(state.previewUrl ? { previewUrl: state.previewUrl } : {}),
    ...(state.lastAcceptance || state.previewTests ? { tests: state.lastAcceptance || state.previewTests } : {}),
    ...(state.approvals.length ? { approvals: state.approvals } : {}),
    ...(stoppedReason ? { stoppedReason } : {}),
  };
  await state.emit('done', ok ? `任务完成（${state.step} 步，协议 ${result.protocol}）` : `任务停止：${stoppedReason || '未完成'}（${state.step} 步）`, {
    ok, stoppedReason, steps: state.step, tokensUsed: state.tokensUsed, protocol: result.protocol,
    changedFiles: changedFiles.map((f) => f.path), previewUrl: state.previewUrl || undefined,
  });
  return result;
}
