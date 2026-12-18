/**
 * Agent V1 后端任务协议 v2 —— 纯逻辑层（无网络 / 无 KV 直接访问，便于单测）
 *
 * 契约（与 agent-core / agent-runner 对齐）：
 * - AGENT_CORE_VERSION = '1.0.0'，runner 任务 payload 含
 *   mode:'agent', protocol:2, minRunnerVersion:'1.0.0',
 *   project:{id,name,workerName,code,files,repo}, userMessage, requirementCard,
 *   settings, cf, budget, permissions, checkpoint
 * - result payload 可含 agent:{todos,steps,tokensUsed,diff,changedFiles},
 *   files, code, previewUrl, tests, reply, error
 */

export const AGENT_PROTOCOL = 2;
export const AGENT_CORE_VERSION = '1.0.0';
export const MIN_RUNNER_VERSION = '1.0.0';

/** 默认预算：40 步 / 30 分钟 / token 不限（可配） */
export const DEFAULT_AGENT_BUDGET = { maxSteps: 40, maxDurationMs: 30 * 60 * 1000, maxTokens: null };

/** 默认权限：可改代码 + 自动预览；正式部署必须人工确认 */
export const DEFAULT_AGENT_PERMISSIONS = { editCode: true, autoPreview: true, productionDeploy: 'confirm' };

export const ACTIVE_AGENT_STATUSES = ['queued', 'running', 'waiting_input', 'waiting_approval', 'paused', 'cancelling'];
export const TERMINAL_AGENT_STATUSES = ['done', 'failed', 'cancelled'];

/** 心跳超时判定：已拉取任务 3 分钟无心跳视为 stalled；未拉取（排队中）放宽到 15 分钟 */
export const STALLED_HEARTBEAT_MS = 3 * 60 * 1000;
export const STALLED_QUEUED_MS = 15 * 60 * 1000;

export const MAX_STORED_EVENTS = 500;
export const MAX_EVENT_BATCH = 100;
export const MAX_CHECKPOINT_BYTES = 512 * 1024;

// ============ 版本比较 ============

/** 解析 semver-ish 版本号为数字数组；无法解析返回 null */
export function parseVersion(v) {
  const m = String(v || '').trim().replace(/^v/i, '').match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return null;
  return [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0];
}

/** a < b 返回 true；任一无法解析返回 false（未知版本不拦截） */
export function versionLt(a, b) {
  const pa = parseVersion(a);
  const pb = parseVersion(b);
  if (!pa || !pb) return false;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i];
  }
  return false;
}

// ============ 预算 / 权限归一化 ============

