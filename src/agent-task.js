/**
 * Agent V1 后端任务协议 v2 —— 纯逻辑层（无网络 / 无 KV 直接访问，便于单测）
 *
 * 契约（与 agent-core / agent-runner 对齐）：
 * - AGENT_CORE_VERSION = '1.2.0'，runner 任务 payload 含
 *   mode:'agent', protocol:2, minRunnerVersion:'1.0.0',
 *   project:{id,name,workerName,code,files,repo}, userMessage, requirementCard,
 *   settings, cf, budget, permissions, checkpoint
 * - result payload 可含 agent:{todos,steps,tokensUsed,diff,changedFiles},
 *   files, code, previewUrl, tests, reply, error
 */

export const AGENT_PROTOCOL = 2;
export const AGENT_CORE_VERSION = '1.2.0';
export const MIN_RUNNER_VERSION = '1.0.0';

/** 默认预算：40 步 / 30 分钟 / 25 万 token（设置可改；maxTokens=0 表示显式不限） */
export const DEFAULT_AGENT_BUDGET = { maxSteps: 40, maxDurationMs: 30 * 60 * 1000, maxTokens: 250000 };

/** 默认权限：可改代码 + 自动预览；正式部署必须人工确认 */
export const DEFAULT_AGENT_PERMISSIONS = { editCode: true, autoPreview: true, productionDeploy: 'confirm' };

export const ACTIVE_AGENT_STATUSES = ['queued', 'running', 'waiting_input', 'waiting_approval', 'paused', 'cancelling'];
export const TERMINAL_AGENT_STATUSES = ['done', 'failed', 'cancelled', 'stopped'];

/** 心跳超时判定：已拉取任务 3 分钟无心跳视为 stalled；未拉取（排队中）放宽到 15 分钟 */
export const STALLED_HEARTBEAT_MS = 3 * 60 * 1000;
export const STALLED_QUEUED_MS = 15 * 60 * 1000;

export const MAX_STORED_EVENTS = 500;
export const MAX_EVENT_BATCH = 100;
export const MAX_CHECKPOINT_BYTES = 512 * 1024;

// ============ KV 写节流（免费版 1000 写/日） ============
// 心跳落盘间隔：stalled 阈值 3 分钟，60 秒落盘一次足够判死，中间心跳只读指令不写 KV。
export const HEARTBEAT_PERSIST_MS = 60 * 1000;
// 检查点落盘节流：20 秒内且步数推进 <3 的重复检查点跳过（runner 侧另有降频，终态强制写）。
export const CHECKPOINT_PERSIST_MS = 20 * 1000;

/**
 * 心跳是否需要落盘：状态/阶段/待答复发生变化，或距上次落盘心跳已超间隔。
 * usage/note/todos 的变化不触发落盘（事件通道负责持久化它们）。
 */
export function shouldPersistHeartbeat(before, after, now = Date.now()) {
  if (!before || !after) return true;
  if (before.status !== after.status || before.stage !== after.stage) return true;
  const pendingKey = (t) => JSON.stringify([t.pendingQuestion || null, t.pendingApproval || null]);
  if (pendingKey(before) !== pendingKey(after)) return true;
  const last = before.heartbeatAt || before.fetchedAt || before.createdAt || 0;
  return !last || now - last >= HEARTBEAT_PERSIST_MS;
}

