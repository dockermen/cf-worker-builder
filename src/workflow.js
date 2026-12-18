/**
 * V1 工作流：需求卡 / 计划清单 / 预览命名 / 静态检查 / 自动测试清单 / 差异摘要
 * 纯函数为主，便于本地单测；网络测试通过注入 fetchImpl 完成。
 */
import { extractRoutes, detectProxyWorker } from './tools.js';

export const PLAN_STEPS = [
  { key: 'understand', label: '理解需求' },
  { key: 'generate', label: '生成代码' },
  { key: 'static', label: '静态检查' },
  { key: 'preview', label: '预览部署' },
  { key: 'test', label: '自动测试' },
  { key: 'confirm', label: '确认上线' },
];

export function makePlan(activeKey = 'understand') {
  const idx = PLAN_STEPS.findIndex((s) => s.key === activeKey);
  return PLAN_STEPS.map((s, i) => ({
    ...s,
    status: i < idx ? 'done' : i === idx ? 'running' : 'pending',
  }));
}

export function setPlanStep(plan, key, status) {
  const base = Array.isArray(plan) && plan.length ? plan : makePlan();
  return base.map((s) => (s.key === key ? { ...s, status } : s));
}

export function finishPlan(plan, ok = true) {
  const base = Array.isArray(plan) && plan.length ? plan : makePlan();
  return base.map((s) => {
    if (s.key === 'confirm') return { ...s, status: ok ? 'waiting' : 'pending' };
    if (s.status === 'running') return { ...s, status: ok ? 'done' : 'failed' };
    return s;
  });
}

function pickRoutesFromText(text) {
  const routes = new Set();
  const re = /(?:GET|POST|PUT|PATCH|DELETE)?\s*(\/[a-zA-Z0-9_\-./:]+)/g;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    const p = m[1].replace(/[，。；、）)]+$/, '');
    if (p.length > 1 && p.length <= 40 && !p.startsWith('//')) routes.add(p);
    if (routes.size >= 6) break;
  }
  return [...routes];
}

/** 从用户输入与项目状态推导结构化需求卡；不确定项明确标「待确认」。 */
export function buildRequirementCard(message, project = {}) {
  const text = String(message || '').trim();
  const code = String(project.code || '');
  const routes = [...new Set([...pickRoutesFromText(text), ...extractRoutes(code).filter((r) => r !== '/')])].slice(0, 6);
  const needsStorage = /KV|D1|数据库|存储|保存|记录|收藏|已读|缓存|sqlite/i.test(text + code);
  const needsLogin = /登录|密码|鉴权|admin|管理员|token|授权/i.test(text);
  const external = /https?:\/\/|API|接口|抓取|代理|反代|上游/i.test(text);
  const destructive = /删除|清空|覆盖|迁移|drop|delete/i.test(text);
  const risk = destructive || needsLogin ? '高' : external || needsStorage ? '中' : '低';
  return {
    goal: text.slice(0, 160) || project.description || project.name || '待确认',
    routes: routes.length ? routes : ['/（其余路由待确认）'],
    storage: needsStorage ? '需要持久化存储（KV/D1，待确认绑定）' : '未提及，默认无存储',
    login: needsLogin ? '需要登录/鉴权' : '未提及，默认公开访问',
    external: external ? '涉及外部接口/上游站点' : '未提及外部依赖',
    acceptance: [
      '预览地址根路径可访问（非 5xx）',
      routes.length ? `提取到的路由逐个 GET 探测：${routes.join('、')}` : '代码中提取到的路由逐个 GET 探测',
      '正式部署前人工确认差异',
    ],
    risk,
    pending: [
      ...(routes.length ? [] : ['具体路由待确认']),
      ...(needsStorage ? ['存储绑定待确认'] : []),
    ],
    updatedAt: Date.now(),
  };
}

export function previewWorkerName(workerName) {
  const base = String(workerName || 'project').replace(/-preview$/, '');
  return `${base}-preview`.slice(0, 63).replace(/-+$/, '');
}