function clampInt(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/**
 * 归一化预算：input 可为 {maxSteps, maxDurationMs|maxMinutes, maxTokens|tokenBudget}
 * defaults 为 settings.agentBudget（已归一化或原始均可）。maxTokens=null 表示不限。
 */
export function normalizeBudget(input, defaults) {
  const d = { ...DEFAULT_AGENT_BUDGET, ...(defaults || {}) };
  if (d.maxDurationMs == null && d.maxMs != null) d.maxDurationMs = d.maxMs;
  const src = input && typeof input === 'object' ? input : {};
  const durationMs = src.maxDurationMs != null
    ? src.maxDurationMs
    : src.maxMs != null
      ? src.maxMs
    : src.maxMinutes != null
      ? Number(src.maxMinutes) * 60 * 1000
      : d.maxDurationMs;
  let maxTokens = d.maxTokens != null ? d.maxTokens : null;
  if ('maxTokens' in src || 'tokenBudget' in src) {
    const rawTokens = src.maxTokens !== undefined ? src.maxTokens : src.tokenBudget;
    const n = Number(rawTokens);
    maxTokens = Number.isFinite(n) && n > 0 ? Math.round(n) : null; // 显式 null/0 = 不限
  }
  return {
    maxSteps: clampInt(src.maxSteps != null ? src.maxSteps : d.maxSteps, 1, 500, DEFAULT_AGENT_BUDGET.maxSteps),
    maxDurationMs: clampInt(durationMs, 60 * 1000, 4 * 60 * 60 * 1000, DEFAULT_AGENT_BUDGET.maxDurationMs),
    maxMs: clampInt(durationMs, 60 * 1000, 4 * 60 * 60 * 1000, DEFAULT_AGENT_BUDGET.maxDurationMs),
    maxTokens,
  };
}

/** 权限只允许收紧：productionDeploy 永远 'confirm'，editCode 永远 true */
export function normalizePermissions(input) {
  const src = input && typeof input === 'object' ? input : {};
  return {
    editCode: true,
    autoPreview: src.autoPreview !== false,
    productionDeploy: 'confirm',
  };
}

// ============ 执行器选择 / 版本握手 ============

export function executorConfigured(settings, executor) {
  if (!settings) return false;
  if (executor === 'github') return settings.ghEnabled !== false && !!(settings.ghRepo && settings.ghToken);
  if (executor === 'cnb') return !!(settings.cnbRepo && settings.cnbToken);
  return false;
}

export function isRepoProject(project) {
  const repo = project && project.repo;
  if (!repo) return false;
  if (typeof repo === 'string') return !!repo.trim();
  return !!(repo.url || repo.fullName || repo.name || repo.owner);
}

/**
 * 规划派发候选顺序：
 * - 手动指定 github/cnb：只用该执行器（不切换），未配置返回 error
 * - auto：repo 项目优先 github；普通项目优先 settings.executor，其次任一已配置者；
 *   另一已配置执行器作为触发失败时的自动切换候选
 * 版本握手：executorHealth[ex].runnerVersion 已知且 < MIN_RUNNER_VERSION 的候选被拦截（blocked），
 * 未知版本允许派发（任务带 minRunnerVersion，旧 runner 结果无 agent 字段时标记 degraded）。
 * @returns {{requested:string, candidates:string[], blocked:Array<{executor,runnerVersion}>, error?:{status,code,message}}}
 */
export function planDispatch(settings, project, requestedRaw) {
  const requested = ['github', 'cnb'].includes(requestedRaw) ? requestedRaw : 'auto';
  const health = (settings && settings.executorHealth) || {};
  const blockedOf = (ex) => {
    const v = health[ex] && health[ex].runnerVersion;
    return v && versionLt(v, MIN_RUNNER_VERSION) ? { executor: ex, runnerVersion: String(v) } : null;
  };

  let order;
  if (requested !== 'auto') {
    if (!executorConfigured(settings, requested)) {
      return {
        requested, order: [requested], candidates: [], blocked: [],
        error: { status: 400, code: 'EXECUTOR_NOT_CONFIGURED', message: `执行器 ${requested} 未配置完整（设置 → ④ 后台执行器），无法派发 Agent 任务` },
      };
    }
    order = [requested];
  } else {
    const preferred = isRepoProject(project)
      ? 'github'
      : ['github', 'cnb'].includes(settings && settings.executor)
        ? settings.executor
        : 'github';
    order = [preferred, preferred === 'github' ? 'cnb' : 'github'].filter((ex) => executorConfigured(settings, ex));
    if (!order.length) {
      return {
        requested, order: [requested], candidates: [], blocked: [],
        error: { status: 400, code: 'EXECUTOR_NOT_CONFIGURED', message: '尚未配置后台执行器（设置 → ④ 后台执行器：GitHub Actions / CNB），无法派发 Agent 任务' },
      };
    }
  }

  const blocked = [];
  const candidates = [];
  for (const ex of order) {
    const b = blockedOf(ex);
    if (b) blocked.push(b);
    else candidates.push(ex);
  }
  if (!candidates.length) {
    const detail = blocked.map((b) => `${b.executor} runner 版本 ${b.runnerVersion} 过旧`).join('；');
    return {
      requested, order, candidates, blocked,
      error: {
        status: 409, code: 'RUNNER_VERSION_TOO_OLD',
        message: `${detail}，Agent 协议 v2 需要 runner ≥ ${MIN_RUNNER_VERSION}。请先把最新 agent-runner / agent-core 同步到执行器仓库（GitHub 仓库或 CNB 仓库）后再试，本次未派发。`,
      },
    };
  }
  return { requested, order, candidates, blocked };
}

// ============ 令牌 / 签名 ============

export function makeTaskToken() {
  return crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
}

/** 常量时间字符串比较（长度不同直接 false） */
export function timingSafeEqualStr(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  return diff === 0;
}

/**
 * 任务令牌提取：请求头优先（x-task-token / Authorization Bearer），
 * 其次 query ?token=、body.token（旧 runner 兼容）。
 */
export function extractTaskToken(request, url, body) {
  const headerToken = request.headers.get('x-task-token');
  if (headerToken) return headerToken.trim();
  const auth = request.headers.get('Authorization') || '';
  if (/^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, '').trim();
  const q = url && url.searchParams.get('token');
  if (q) return q;
  if (body && body.token) return String(body.token);
  return '';
}

/** runner 版本：请求头 x-runner-version 优先，其次 query / body */
export function extractRunnerVersion(request, url, body) {
  return (
    request.headers.get('x-runner-version') ||
    (url && url.searchParams.get('runnerVersion')) ||
    (body && (body.runnerVersion || body.runner_version)) ||
    ''
  ).toString().trim();
}

/** 校验回调签名：HMAC-SHA256(taskToken, rawBody) 的 hex，与 x-task-signature 比较 */
export async function verifyTaskSignature(taskToken, rawBody, signature) {
  if (!taskToken || !signature) return false;
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', enc.encode(taskToken), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(rawBody || ''));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return timingSafeEqualStr(hex, String(signature).trim().toLowerCase());
}

// ============ 脱敏 / 截断 ============

const SECRET_KEY_RE = /(^|_)(token|secret|password|passwd)$|api[_-]?key|access[_-]?token|task[_-]?token|authorization/i;

/** 递归截断字符串、剔除疑似密钥字段（tokensUsed 等用量字段保留） */
export function sanitizeDeep(value, depth = 0, maxStr = 4000) {
  if (depth > 6) return undefined;
  if (typeof value === 'string') return value.length > maxStr ? value.slice(0, maxStr) + '…' : value;
  if (Array.isArray(value)) return value.slice(0, 200).map((v) => sanitizeDeep(v, depth + 1, maxStr));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k !== 'tokensUsed' && k !== 'maxTokens' && SECRET_KEY_RE.test(k)) continue;
      const sv = sanitizeDeep(v, depth + 1, maxStr);
      if (sv !== undefined) out[k] = sv;
    }
    return out;
  }
  return value;
}