/** 检查点是否需要落盘：首个、步数推进 >=3、距上次 >=20 秒，或任务处于等待/暂停态。 */
export function shouldPersistCheckpoint(task, checkpoint, now = Date.now()) {
  if (!task || !task.checkpoint || !task.checkpointAt) return true;
  if (['waiting_input', 'waiting_approval', 'paused', 'cancelling'].includes(task.status)) return true;
  const prevStep = Number(task.checkpoint.step) || 0;
  const nextStep = Number(checkpoint && checkpoint.step) || 0;
  if (nextStep - prevStep >= 3) return true;
  return now - task.checkpointAt >= CHECKPOINT_PERSIST_MS;
}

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
 * defaults 为 settings.agentBudget（已归一化或原始均可）。maxTokens=0 表示显式不限，缺失默认 250000。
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
  // token 语义：正数=上限，0=显式不限；缺失/null（旧设置）=默认 25 万。
  // 这样旧的「不限」隐式值会迁移到新默认，而用户显式设 0 关闭可持久保留。
  let maxTokens = DEFAULT_AGENT_BUDGET.maxTokens;
  const defaultTokens = defaults && typeof defaults === 'object'
    ? (defaults.maxTokens !== undefined ? defaults.maxTokens : defaults.tokenBudget)
    : undefined;
  if (defaultTokens === 0 || defaultTokens === '0') maxTokens = 0;
  else if (Number(defaultTokens) > 0) maxTokens = Math.round(Number(defaultTokens));
  if ('maxTokens' in src || 'tokenBudget' in src) {
    const rawTokens = src.maxTokens !== undefined ? src.maxTokens : src.tokenBudget;
    if (rawTokens === '') maxTokens = DEFAULT_AGENT_BUDGET.maxTokens; // 留空 = 默认 25 万
    else {
      const n = Number(rawTokens);
      maxTokens = Number.isFinite(n) && n > 0 ? Math.round(n) : 0; // 显式 null/0 = 不限
    }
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

/**
 * 归一化 runner 事件。旧版 agent-core 把业务字段放在 detail 里：
 * {seq,ts,type,summary,detail:{todos,usage,name,commandId,...}}；
 * 后端此前只读顶层字段，导致 usage/todos/note/tool 全部丢失。
 * 这里统一展开 detail（顶层优先），并补 tool/commandId/usage/note。
 */
export function normalizeAgentEvent(raw) {
  if (!raw || typeof raw !== 'object') return { type: 'event' };
  const detail = raw.detail && typeof raw.detail === 'object' && !Array.isArray(raw.detail) ? raw.detail : {};
  const ev = { ...detail, ...raw, detail: raw.detail };
  ev.type = String(raw.type || detail.type || 'event').slice(0, 60);
  ev.summary = String(raw.summary || raw.note || raw.message || detail.summary || detail.note || detail.message || '').slice(0, 1000);
  ev.note = String(raw.note || raw.message || raw.summary || detail.note || detail.message || detail.summary || '').slice(0, 1000);
  const tool = raw.tool || raw.name || detail.tool || detail.name || '';
  if (tool) ev.tool = String(tool).slice(0, 80);
  const commandId = raw.commandId || detail.commandId || '';
  if (commandId) ev.commandId = String(commandId);
  const usage = raw.usage || detail.usage || null;
  const steps = Number(raw.steps != null ? raw.steps : raw.step != null ? raw.step : detail.steps != null ? detail.steps : detail.step);
  const tokensUsed = Number(raw.tokensUsed != null ? raw.tokensUsed : detail.tokensUsed);
  if (usage || Number.isFinite(steps) || Number.isFinite(tokensUsed)) {
    ev.usage = {
      ...(usage && typeof usage === 'object' ? usage : {}),
      ...(Number.isFinite(steps) ? { steps } : {}),
      ...(Number.isFinite(tokensUsed) ? { tokensUsed } : {}),
    };
    if (Number.isFinite(steps)) ev.steps = steps;
    if (Number.isFinite(tokensUsed)) ev.tokensUsed = tokensUsed;
  }
  if (!Array.isArray(ev.todos) && Array.isArray(detail.todos)) ev.todos = detail.todos;
  if (ev.pendingQuestion === undefined && detail.pendingQuestion !== undefined) ev.pendingQuestion = detail.pendingQuestion;
  if (ev.pendingApproval === undefined && detail.pendingApproval !== undefined) ev.pendingApproval = detail.pendingApproval;
  if (!ev.questionId && detail.questionId) ev.questionId = detail.questionId;
  if (!ev.approvalId && detail.approvalId) ev.approvalId = detail.approvalId;
  if (!ev.stoppedReason && detail.stoppedReason) ev.stoppedReason = detail.stoppedReason;
  return ev;
}

function todoKey(t) {
  return String((t && (t.id || t.title || t.text || t.name)) || '').trim().toLowerCase();
}

/**
 * 合并 todo：模型常只回传单项更新，不能把完整清单覆盖成 1 项。
 * - incoming 为完整新清单（>=2 项且含新标题）时以 incoming 为准，但保留同标题旧 id；
 * - incoming 是子集/单项时合并进现有清单，未提及项保留。
 */
export function mergeTodos(existing, incoming) {
  const clean = (list) => (Array.isArray(list) ? list : []).slice(0, 100)
    .filter((t) => t && typeof t === 'object' && (t.title || t.text || t.name))
    .map((t) => ({
      id: t.id ? String(t.id) : '',
      title: String(t.title || t.text || t.name).slice(0, 300),
      status: String(t.status || 'pending'),
    }));
  const oldList = clean(existing);
  const newList = clean(incoming);
  const withIds = (list) => list.map((t, i) => ({ ...t, id: t.id || `todo-${i + 1}` }));
  if (!newList.length) return withIds(oldList);
  if (!oldList.length) return withIds(newList);
  const oldByTitle = new Map(oldList.map((t) => [String(t.title).trim().toLowerCase(), t]));
  const oldById = new Map(oldList.filter((t) => t.id).map((t) => [String(t.id).toLowerCase(), t]));
  const findOld = (t) => oldByTitle.get(String(t.title).trim().toLowerCase()) || (t.id ? oldById.get(String(t.id).toLowerCase()) : null);
  const matched = newList.filter((t) => findOld(t)).length;
  const looksLikeFullReplacement = newList.length >= 2 && matched < newList.length;
  if (looksLikeFullReplacement) {
    return withIds(newList.map((t) => {
      const old = findOld(t);
      return old && old.id ? { ...t, id: old.id } : t;
    }));
  }
  const out = withIds(oldList);
  for (const t of newList) {
    const idx = out.findIndex((x) => String(x.title).trim().toLowerCase() === String(t.title).trim().toLowerCase()
      || (t.id && String(x.id).toLowerCase() === String(t.id).toLowerCase()));
    if (idx >= 0) out[idx] = { ...out[idx], title: t.title, status: t.status };
    else out.push({ ...t, id: t.id || `todo-${out.length + 1}` });
  }
  return out.slice(0, 100);
}

/** 预算/验收等停机原因分类：stopped 不是 done，也不是普通 failed */
export function classifyStoppedReason(reason) {
  const r = String(reason || '');
  if (!r) return '';
  if (r === 'cancelled') return 'cancelled';
  if (/^budget_/.test(r) || r === 'acceptance_failed') return 'stopped';
  return 'failed';
}

export function resolveAgentFinalStatus(payload, task) {
  const p = payload || {};
  const agent = p.agent && typeof p.agent === 'object' ? p.agent : {};
  const reason = String(p.stoppedReason || agent.stoppedReason || '').trim();
  const error = String(p.error || '').trim();
  if (p.cancelled === true || error === 'cancelled' || reason === 'cancelled'
    || (task && task.status === 'cancelling' && /cancel/i.test(error))) return 'cancelled';
  if (reason) return classifyStoppedReason(reason);
  // 旧 runner 把 stoppedReason 放进 deployError
  const deployError = String(p.deployError || '').trim();
  if (/^(budget_|acceptance_failed)/.test(deployError)) return 'stopped';
  if (error) return 'failed';
  return 'done';
}

/** 把单个事件的副作用应用到任务（stage/todos/pending/usage/diff 等） */
export function applyEventToTask(task, rawEv) {
  const ev = normalizeAgentEvent(rawEv);
  const type = String(ev.type || '').toLowerCase();
  if (ev.stage) task.stage = String(ev.stage).slice(0, 60);
  if (ev.note) task.note = String(ev.note).slice(0, 500);
  if (Array.isArray(ev.todos)) task.todos = mergeTodos(task.todos, sanitizeDeep(ev.todos.slice(0, 100)));
  mergeUsage(task, ev.usage);
  mergeUsage(task, ev);
  if (ev.diff != null) task.diff = sanitizeDeep(ev.diff, 0, 20000);
  if (Array.isArray(ev.changedFiles)) task.changedFiles = ev.changedFiles.map(String).slice(0, 200);
  if (ev.previewUrl) task.previewUrl = String(ev.previewUrl);
  if (ev.tests != null) task.tests = sanitizeDeep(ev.tests);
  if (ev.stoppedReason) task.stoppedReason = String(ev.stoppedReason).slice(0, 80);

  const terminal = TERMINAL_AGENT_STATUSES.includes(task.status);
  const cancelling = task.status === 'cancelling';
  if (terminal) return ev;

  const detail = ev.detail && typeof ev.detail === 'object' ? ev.detail : {};
  const answered = detail.answer !== undefined || ev.answer !== undefined || detail.status === 'answered';
  const approvalDecided = detail.approved !== undefined || ev.approved !== undefined
    || ['approved', 'rejected'].includes(String(detail.status || ev.status || ''));

  if (type === 'budget' || /^budget_/.test(String(ev.stoppedReason || ''))) {
    task.status = 'stopped';
    task.stage = 'stopped';
    task.stoppedReason = String(ev.stoppedReason || 'budget').slice(0, 80);
    task.note = ev.note || '预算超限，任务已停止（可凭检查点续跑）';
  } else if (type === 'done' && (detail.ok === false || ev.ok === false || ev.stoppedReason)) {
    const cls = classifyStoppedReason(ev.stoppedReason || 'error');
    task.status = cls || 'stopped';
    task.stage = task.status;
    task.note = ev.note || (task.status === 'stopped' ? '任务已停止（可凭检查点续跑）' : task.note);
  } else if (answered && ['question', 'ask', 'waiting_input', 'need_input'].includes(type)) {
    task.pendingQuestion = null;
    if (!cancelling) { task.status = 'running'; task.stage = 'running'; }
  } else if (approvalDecided && ['approval', 'waiting_approval', 'approve_request', 'need_approval'].includes(type)) {
    task.pendingApproval = null;
    if (!cancelling) { task.status = 'running'; task.stage = 'running'; }
  } else if (ev.pendingQuestion || ['question', 'ask', 'waiting_input', 'need_input'].includes(type)) {
    if (ev.pendingQuestion || ev.questionId || ev.question || detail.question) {
      task.pendingQuestion = normalizePendingQuestion(ev.pendingQuestion || { ...detail, ...ev });
    }
    if (!cancelling) task.status = 'waiting_input';
    task.stage = 'waiting_input';
  } else if (ev.pendingApproval || ['approval', 'waiting_approval', 'approve_request', 'need_approval'].includes(type)) {
    if (ev.pendingApproval || ev.approvalId || ev.action || detail.action) {
      task.pendingApproval = normalizePendingApproval(ev.pendingApproval || { ...detail, ...ev });
    }
    if (!cancelling) task.status = 'waiting_approval';
    task.stage = 'waiting_approval';
  } else if (type === 'pause' || type === 'paused') {
    if (!cancelling) { task.status = 'paused'; task.stage = 'paused'; }
  } else if (['resume', 'resumed', 'running', 'started', 'steer', 'command_ack'].includes(type)) {
    if (!cancelling && task.status !== 'paused') { task.status = 'running'; task.stage = 'running'; }
    else if (type === 'resume' || type === 'resumed') { task.status = 'running'; task.stage = 'running'; }
  } else if (['tool', 'tool_result', 'plan', 'todo', 'test', 'file_change', 'checkpoint', 'heartbeat', 'progress'].includes(type)) {
    if (!cancelling && ['queued', 'waiting_input', 'waiting_approval'].includes(task.status) && !task.pendingQuestion && !task.pendingApproval) {
      task.status = 'running';
      task.stage = 'running';
    }
  }
  if (ev.pendingQuestion === null) task.pendingQuestion = null;
  if (ev.pendingApproval === null) task.pendingApproval = null;
  return ev;
}

/**
 * 批量事件落库：seq 去重、单批上限、存储上限。
 * 返回 ackCommandIds：事件带 commandId 即表示 runner/core 已采纳该指令。
 * @returns {{accepted:number, duplicates:number, ackCommandIds:string[]}}
 */
export function mergeEvents(task, incoming) {
  const list = (Array.isArray(incoming) ? incoming : [incoming]).filter((e) => e && typeof e === 'object').slice(0, MAX_EVENT_BATCH);
  task.events = Array.isArray(task.events) ? task.events : [];
  const seen = new Set(Array.isArray(task.seenSeqs) ? task.seenSeqs : []);
  for (const e of task.events) if (e && e.seq != null) seen.add(e.seq);
  let accepted = 0;
  let duplicates = 0;
  const ackCommandIds = [];
  for (const raw of list) {
    const normalized = normalizeAgentEvent(raw);
    if (normalized.commandId) ackCommandIds.push(normalized.commandId);
    if (raw.seq != null && seen.has(raw.seq)) { duplicates++; continue; }
    if (raw.seq != null) seen.add(raw.seq);
    const ev = sanitizeDeep({ ...normalized, receivedAt: Date.now() });
    if (raw.diff != null) ev.diff = sanitizeDeep(raw.diff, 0, 20000);
    const stored = JSON.stringify(ev).length > 32768
      ? {
          seq: ev.seq, ts: ev.ts, type: ev.type, stage: ev.stage, summary: ev.summary, note: ev.note,
          tool: ev.tool, commandId: ev.commandId, usage: ev.usage, todos: ev.todos,
          receivedAt: ev.receivedAt, truncated: true,
        }
      : ev;
    task.events.push(stored);
    applyEventToTask(task, ev);
    accepted++;
  }
  if (task.events.length > MAX_STORED_EVENTS) task.events = task.events.slice(-MAX_STORED_EVENTS);
  task.seenSeqs = [...seen].slice(-1000);
  task.heartbeatAt = Date.now();
  task.updatedAt = Date.now();
  return { accepted, duplicates, ackCommandIds: [...new Set(ackCommandIds)] };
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
export function publicAgentTask(task, now = Date.now(), commands = null) {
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
    canResume: (stalled || task.status === 'failed' || task.status === 'stopped') && !!task.checkpoint,
    executor: task.executor || '',
    requestedExecutor: task.requestedExecutor || 'auto',
    stage: task.stage || task.status,
    note: task.note || (task.status === 'stopped' ? '任务已停止（可凭检查点续跑）' : task.status === 'done' ? '任务已完成' : task.status === 'failed' ? '任务失败' : ''),
    stoppedReason: task.stoppedReason || '',
    userMessage: task.userMessage || '',
    requirementCard: task.requirementCard || null,
    todos: Array.isArray(task.todos) ? task.todos : [],
    events: Array.isArray(task.events)
      ? task.events.slice(-50).map((e) => { const { diff, ...rest } = normalizeAgentEvent(e || {}); return rest; })
      : [],
    commands: Array.isArray(commands)
      ? commands.slice(-20).map((c) => ({
          id: c.id, type: c.type, text: c.text ? String(c.text).slice(0, 500) : '',
          state: c.state || 'queued', createdAt: c.createdAt || null,
          deliveredAt: c.deliveredAt || null, ackedAt: c.ackedAt || null,
        }))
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