export function staticCheck(code) {
  const c = String(code || '');
  const issues = [];
  if (!c.trim()) issues.push('代码为空');
  if (!/export\s+default/.test(c) && !/addEventListener\s*\(\s*['"]fetch/.test(c)) {
    issues.push('缺少 Worker 入口（export default 或 fetch 监听）');
  }
  const opens = (c.match(/\{/g) || []).length;
  const closes = (c.match(/\}/g) || []).length;
  if (Math.abs(opens - closes) > 2) issues.push(`大括号可能不配平（{ ${opens} / } ${closes}）`);
  if (/(sk-[a-zA-Z0-9]{16,}|api[_-]?key\s*[:=]\s*['"][^'"]{12,}['"])/i.test(c)) {
    issues.push('疑似硬编码密钥，请改用环境变量/Secret');
  }
  return {
    ok: issues.length === 0,
    issues,
    lines: c ? c.split('\n').length : 0,
    routes: extractRoutes(c),
  };
}

export function buildTestChecklist(code, baseUrl) {
  const routes = extractRoutes(code || '');
  return routes.map((route) => ({
    route,
    method: 'GET',
    url: route === '/' ? baseUrl : `${String(baseUrl || '').replace(/\/+$/, '')}${route}`,
    expect: 'HTTP < 400（401/403 视为已触达但需鉴权）',
  }));
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 预览自动测试：只发 GET，避免破坏性写操作。
 * 404/5xx/网络错误重试（边缘传播），代理类 Worker 的 404 记 warn 不触发自修复。
 */
export async function runPreviewTests(baseUrl, code, fetchImpl = fetch, opts = {}) {
  const checklist = buildTestChecklist(code, baseUrl);
  const proxyHint = detectProxyWorker(code || '');
  const waitMs = opts.waitMs ?? 4000;
  const retryMs = opts.retryMs ?? 5000;
  const maxAttempts = opts.maxAttempts ?? 4;
  if (waitMs > 0) await sleep(waitMs);
  const results = [];
  for (const item of checklist) {
    let last = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const started = Date.now();
      try {
        const res = await fetchImpl(item.url, {
          method: 'GET',
          headers: { Accept: 'text/html,application/json,*/*' },
          redirect: 'follow',
          signal: AbortSignal.timeout ? AbortSignal.timeout(12000) : undefined,
        });
        const body = await res.text().catch(() => '');
        last = {
          ...item,
          status: res.status,
          durationMs: Date.now() - started,
          bodyPreview: body.replace(/\s+/g, ' ').slice(0, 160),
          attempts: attempt,
        };
      } catch (e) {
        last = { ...item, status: 0, error: String((e && e.message) || e), durationMs: Date.now() - started, attempts: attempt };
      }
      const retryable = last.error || last.status === 404 || last.status >= 500;
      if (!retryable || attempt === maxAttempts) break;
      if (retryMs > 0) await sleep(retryMs);
    }
    let verdict = 'fail';
    if (!last.error && last.status > 0 && last.status < 400) verdict = 'pass';
    else if (last.status === 401 || last.status === 403) verdict = 'pass';
    else if (proxyHint && last.status === 404) verdict = 'warn';
    else if (/error code:\s*1042/.test(last.bodyPreview || '')) verdict = 'warn'; // 同账号 workers.dev 互 fetch 被拦截，非代码问题
    results.push({ ...last, verdict, proxyHint });
  }
  const failed = results.filter((r) => r.verdict === 'fail');
  return {
    baseUrl,
    results,
    passed: failed.length === 0,
    passCount: results.filter((r) => r.verdict === 'pass').length,
    warnCount: results.filter((r) => r.verdict === 'warn').length,
    failCount: failed.length,
    testedAt: Date.now(),
  };
}

export function formatTestChecklist(testRun) {
  if (!testRun || !Array.isArray(testRun.results)) return '🧪 自动测试：无结果';
  const icon = { pass: '✅', warn: '⚠️', fail: '❌' };
  const lines = testRun.results.map(
    (r) => `${icon[r.verdict] || '•'} GET ${r.route} → ${r.error ? r.error : 'HTTP ' + r.status}${r.durationMs != null ? `（${r.durationMs}ms）` : ''}`
  );
  const head = testRun.passed
    ? `🧪 自动测试通过（${testRun.passCount} 通过${testRun.warnCount ? `，${testRun.warnCount} 警告` : ''}）`
    : `🧪 自动测试失败（${testRun.failCount} 项未通过）`;
  return [head, ...lines].join('\n');
}

/** 行级差异摘要（多重集合差，避免大文件 LCS 成本）。 */
export function diffSummary(oldCode, newCode) {
  const oldLines = String(oldCode || '').split('\n');
  const newLines = String(newCode || '').split('\n');
  const counts = new Map();
  for (const l of oldLines) counts.set(l, (counts.get(l) || 0) + 1);
  let added = 0;
  for (const l of newLines) {
    const c = counts.get(l) || 0;
    if (c > 0) counts.set(l, c - 1);
    else added++;
  }
  let removed = 0;
  for (const c of counts.values()) removed += c;
  const oldRoutes = new Set(extractRoutes(oldCode || ''));
  const newRoutes = new Set(extractRoutes(newCode || ''));
  return {
    oldLines: oldLines.length,
    newLines: newLines.length,
    added,
    removed,
    changed: added + removed > 0,
    routesAdded: [...newRoutes].filter((r) => !oldRoutes.has(r)),
    routesRemoved: [...oldRoutes].filter((r) => !newRoutes.has(r)),
  };
}

export function formatDiffSummary(diff) {
  if (!diff) return '无差异信息';
  if (!diff.changed) return `与上一已部署版本无差异（${diff.newLines} 行）`;
  const bits = [`${diff.oldLines} → ${diff.newLines} 行`, `新增 ${diff.added} 行`, `删除 ${diff.removed} 行`];
  if (diff.routesAdded.length) bits.push(`新增路由 ${diff.routesAdded.join('、')}`);
  if (diff.routesRemoved.length) bits.push(`移除路由 ${diff.routesRemoved.join('、')}`);
  return bits.join('，');
}