// ============ 事件合并 ============

function normalizePendingQuestion(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return sanitizeDeep({
    ...raw,
    id: raw.id || raw.questionId || '',
    questionId: raw.questionId || raw.id || '',
    question: String(raw.question || raw.text || raw.prompt || ''),
    text: String(raw.text || raw.question || raw.prompt || ''),
    options: Array.isArray(raw.options) ? raw.options.slice(0, 10) : undefined,
    createdAt: raw.createdAt || Date.now(),
  });
}

function normalizePendingApproval(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return sanitizeDeep({
    ...raw,
    id: raw.id || raw.approvalId || '',
    approvalId: raw.approvalId || raw.id || '',
    action: String(raw.action || raw.kind || ''),
    summary: String(raw.summary || raw.text || raw.description || ''),
    text: String(raw.text || raw.summary || raw.description || ''),
    createdAt: raw.createdAt || Date.now(),
  });
}

function mergeUsage(task, src) {
  if (!src || typeof src !== 'object') return;
  task.usage = task.usage || { steps: 0, tokensUsed: 0 };
  const steps = Number(src.steps != null ? src.steps : src.step);
  const tokens = Number(src.tokensUsed != null ? src.tokensUsed : src.tokens);
  if (Number.isFinite(steps) && steps > (task.usage.steps || 0)) task.usage.steps = steps;
  if (Number.isFinite(tokens) && tokens > (task.usage.tokensUsed || 0)) task.usage.tokensUsed = tokens;
}

/** 把单个事件的副作用应用到任务（stage/todos/pending/usage/diff 等） */
export function applyEventToTask(task, ev) {
  const type = String(ev.type || '').toLowerCase();
  if (ev.stage) task.stage = String(ev.stage).slice(0, 60);
  if (ev.note || ev.message) task.note = String(ev.note || ev.message).slice(0, 500);
  if (Array.isArray(ev.todos)) task.todos = sanitizeDeep(ev.todos.slice(0, 100));
  mergeUsage(task, ev.usage);
  mergeUsage(task, ev);
  if (ev.diff != null) task.diff = sanitizeDeep(ev.diff, 0, 20000);
  if (Array.isArray(ev.changedFiles)) task.changedFiles = ev.changedFiles.map(String).slice(0, 200);
  if (ev.previewUrl) task.previewUrl = String(ev.previewUrl);
  if (ev.tests != null) task.tests = sanitizeDeep(ev.tests);

  const terminal = TERMINAL_AGENT_STATUSES.includes(task.status);
  const cancelling = task.status === 'cancelling';
  if (terminal) return;

  if (ev.pendingQuestion || ['question', 'ask', 'waiting_input', 'need_input'].includes(type)) {
    if (ev.pendingQuestion || ev.questionId || ev.question || ev.text) {
      task.pendingQuestion = normalizePendingQuestion(ev.pendingQuestion || ev);
    }
    if (!cancelling) task.status = 'waiting_input';
    task.stage = task.stage || 'waiting_input';
  } else if (ev.pendingApproval || ['approval', 'waiting_approval', 'approve_request', 'need_approval'].includes(type)) {
    if (ev.pendingApproval || ev.approvalId || ev.action || ev.summary) {
      task.pendingApproval = normalizePendingApproval(ev.pendingApproval || ev);
    }
    if (!cancelling) task.status = 'waiting_approval';
    task.stage = task.stage || 'waiting_approval';
  } else if (type === 'paused') {
    if (!cancelling) task.status = 'paused';
  } else if (['resumed', 'running', 'started'].includes(type)) {
    if (!cancelling) task.status = 'running';
    if (type === 'resumed') { task.pendingQuestion = task.pendingQuestion || null; }
  }
  if (ev.pendingQuestion === null) task.pendingQuestion = null;
  if (ev.pendingApproval === null) task.pendingApproval = null;
}

/**
 * 批量事件落库：seq 去重（seenSeqs 持久化，截断保留最近 1000 个）、
 * 单批上限 MAX_EVENT_BATCH、存储上限 MAX_STORED_EVENTS（保留尾部）。
 * @returns {{accepted:number, duplicates:number}}
 */
export function mergeEvents(task, incoming) {
  const list = (Array.isArray(incoming) ? incoming : [incoming]).filter((e) => e && typeof e === 'object').slice(0, MAX_EVENT_BATCH);
  task.events = Array.isArray(task.events) ? task.events : [];
  const seen = new Set(Array.isArray(task.seenSeqs) ? task.seenSeqs : []);
  for (const e of task.events) if (e && e.seq != null) seen.add(e.seq);
  let accepted = 0;
  let duplicates = 0;
  for (const raw of list) {
    if (raw.seq != null && seen.has(raw.seq)) { duplicates++; continue; }
    if (raw.seq != null) seen.add(raw.seq);
    const ev = sanitizeDeep({ ...raw, type: String(raw.type || 'event').slice(0, 60), receivedAt: Date.now() });
    if (raw.diff != null) ev.diff = sanitizeDeep(raw.diff, 0, 20000);
    const stored = JSON.stringify(ev).length > 32768
      ? { seq: ev.seq, type: ev.type, stage: ev.stage, note: '（事件过大，已截断存储）', receivedAt: ev.receivedAt, truncated: true }
      : ev;
    task.events.push(stored);
    applyEventToTask(task, ev);
    accepted++;
  }
  if (task.events.length > MAX_STORED_EVENTS) task.events = task.events.slice(-MAX_STORED_EVENTS);
  task.seenSeqs = [...seen].slice(-1000);
  task.heartbeatAt = Date.now();
  task.updatedAt = Date.now();
  return { accepted, duplicates };
}

// ============ stalled / 公开视图 ============

export function isStalled(task, now = Date.now()) {
  if (!task || !ACTIVE_AGENT_STATUSES.includes(task.status)) return false;
  const ref = task.heartbeatAt || task.fetchedAt || task.dispatchedAt || task.createdAt || 0;
  if (!ref) return false;
  const limit = task.fetchedAt ? STALLED_HEARTBEAT_MS : STALLED_QUEUED_MS;
  return now - ref > limit;
}

/** Agent 任务公开视图：绝不含 token / 模型 Key / CF 凭据 */
export function publicAgentTask(task, now = Date.now()) {
  if (!task) return null;
  const stalled = isStalled(task, now);
  const usage = task.usage || { steps: 0, tokensUsed: 0 };
  return {
    id: task.id,
    projectId: task.projectId,
    mode: 'agent',
    protocol: task.protocol || AGENT_PROTOCOL,
    minRunnerVersion: task.minRunnerVersion || MIN_RUNNER_VERSION,
    status: stalled ? 'stalled' : task.status,
    rawStatus: task.status,
    stalled,
    canResume: (stalled || task.status === 'failed') && !!task.checkpoint,
    executor: task.executor || '',
    requestedExecutor: task.requestedExecutor || 'auto',
    stage: task.stage || task.status,
    note: task.note || '',
    userMessage: task.userMessage || '',
    requirementCard: task.requirementCard || null,
    todos: Array.isArray(task.todos) ? task.todos : [],
    events: Array.isArray(task.events)
      ? task.events.slice(-50).map((e) => { const { diff, ...rest } = e || {}; return rest; })
      : [],
    pendingQuestion: task.pendingQuestion || null,
    pendingApproval: task.pendingApproval || null,
    budget: task.budget || { ...DEFAULT_AGENT_BUDGET },
    permissions: task.permissions || { ...DEFAULT_AGENT_PERMISSIONS },
    usage: {
      steps: usage.steps || 0,
      tokensUsed: usage.tokensUsed || 0,
      startedAt: task.createdAt || null,
      elapsedMs: task.createdAt ? Math.max(0, (task.finishedAt || now) - task.createdAt) : 0,
    },
    heartbeatAt: task.heartbeatAt || null,
    fetchedAt: task.fetchedAt || null,
    runnerVersion: task.runnerVersion || '',
    degraded: !!task.degraded,
    hasCheckpoint: !!task.checkpoint,
    checkpointAt: task.checkpointAt || null,
    resumeCount: task.resumeCount || 0,
    diff: task.diff != null ? task.diff : null,
    changedFiles: Array.isArray(task.changedFiles) ? task.changedFiles : [],
    previewUrl: task.previewUrl || '',
    tests: task.tests || null,
    error: task.error || '',
    ghRunUrl: task.ghRunUrl || '',
    buildLogUrl: task.buildLogUrl || '',
    createdAt: task.createdAt || null,
    updatedAt: task.updatedAt || null,
    finishedAt: task.finishedAt || null,
    deadlineAt: task.deadlineAt || null,
  };
}

/** executorHealth 公开视图（只留版本/时间，剔除其它字段） */
export function publicExecutorHealth(health) {
  const out = {};
  for (const ex of ['github', 'cnb']) {
    const h = health && health[ex];
    out[ex] = h
      ? {
          runnerVersion: h.runnerVersion || '',
          lastSeenAt: h.lastSeenAt || null,
          lastTaskAt: h.lastTaskAt || null,
          versionOk: h.runnerVersion ? !versionLt(h.runnerVersion, MIN_RUNNER_VERSION) : null,
        }
      : { runnerVersion: '', lastSeenAt: null, lastTaskAt: null, versionOk: null };
  }
  return out;
}

/** modelCapability 公开视图 */
export function publicModelCapability(cap) {
  if (!cap || typeof cap !== 'object') return null;
  return {
    supportsTools: cap.supportsTools != null ? !!cap.supportsTools : null,
    toolCallReturned: !!cap.toolCallReturned,
    model: cap.model || '',
    apiType: cap.apiType || 'chat',
    checkedAt: cap.checkedAt || null,
    latencyMs: cap.latencyMs != null ? cap.latencyMs : null,
    error: cap.error || null,
  };
}

// ============ files 归一化 ============

/** files 可为 [{path,content}] 或 {path:content}；统一成数组，非法返回 null */
export function normalizeFiles(files) {
  if (!files) return null;
  let list = null;
  if (Array.isArray(files)) {
    list = files
      .filter((f) => f && typeof f === 'object' && f.path)
      .map((f) => ({ path: String(f.path).slice(0, 300), content: String(f.content != null ? f.content : '') }));
  } else if (typeof files === 'object') {
    list = Object.entries(files).map(([path, content]) => ({
      path: String(path).slice(0, 300),
      content: String(content != null && typeof content === 'object' ? content.content || '' : content || ''),
    }));
  }
  if (!list || !list.length) return null;
  return list.slice(0, 200);
}

/** 无 code 时从 files 的入口文件推导（仅 index.js / src/index.js） */
export function deriveCodeFromFiles(files) {
  if (!Array.isArray(files)) return null;
  const entry = files.find((f) => f.path === 'src/index.js') || files.find((f) => f.path === 'index.js');
  return entry && entry.content ? entry.content : null;
}
