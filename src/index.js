/**
 * Worker 在线构建器 - 主入口
 *
 * 功能：
 * 1. 配置 OpenAI 兼容大模型（Base URL / Key / 模型），接入 DeepSeek 等 Agent
 * 2. 以项目为单位对话式生成 Worker 代码，自动部署到 Cloudflare Workers 并返回地址
 * 3. 内置 Cloudflare 登录态：支持「设备码在线登录」（类似 wrangler login）与手动 API Token，
 *    Token 持久化在 KV 且自动刷新，无需每次登录
 */

// 任务回传地址默认值：固定使用 workers.dev 永久域名（不随自定义域更换而变化；
// GitHub/CNB runner 均在海外或走代理，可正常访问 workers.dev）。
export const DEFAULT_BUILDER_BASE_URL = 'https://cf-worker-builder.zhilong.workers.dev';

import { json, slugify, extractCode, maskKey, DEFAULT_CODE, pushVersion, normalizeBaseUrl } from './util.js';
import { makeStore } from './store.js';
import { callChatCompletion, streamChatCompletion, SYSTEM_PROMPT } from './agent.js';
import {
  getClientId,
  startDeviceFlow,
  pollDeviceFlow,
  refreshOAuthToken,
  logoutOAuth,
  getCredentials,
  publicOAuth,
} from './oauth.js';
import { login, checkAuth, changePassword } from './auth.js';
import { extractHttpTest, extractAllHttpTests, executeHttpTest, formatTestResult, formatToolResult, extractRoutes, detectProxyWorker } from './tools.js';
import { triggerCnbBuild } from './cnb.js';
import { triggerGithubWorkflow } from './github.js';
import { deployWorker, getAccountSubdomain, testCloudflareConnection, deleteWorker, fetchWorkerCode, listWorkers, attachCustomDomain, removeWorkerDomains } from './deploy.js';
import {
  buildRequirementCard, makePlan, setPlanStep, finishPlan, previewWorkerName,
  staticCheck, runPreviewTests, formatTestChecklist, diffSummary, formatDiffSummary,
} from './workflow.js';
import {
  AGENT_PROTOCOL, MIN_RUNNER_VERSION, DEFAULT_AGENT_BUDGET, ACTIVE_AGENT_STATUSES, TERMINAL_AGENT_STATUSES,
  MAX_CHECKPOINT_BYTES, normalizeBudget, normalizePermissions, planDispatch, makeTaskToken,
  timingSafeEqualStr, extractTaskToken, extractRunnerVersion, verifyTaskSignature,
  mergeEvents, applyEventToTask, isStalled, publicAgentTask, publicExecutorHealth,
  publicModelCapability, normalizeFiles, deriveCodeFromFiles, sanitizeDeep, resolveAgentFinalStatus, mergeTodos,
  shouldPersistHeartbeat, shouldPersistCheckpoint,
} from './agent-task.js';

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const store = makeStore(env.BUILDER_KV);

    try {
      if (url.pathname.startsWith('/api/')) {
        // 访问密码鉴权：登录与状态检查接口豁免，其余 API 需携带有效 token
        const AUTH_FREE = ['/api/auth/login', '/api/auth/check'];
        // CNB 外部执行器回调用任务自身 token 鉴权，不走访问密码
        const isTaskEndpoint = url.pathname.startsWith('/api/tasks/');
        if (!AUTH_FREE.includes(url.pathname) && !isTaskEndpoint) {
          const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
          const authed = await checkAuth(store, token);
          if (!authed) {
            return json({ error: '未授权，请先输入访问密码', code: 'UNAUTHORIZED' }, 401);
          }
        }
        return await handleApi(request, url, env, store);
      }
      // 非 API 请求：交给静态资源（前端页面）
      return await env.ASSETS.fetch(request);
    } catch (err) {
      console.error('[worker-builder]', err);
      return json({ error: err.message || '服务器内部错误' }, 500);
    }
  },
};

/** 设置公开视图：脱敏密钥 + Agent 预算/模型能力/执行器健康度（不含任何密钥） */
function publicSettings(settings) {
  settings = settings || {};
  return {
    openaiBaseUrl: settings.openaiBaseUrl || '',
    openaiModel: settings.openaiModel || '',
    openaiApiType: settings.openaiApiType || 'chat',
    openaiKeyMasked: maskKey(settings.openaiKey),
    hasOpenAIKey: !!settings.openaiKey,
    cfTokenMasked: maskKey(settings.cfToken),
    hasCfToken: !!settings.cfToken,
    cfAccountId: settings.cfAccountId || '',
    cfSubdomain: settings.cfSubdomain || '',
    cnbRepo: settings.cnbRepo || '',
    cnbBranch: settings.cnbBranch || 'main',
    cnbFallbackIp: settings.cnbFallbackIp || '',
    hasCnbProxySub: !!settings.cnbProxySub,
    cnbProxySubMasked: maskKey(settings.cnbProxySub),
    cnbTokenMasked: maskKey(settings.cnbToken),
    hasCnb: !!(settings.cnbRepo && settings.cnbToken),
    ghEnabled: settings.ghEnabled !== false,
    ghRepo: settings.ghRepo || '',
    ghRef: settings.ghRef || 'main',
    ghTokenMasked: maskKey(settings.ghToken),
    hasGh: !!(settings.ghRepo && settings.ghToken),
    executor: settings.executor || (settings.ghRepo && settings.ghToken ? 'github' : 'none'),
    builderBaseUrl: settings.builderBaseUrl || DEFAULT_BUILDER_BASE_URL,
    maxToolRounds: Number(settings.maxToolRounds) || 8,
    // Agent V1
    agentProtocol: AGENT_PROTOCOL,
    minRunnerVersion: MIN_RUNNER_VERSION,
    agentBudget: normalizeBudget(null, settings.agentBudget),
    modelCapability: publicModelCapability(settings.modelCapability),
    executorHealth: publicExecutorHealth(settings.executorHealth),
  };
}

async function handleApi(request, url, env, store) {
  const { pathname } = url;
  const method = request.method;
  let rawBodyCache = null;
  const readRawBody = async () => {
    if (rawBodyCache === null) {
      try { rawBodyCache = await request.text(); } catch { rawBodyCache = ''; }
    }
    return rawBodyCache;
  };
  const readBody = async () => {
    const raw = await readRawBody();
    try {
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  };

  // ============ 访问密码 ============
  if (pathname === '/api/auth/login' && method === 'POST') {
    const body = await readBody();
    const r = await login(store, body.password);
    return r.ok ? json({ ok: true, token: r.token }) : json({ error: r.error }, 401);
  }

  if (pathname === '/api/auth/check' && method === 'GET') {
    const token = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
    const authed = await checkAuth(store, token);
    return json({ authed });
  }

  if (pathname === '/api/auth/password' && method === 'POST') {
    const body = await readBody();
    const r = await changePassword(store, body.oldPassword, body.newPassword);
    return r.ok ? json({ ok: true }) : json({ error: r.error }, 400);
  }

  // ============ 全局状态 ============
  if (pathname === '/api/state' && method === 'GET') {
    const settings = await store.getSettings();
    const projects = await store.listProjects();
    const oauth = await store.getOAuth();
    return json({
      settings: publicSettings(settings),
      oauth: publicOAuth(oauth),
      projects,
    });
  }

  // ============ 探测模型列表（OpenAI 兼容 /models） ============
  if (pathname === '/api/models' && method === 'GET') {
    const settings = await store.getSettings();
    if (!settings.openaiBaseUrl || !settings.openaiKey) {
      return json({ error: '请先填写 OpenAI Base URL 和 API Key 再获取模型列表' }, 400);
    }
    const base = normalizeBaseUrl(settings.openaiBaseUrl);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12000);
    try {
      const res = await fetch(`${base}/models`, {
        headers: { Authorization: `Bearer ${settings.openaiKey}` },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = await res.json().catch(() => ({}));
      const models = (Array.isArray(data.data) ? data.data : [])
        .map((m) => (m && m.id ? String(m.id) : ''))
        .filter(Boolean)
        .sort();
      if (!models.length) throw new Error('返回的模型列表为空');
      return json({ ok: true, models, count: models.length });
    } catch (e) {
      const msg = e && e.name === 'AbortError' ? '请求超时（12 秒）' : String(e.message || '未知错误');
      return json(
        {
          ok: false,
          error: `模型列表接口不可用：${msg}（该服务商可能未开放 /models 接口，请手动填写模型名称）`,
        },
        200
      );
    } finally {
      clearTimeout(timer);
    }
  }

  // ============ 模型能力探测（tools 参数极短请求，结果存 settings.modelCapability） ============
  if (pathname === '/api/model-capability' && method === 'POST') {
    const settings = await store.getSettings();
    if (!settings.openaiBaseUrl || !settings.openaiKey || !settings.openaiModel) {
      return json({ error: '请先在「设置」中配置 OpenAI Base URL、Key 和模型' }, 400);
    }
    const cap = await probeModelCapability(store, settings);
    return json({ ok: true, modelCapability: publicModelCapability(cap) });
  }

  // ============ 设置（LLM + 手动 Cloudflare Token） ============
  if (pathname === '/api/settings' && method === 'POST') {
    const body = await readBody();
    const settings = await store.getSettings();
    const next = {
      ...settings, // 保留系统维护字段（modelCapability/executorHealth/previewDomainSuffix 等），白名单字段在下方覆盖
      openaiBaseUrl: String(body.openaiBaseUrl || '').trim() || settings.openaiBaseUrl || '',
      openaiKey: String(body.openaiKey || '').trim() || settings.openaiKey || '',
      openaiModel: String(body.openaiModel || '').trim() || settings.openaiModel || '',
      openaiApiType:
        body.openaiApiType === 'responses' ? 'responses' : settings.openaiApiType === 'responses' ? 'responses' : 'chat',
      cfToken: String(body.cfToken || '').trim() || settings.cfToken || '',
      cfAccountId: String(body.cfAccountId || '').trim() || settings.cfAccountId || '',
      cfSubdomain: settings.cfSubdomain || '',
      cnbRepo: String(body.cnbRepo || '').trim() || settings.cnbRepo || '',
      cnbToken: String(body.cnbToken || '').trim() || settings.cnbToken || '',
      cnbBranch: String(body.cnbBranch || '').trim() || settings.cnbBranch || 'main',
      cnbFallbackIp: String(body.cnbFallbackIp || '').trim() || settings.cnbFallbackIp || '',
      cnbProxySub: String(body.cnbProxySub || '').trim() || settings.cnbProxySub || '',
      // GitHub Actions
      ghEnabled: typeof body.ghEnabled === 'boolean' ? body.ghEnabled : settings.ghEnabled !== false,
      ghRepo: String(body.ghRepo || '').trim() || settings.ghRepo || '',
      ghToken: String(body.ghToken || '').trim() || settings.ghToken || '',
      ghRef: String(body.ghRef || '').trim() || settings.ghRef || 'main',
      // 后台执行器选择：github / cnb / none
      executor: ['github', 'cnb', 'none'].includes(body.executor) ? body.executor : (settings.executor || (settings.ghRepo && settings.ghToken ? 'github' : 'none')),
      // 任务回传地址（默认 workers.dev 永久域名）
      builderBaseUrl: String(body.builderBaseUrl || '').trim() || settings.builderBaseUrl || DEFAULT_BUILDER_BASE_URL,
      // Agent 工具循环轮数上限（2-30，默认 8；模型不再调用工具时自动提前结束）
      maxToolRounds: Math.min(30, Math.max(2, Number(body.maxToolRounds) || Number(settings.maxToolRounds) || 8)),
      // Agent 预算默认值（40 步 / 30 分钟 / token 可配）；body 未传则保留现有值
      agentBudget: normalizeBudget(body.agentBudget, settings.agentBudget),
      // 系统维护字段：设置保存不得清掉，也不得由前端伪造
      modelCapability: settings.modelCapability || null,
      executorHealth: settings.executorHealth || {},
    };

    if (!next.openaiBaseUrl || !next.openaiKey || !next.openaiModel) {
      return json({ error: '请填写完整的 OpenAI 兼容配置（Base URL、Key、模型）' }, 400);
    }

    // 手动 Token 方式下：可选校验 Cloudflare 凭据并缓存 workers.dev 子域
    let cfTestError = null;
    if (next.cfToken && next.cfAccountId) {
      try {
        const r = await testCloudflareConnection(next.cfToken, next.cfAccountId);
        next.cfSubdomain = r.subdomain;
      } catch (e) {
        cfTestError = e.message;
      }
    }

    await store.saveSettings(next);
    return json({
      ok: true,
      cfTestError,
      settings: publicSettings(next),
    });
  }

  // ============ 测试 Cloudflare 连接 ============
  if (pathname === '/api/test-cf' && method === 'POST') {
    const body = await readBody();
    const settings = await store.getSettings();
    let token = String(body.cfToken || '').trim() || settings.cfToken || '';
    let accountId = String(body.cfAccountId || '').trim() || settings.cfAccountId || '';
    // 表单与手动 Token 都为空时，回退测试在线登录凭据
    if (!token || !accountId) {
      try {
        const cred = await getCredentials(store, settings);
        token = cred.token;
        accountId = cred.accountId;
      } catch (e) {
        return json({ error: e.message }, 400);
      }
    }
    try {
      const r = await testCloudflareConnection(token, accountId);
      return json({ ok: true, subdomain: r.subdomain });
    } catch (e) {
      return json({ ok: false, error: e.message }, 400);
    }
  }

  // ============ Cloudflare 在线登录（设备码 OAuth，类似 wrangler login --device） ============
  if (pathname === '/api/oauth/start' && method === 'POST') {
    try {
      const flow = await startDeviceFlow(store, getClientId(env));
      return json({ ok: true, ...flow });
    } catch (e) {
      return json({ error: e.message }, 502);
    }
  }

  if (pathname === '/api/oauth/status' && method === 'GET') {
    const r = await pollDeviceFlow(store);
    if (r.status === 'success') {
      // 登录成功后探测并缓存 workers.dev 子域
      let subdomain = '';
      try {
        const cred = await getCredentials(store, await store.getSettings());
        const sd = await getAccountSubdomain(cred.token, cred.accountId);
        subdomain = sd;
        const settings = await store.getSettings();
        settings.cfSubdomain = sd;
        await store.saveSettings(settings);
      } catch (_) {
        /* ignore */
      }
      return json({ ...r, subdomain });
    }
    return json(r);
  }

  if (pathname === '/api/oauth/refresh' && method === 'POST') {
    try {
      const oauth = await refreshOAuthToken(store);
      return json({ ok: true, oauth: publicOAuth(oauth) });
    } catch (e) {
      return json({ error: e.message }, 401);
    }
  }

  if (pathname === '/api/oauth/logout' && method === 'POST') {
    await logoutOAuth(store);
    return json({ ok: true });
  }

  // ============ 项目列表 ============
  if (pathname === '/api/projects' && method === 'GET') {
    return json({ projects: await store.listProjects() });
  }

  // ============ 创建项目 ============
  if (pathname === '/api/projects' && method === 'POST') {
    const body = await readBody();
    const name = String(body.name || '').trim();
    if (!name) return json({ error: '项目名称不能为空' }, 400);

    const id = crypto.randomUUID();
    const workerName = `${slugify(name)}-${id.slice(0, 4)}`;
    const now = Date.now();
    const project = {
      id,
      name,
      description: String(body.description || '').trim(),
      workerName,
      source: 'created', // created=构建器创建，linked=关联已有 Worker
      code: DEFAULT_CODE,
      url: '',
      deployed: false,
      deployedAt: null,
      history: [],
      versions: [],
      nextVersion: 1,
      memory: {
        doc: `# 项目记忆\n\n## 一、需求\n${body.description ? String(body.description).trim() : '（待通过对话补充需求）'}\n\n## 二、功能\n- 基础 Hello Worker 模板，尚未实现具体功能。\n\n## 三、技术信息\n- 平台：Cloudflare Workers（ES Module 格式）\n- 入口：export default { async fetch(request, env, ctx) }\n\n## 四、变更记录\n- 暂无`,
        updatedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    };
    await store.saveProject(project);
    return json({ project });
  }

  // ============ 单个项目：GET / DELETE ============
  const projectMatch = pathname.match(/^\/api\/projects\/([^/]+)$/);
  if (projectMatch) {
    const id = projectMatch[1];
    if (method === 'GET') {
      const project = await store.getProject(id);
      if (!project) return json({ error: '项目不存在' }, 404);
      return json({ project });
    }
    if (method === 'DELETE') {
      const project = await store.getProject(id);
      if (!project) return json({ error: '项目不存在' }, 404);

      // 构建器创建的项目：删除时联动删除对应的远程 Worker；
      // 关联已有 Worker 的项目（linked）：只移除本地项目，不影响远程 Worker
      let workerDeleted = null;
      if (project.source !== 'linked' && project.workerName) {
        try {
          const cred = await getCredentials(store, await store.getSettings());
          const r = await deleteWorker(cred.token, cred.accountId, project.workerName);
          workerDeleted = r.deleted ? true : { skipped: 'not_found' };
          try {
            await removeWorkerDomains(cred.token, cred.accountId, previewWorkerName(project.workerName));
            await deleteWorker(cred.token, cred.accountId, previewWorkerName(project.workerName));
          } catch (_) { /* 预览不存在忽略 */ }
        } catch (e) {
          workerDeleted = { error: e.message };
        }
      }
      await store.deleteProject(id);
      return json({ ok: true, workerDeleted });
    }
  }

  // ============ 列出账号下已有 Worker（关联下拉选择） ============
  if (pathname === '/api/workers/list' && method === 'GET') {
    const settings = await store.getSettings();
    let cred;
    try {
      cred = await getCredentials(store, settings);
    } catch (e) {
      return json({ error: e.message }, 400);
    }
    try {
      const workers = await listWorkers(cred.token, cred.accountId);
      return json({ workers });
    } catch (e) {
      return json({ error: e.message }, 400);
    }
  }

  // ============ 关联已有 Cloudflare Worker ============
  if (pathname === '/api/projects/import' && method === 'POST') {
    const body = await readBody();
    const workerName = String(body.workerName || '').trim();
    if (!/^[a-zA-Z0-9_-]+$/.test(workerName)) {
      return json({ error: 'Worker 名称不合法（仅支持字母、数字、下划线、短横线）' }, 400);
    }
    const settings = await store.getSettings();
    let cred;
    try {
      cred = await getCredentials(store, settings);
    } catch (e) {
      return json({ error: e.message }, 400);
    }
    // 拉取已有代码
    const { code, isModule } = await fetchWorkerCode(cred.token, cred.accountId, workerName);
    if (!code) return json({ error: '未能获取到该 Worker 的代码' }, 400);
    const id = crypto.randomUUID();
    const now = Date.now();
    const project = {
      id,
      name: body.name ? String(body.name).trim() : workerName,
      description: `已关联 Cloudflare Worker：${workerName}（${isModule ? 'ES Module' : 'Service Worker'} 格式）`,
      workerName,
      source: 'linked', // 关联项目：删除时只移除本地，不影响远程 Worker
      code,
      url: '',
      deployed: true,
      deployedAt: now,
      history: [
        { role: 'system', content: `🔗 已关联已有 Cloudflare Worker：${workerName}，可在对话中描述需求进行修改，修改后自动部署覆盖该 Worker。` },
      ],
      versions: [],
      nextVersion: 1,
      memory: {
        doc: `# 项目记忆\n\n## 一、需求\n（待分析）\n\n## 二、功能\n（待分析）\n\n## 三、技术信息\n- 关联 Worker：${workerName}\n\n## 四、变更记录\n- 关联导入`,
        updatedAt: now,
      },
      createdAt: now,
      updatedAt: now,
    };
    // 用 LLM 分析远程代码，生成详细的项目记忆文档（需求/功能/技术信息），作为后续代码生成依据
    try {
      const analysis = await callChatCompletion(settings, [
        {
          role: 'system',
          content:
            '你是代码分析器。请分析下面的 Cloudflare Worker 代码，输出详细的项目记忆文档（Markdown），必须包含：## 一、需求（推断用户核心需求）## 二、功能（逐条列出已实现功能）## 三、技术信息（路由、外部依赖、关键实现与注意事项）## 四、变更记录（初始：关联导入）。要求详细准确，500 字以内，不要输出代码。',
        },
        { role: 'user', content: String(code || '').slice(0, 4000) },
      ]);
      if (analysis) {
        project.memory = { doc: String(analysis).slice(0, 3000), updatedAt: now };
      }
    } catch (_) { /* 降级保留默认记忆 */ }
    // 探测子域并拼接访问地址
    try {
      const sd = await getAccountSubdomain(cred.token, cred.accountId);
      settings.cfSubdomain = sd;
      await store.saveSettings(settings);
      project.url = `https://${workerName}.${sd}.workers.dev`;
    } catch (_) { /* ignore */ }
    // 版本基线：关联导入的原始远程代码固定为版本 #1，便于后续对比/恢复
    pushVersion(project, '关联导入：远程 Worker 原始代码', project.url);
    await store.saveProject(project);
    return json({ project });
  }

  // ============ 项目版本控制 ============
  const versionsMatch = pathname.match(/^\/api\/projects\/([^/]+)\/versions$/);
  if (versionsMatch && method === 'GET') {
    const project = await store.getProject(versionsMatch[1]);
    if (!project) return json({ error: '项目不存在' }, 404);
    const versions = (project.versions || []).slice().reverse(); // 新版在前
    return json({ versions, nextVersion: project.nextVersion || 1 });
  }

  const versionMatch = pathname.match(/^\/api\/projects\/([^/]+)\/versions\/(\d+)(?:\/restore)?$/);
  if (versionMatch && (method === 'GET' || method === 'POST')) {
    const project = await store.getProject(versionMatch[1]);
    if (!project) return json({ error: '项目不存在' }, 404);
    const v = Number(versionMatch[2]);
    const ver = (project.versions || []).find((x) => x.v === v);
    if (!ver) return json({ error: '版本不存在' }, 404);
    if (method === 'GET') return json({ version: ver });

    // POST：恢复版本（可选立即部署），同时恢复该版本对应的项目功能记忆
    const body = await readBody();
    if (body.deploy && body.confirm !== true) {
      const settings0 = await store.getSettings();
      return json({ needsConfirm: true, confirmation: confirmationInfo(project, settings0, ver.code, `恢复版本 #${v} 并部署`) });
    }
    project.code = ver.code;
    if (ver.memory) project.memory = JSON.parse(JSON.stringify(ver.memory));
    project.updatedAt = Date.now();
    project.history.push({ role: 'system', content: `↩️ 已恢复到版本 #${v}（${ver.note || ''}）` });
    let deployed = false;
    let url = project.url || '';
    if (body.deploy) {
      try {
        const settings = await store.getSettings();
        const r = await doDeploy(store, settings, project, `恢复版本 #${v} 并部署`);
        deployed = true;
        url = r.url;
        project.url = r.url;
        project.deployed = true;
        project.deployedAt = Date.now();
        project.history.push({ role: 'system', content: `✅ 版本 #${v} 已重新部署到：${r.url}` });
        pushVersion(project, `恢复版本 #${v} 并部署`, r.url);
      } catch (e) {
        project.history.push({ role: 'system', content: `⚠️ 恢复后重新部署失败：${e.message}` });
      }
    }
    await store.saveProject(project);
    return json({ project, deployed, url });
  }

  // ============ 版本打 tag（标记版本永久保留，不受数量上限限制） ============
  const tagMatch = pathname.match(/^\/api\/projects\/([^/]+)\/versions\/(\d+)\/tag$/);
  if (tagMatch && method === 'POST') {
    const project = await store.getProject(tagMatch[1]);
    if (!project) return json({ error: '项目不存在' }, 404);
    const v = Number(tagMatch[2]);
    const ver = (project.versions || []).find((x) => x.v === v);
    if (!ver) return json({ error: '版本不存在' }, 404);
    const body = await readBody();
    ver.tagged = body.tag === true || body.tag === 'true';
    project.updatedAt = Date.now();
    await store.saveProject(project);
    return json({ version: ver, tagged: ver.tagged });
  }

  // ============ 对话进行中状态查询 ============
  const statusMatch = pathname.match(/^\/api\/projects\/([^/]+)\/chat-status$/);
  if (statusMatch && method === 'GET') {
    const status = await store.getChatStatus(statusMatch[1]);
    return json({ status });
  }
  // 手动结束卡死的后台任务（执行器挂了但状态未清时，前端提供「结束等待」按钮）
  const statusClearMatch = pathname.match(/^\/api\/projects\/([^/]+)\/chat-status\/clear$/);
  if (statusClearMatch && method === 'POST') {
    await store.clearChatStatus(statusClearMatch[1]);
    return json({ ok: true });
  }

  // ============ Agent V1（协议 v2）：启动 / 查询 / 命令 / 续跑 ============
  const agentStartMatch = pathname.match(/^\/api\/projects\/([^/]+)\/agent$/);
  if (agentStartMatch && method === 'POST') {
    return await agentStartAction(request, store, agentStartMatch[1]);
  }
  const agentTaskMatch = pathname.match(/^\/api\/projects\/([^/]+)\/agent-task$/);
  if (agentTaskMatch && method === 'GET') {
    return await agentTaskGetAction(store, agentTaskMatch[1]);
  }
  const agentCommandMatch = pathname.match(/^\/api\/projects\/([^/]+)\/agent-task\/command$/);
  if (agentCommandMatch && method === 'POST') {
    return await agentCommandAction(request, store, agentCommandMatch[1]);
  }
  const agentResumeMatch = pathname.match(/^\/api\/projects\/([^/]+)\/agent-task\/resume$/);
  if (agentResumeMatch && method === 'POST') {
    return await agentResumeAction(request, store, agentResumeMatch[1]);
  }

  // ============ 项目子操作：chat / chat/stream / deploy / code / clear ============
  const actionMatch = pathname.match(/^\/api\/projects\/([^/]+)\/(chat(?:\/stream|\/async)?|deploy-info|deploy|preview|code|clear)$/);
  if (actionMatch) {
    const id = actionMatch[1];
    const action = actionMatch[2];

    if (action === 'chat' && method === 'POST') {
      return await chatAction(request, store, id);
    }
    if (action === 'chat/stream' && method === 'POST') {
      return await streamChatAction(request, store, id);
    }
    if (action === 'chat/async' && method === 'POST') {
      return await asyncChatAction(request, store, id);
    }
    if (action === 'deploy-info' && method === 'POST') {
      const project = await store.getProject(id);
      if (!project) return json({ error: '项目不存在' }, 404);
      const settings = await store.getSettings();
      return json({ confirmation: confirmationInfo(project, settings, project.code, '正式部署') });
    }
    if (action === 'deploy' && method === 'POST') {
      return await deployAction(request, store, id);
    }
    if (action === 'preview' && method === 'POST') {
      return await previewAction(store, id);
    }
    if (action === 'code' && method === 'PUT') {
      const project = await store.getProject(id);
      if (!project) return json({ error: '项目不存在' }, 404);
      const body = await readBody();
      const code = String(body.code || '').trim();
      if (!code) return json({ error: '代码不能为空' }, 400);
      project.code = code;
      project.updatedAt = Date.now();
      await store.saveProject(project);
      return json({ project });
    }
    if (action === 'clear' && method === 'POST') {
      const project = await store.getProject(id);
      if (!project) return json({ error: '项目不存在' }, 404);
      project.history = [];
      project.updatedAt = Date.now();
      await store.saveProject(project);
      return json({ project });
    }
  }

  // ============ 外部执行器任务端点 v2（runner 用任务 token 鉴权，不走访问密码） ============
  // 令牌：x-task-token / Authorization Bearer 优先，query/body 旧兼容；
  // 若带 x-task-signature，校验 HMAC-SHA256(taskToken, rawBody) hex。
  const taskSubMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/(progress|result|events|checkpoint|heartbeat)$/);
  if (taskSubMatch && method === 'POST') {
    const rawBody = await readRawBody();
    let body = {};
    try { body = rawBody ? JSON.parse(rawBody) : {}; } catch { body = {}; }
    const [, taskId, sub] = taskSubMatch;
    if (sub === 'progress') return await taskProgressAction(request, store, taskId, url, body, rawBody);
    if (sub === 'result') return await taskResultAction(request, store, taskId, url, body, rawBody);
    if (sub === 'events') return await taskEventsAction(request, store, taskId, url, body, rawBody);
    if (sub === 'checkpoint') return await taskCheckpointAction(request, store, taskId, url, body, rawBody);
    if (sub === 'heartbeat') return await taskHeartbeatAction(request, store, taskId, url, body, rawBody);
  }
  const taskFetchMatch = pathname.match(/^\/api\/tasks\/([^/]+)$/);
  if (taskFetchMatch && method === 'GET') {
    return await taskFetchAction(request, store, taskFetchMatch[1], url);
  }

  return json({ error: '接口不存在' }, 404);
}

/**
 * 模型能力探测：带 tools 参数发一次极短请求（max_tokens 16、超时 10 秒），
 * 判断当前模型/网关是否接受 function calling。只探一次，失败把 error 存入
 * settings.modelCapability，不自动重试。结果不含密钥。
 */
async function probeModelCapability(store, settings) {
  const base = normalizeBaseUrl(settings.openaiBaseUrl);
  const isResponses = settings.openaiApiType === 'responses';
  const tool = isResponses
    ? { type: 'function', name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } }
    : { type: 'function', function: { name: 'ping', description: 'ping', parameters: { type: 'object', properties: {} } } };
  const url = isResponses ? `${base}/responses` : `${base}/chat/completions`;
  const body = isResponses
    ? { model: settings.openaiModel, input: 'ping', tools: [tool], max_output_tokens: 16, stream: false }
    : {
        model: settings.openaiModel,
        messages: [{ role: 'user', content: 'ping' }],
        tools: [tool],
        tool_choice: 'auto',
        max_tokens: 16,
        stream: false,
      };
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  let cap;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${settings.openaiKey}` },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await res.text().catch(() => '');
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = {}; }
    const toolCallReturned = isResponses
      ? Array.isArray(data.output) && data.output.some((o) => o && o.type === 'function_call')
      : !!(data.choices && data.choices[0] && data.choices[0].message && Array.isArray(data.choices[0].message.tool_calls) && data.choices[0].message.tool_calls.length);
    cap = {
      supportsTools: res.ok,
      toolCallReturned,
      model: settings.openaiModel,
      apiType: isResponses ? 'responses' : 'chat',
      checkedAt: Date.now(),
      latencyMs: Date.now() - started,
      error: res.ok ? null : `HTTP ${res.status}：${text.slice(0, 300)}`,
    };
  } catch (e) {
    cap = {
      supportsTools: false,
      toolCallReturned: false,
      model: settings.openaiModel,
      apiType: isResponses ? 'responses' : 'chat',
      checkedAt: Date.now(),
      latencyMs: Date.now() - started,
      error: e && e.name === 'AbortError' ? '探测超时（10 秒）' : String((e && e.message) || e).slice(0, 300),
    };
  } finally {
    clearTimeout(timer);
  }
  const fresh = await store.getSettings();
  fresh.modelCapability = cap;
  await store.saveSettings(fresh);
  return cap;
}

// ============ Agent V1（协议 v2） ============

/** 解析 CF 凭据快照；不可用时返回 null（Agent 仍可改代码，只是不能自动预览） */
async function resolveCfSnapshot(store, settings) {
  try {
    const cred = await getCredentials(store, settings);
    const cf = { token: cred.token, accountId: cred.accountId };
    if (!settings.cfSubdomain) {
      try {
        const r = await getAccountSubdomain(cf.token, cf.accountId);
        settings.cfSubdomain = r.subdomain || r;
        await store.saveSettings(settings);
      } catch (_) { /* 子域探测失败不阻塞派发 */ }
    }
    cf.subdomain = settings.cfSubdomain || '';
    return cf;
  } catch (_) {
    return null;
  }
}

function agentSettingsSnapshot(settings) {
  return {
    openaiBaseUrl: settings.openaiBaseUrl,
    openaiKey: settings.openaiKey,
    openaiModel: settings.openaiModel,
    openaiApiType: settings.openaiApiType || 'chat',
    maxToolRounds: Number(settings.maxToolRounds) || 8,
    modelCapability: publicModelCapability(settings.modelCapability),
  };
}

function agentProjectSnapshot(project) {
  return {
    id: project.id,
    name: project.name,
    workerName: project.workerName,
    code: project.code || '',
    files: project.files || null,
    repo: project.repo || null,
  };
}

/** 同步 chat-status（前端旧轮询兼容）：Agent 进行中统一 status:'running'，stage 区分等待态 */
async function syncAgentChatStatus(store, task) {
  await store.setChatStatus(task.projectId, {
    status: 'running',
    mode: 'agent',
    executor: task.executor || '',
    taskId: task.id,
    startedAt: task.createdAt,
    stage: task.stage || task.status,
    round: (task.usage && task.usage.steps) || 0,
    note: task.note || 'Agent 执行中…',
    updatedAt: Date.now(),
  });
}

/** 公开视图 + 独立指令通道状态（queued/delivered/acked） */
async function publicTaskWithCommands(store, task) {
  if (!task) return null;
  let commands = [];
  try { commands = await store.listAgentCommands(task.id); } catch { commands = []; }
  // 兼容旧任务里嵌在 task.commands 的未下发指令（只读展示，heartbeat 会迁移下发）
  const known = new Set(commands.map((c) => c.id));
  for (const c of Array.isArray(task.commands) ? task.commands : []) {
    if (c && c.id && !known.has(c.id)) commands.push({ ...c, state: c.state || 'queued' });
  }
  commands.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  return publicAgentTask(task, Date.now(), commands);
}

/** 终态后抹除任务内密钥快照（token 保留以便重复回调幂等应答，payload 已下发不可再拉） */
function scrubTaskSecrets(task) {
  task.settings = {
    openaiModel: (task.settings && task.settings.openaiModel) || '',
    openaiApiType: (task.settings && task.settings.openaiApiType) || 'chat',
  };
  task.cf = null;
  task.messages = [];
}

/**
 * 按计划派发到执行器：auto 触发失败自动切换另一已配置执行器；
 * 手动指定不切换。版本过旧候选已在 planDispatch 阶段拦截。
 */
async function dispatchAgentTask(store, settings, task, plan) {
  const baseUrl = String(settings.builderBaseUrl || DEFAULT_BUILDER_BASE_URL).replace(/\/+$/, '');
  const errors = [];
  for (const executor of plan.candidates) {
    const now = Date.now();
    task.executor = executor;
    task.status = 'queued';
    task.stage = 'queued';
    task.dispatchedAt = now;
    task.deadlineAt = now + (task.budget ? task.budget.maxDurationMs : DEFAULT_AGENT_BUDGET.maxDurationMs);
    task.tokenExpiresAt = Math.max(task.tokenExpiresAt || 0, task.deadlineAt + 30 * 60 * 1000);
    task.updatedAt = now;
    await store.saveAgentTask(task);
    try {
      if (executor === 'github') {
        await triggerGithubWorkflow({
          repo: settings.ghRepo,
          token: settings.ghToken,
          ref: settings.ghRef || 'main',
          taskId: task.id,
          taskToken: task.token,
          baseUrl,
        });
        task.ghRunUrl = `https://github.com/${settings.ghRepo}/actions`;
        task.note = `Agent 任务已提交到 GitHub Actions（${settings.ghRepo}），排队等待执行…`;
      } else {
        const r = await triggerCnbBuild({
          repo: settings.cnbRepo,
          token: settings.cnbToken,
          branch: settings.cnbBranch || 'main',
          taskId: task.id,
          taskToken: task.token,
          baseUrl,
          fallbackIp: settings.cnbFallbackIp || '',
          proxySub: settings.cnbProxySub || '',
        });
        task.cnbSn = r.sn || '';
        task.buildLogUrl = r.buildLogUrl || '';
        task.note = `Agent 任务已提交到 CNB 云构建（${settings.cnbRepo}${task.cnbSn ? ` SN ${task.cnbSn}` : ''}），排队等待执行…`;
      }
      task.updatedAt = Date.now();
      await store.saveAgentTask(task);
      await store.recordExecutorHealth(executor, { lastTaskAt: Date.now() });
      const switched = executor !== plan.order[0];
      const reasons = [];
      if (errors.length) reasons.push(`首选执行器触发失败已自动切换（${errors.join('；')}）`);
      if (plan.blocked.length) reasons.push(`执行器 ${plan.blocked.map((b) => `${b.executor} runner ${b.runnerVersion}`).join('、')} 版本过旧已跳过`);
      return { ok: true, executor, executorSwitched: switched, switchReason: reasons.join('；') };
    } catch (e) {
      errors.push(`${executor}：${e.message}`);
      if (plan.requested !== 'auto') break; // 手动指定不切换
    }
  }
  return { ok: false, error: errors.join('；') || '派发失败', errors };
}

/** 派发失败收尾：任务标记 failed（保留记录供查看），历史留痕，清 chat-status */
async function failAgentDispatch(store, project, task, errorMessage) {
  task.status = 'failed';
  task.stage = 'failed';
  task.error = String(errorMessage || '派发失败').slice(0, 1000);
  task.finishedAt = Date.now();
  task.updatedAt = Date.now();
  scrubTaskSecrets(task);
  await store.saveAgentTask(task);
  project.agentStatus = 'failed';
  project.history.push({ role: 'system', content: `⚠️ Agent 任务派发失败：${task.error.slice(0, 500)}` });
  project.updatedAt = Date.now();
  await store.saveProject(project);
  await store.clearChatStatus(project.id);
}

/**
 * POST /api/projects/:id/agent —— 启动 Agent 任务（同项目串行）
 * body: { message, executor?:'auto'|'github'|'cnb', budget?, permissions? }
 */
async function agentStartAction(request, store, id) {
  const project = await store.getProject(id);
  if (!project) return json({ error: '项目不存在' }, 404);
  const body = await request.json().catch(() => ({}));
  const message = String(body.message || '').trim();
  if (!message) return json({ error: '消息不能为空' }, 400);

  const settings = await store.getSettings();
  if (!settings.openaiBaseUrl || !settings.openaiKey || !settings.openaiModel) {
    return json({ error: '请先在「设置」中配置 OpenAI Base URL、Key 和模型' }, 400);
  }
  // 执行器选择 + 版本握手（拦截时不建任务、不写历史）
  const plan = planDispatch(settings, project, body.executor);
  if (plan.error) return json({ error: plan.error.message, code: plan.error.code }, plan.error.status);

  // 同项目串行：已有进行中 Agent 任务或 chat-status running 一律 409
  const latest = await store.getLatestAgentTask(id);
  if (latest && ACTIVE_AGENT_STATUSES.includes(latest.status)) {
    return json(
      {
        error: isStalled(latest)
          ? '该项目已有 Agent 任务疑似卡住（心跳超时），请先续跑或取消后再新建'
          : '该项目已有 Agent 任务在执行中，请等待完成或先取消',
        code: 'AGENT_TASK_RUNNING',
        task: await publicTaskWithCommands(store, latest),
      },
      409
    );
  }
  const chatStatus = await store.getChatStatus(id);
  if (chatStatus && chatStatus.status === 'running') {
    return json({ error: '该项目已有后台任务在执行中，请等待完成后再启动 Agent', code: 'TASK_RUNNING' }, 409);
  }

  const budget = normalizeBudget(body.budget, settings.agentBudget);
  const permissions = normalizePermissions(body.permissions);
  const cf = await resolveCfSnapshot(store, settings);

  // 用户消息立即持久化（重试去重）+ 需求卡
  const lastMsg = project.history[project.history.length - 1];
  if (lastMsg && lastMsg.role === 'user' && lastMsg.content === message) project.history.pop();
  project.history.push({ role: 'user', content: message });
  const requirementCard = buildRequirementCard(message, project);
  project.workflow = { requirementCard, plan: makePlan('generate'), updatedAt: Date.now() };
  project.agentStatus = 'running';
  project.updatedAt = Date.now();
  await store.saveProject(project);
  await maybeCompact(store, settings, project);

  const now = Date.now();
  const task = {
    id: crypto.randomUUID(),
    projectId: id,
    token: makeTaskToken(),
    tokenExpiresAt: now + budget.maxDurationMs + 30 * 60 * 1000,
    mode: 'agent',
    protocol: AGENT_PROTOCOL,
    minRunnerVersion: MIN_RUNNER_VERSION,
    executor: '',
    requestedExecutor: plan.requested,
    status: 'queued',
    stage: 'queued',
    note: '正在派发 Agent 任务…',
    createdAt: now,
    updatedAt: now,
    dispatchedAt: null,
    fetchedAt: null,
    heartbeatAt: now,
    runnerVersion: '',
    degraded: false,
    userMessage: message,
    requirementCard,
    project: agentProjectSnapshot(project),
    workerName: project.workerName,
    url: project.url || '',
    messages: buildMessages(project),
    settings: agentSettingsSnapshot(settings),
    cf,
    budget,
    permissions,
    checkpoint: null,
    checkpointAt: null,
    commands: [],
    events: [],
    seenSeqs: [],
    todos: [],
    pendingQuestion: null,
    pendingApproval: null,
    usage: { steps: 0, tokensUsed: 0 },
    diff: null,
    changedFiles: [],
    previewUrl: '',
    tests: null,
    error: '',
    resumeCount: 0,
    autoDeploy: false, // 正式部署必须确认，旧 runner 读此字段也不会直上生产
    autoPreview: permissions.autoPreview && !!cf,
    previewDomainSuffix: settings.previewDomainSuffix || 'logg.click',
    maxToolRounds: Number(settings.maxToolRounds) || 8,
    ghRunUrl: '',
    cnbSn: '',
    buildLogUrl: '',
    deadlineAt: now + budget.maxDurationMs,
    finishedAt: null,
  };
  await store.saveAgentTask(task);

  const dispatch = await dispatchAgentTask(store, settings, task, plan);
  if (!dispatch.ok) {
    await failAgentDispatch(store, project, task, dispatch.error);
    return json({ error: dispatch.error, code: 'DISPATCH_FAILED', task: await publicTaskWithCommands(store, task) }, 502);
  }
  await syncAgentChatStatus(store, task);
  return json({
    ok: true,
    taskId: task.id,
    status: task.status,
    executor: dispatch.executor,
    requestedExecutor: plan.requested,
    executorSwitched: dispatch.executorSwitched,
    switchReason: dispatch.switchReason || '',
    blockedExecutors: plan.blocked,
    cfAvailable: !!cf,
    task: await publicTaskWithCommands(store, task),
  });
}

/** GET /api/projects/:id/agent-task —— 最新 Agent 任务公开视图（无密钥） */
async function agentTaskGetAction(store, id) {
  const project = await store.getProject(id);
  if (!project) return json({ error: '项目不存在' }, 404);
  const task = await store.getLatestAgentTask(id);
  return json({ task: await publicTaskWithCommands(store, task) });
}

/**
 * POST /api/projects/:id/agent-task/command
 * body: { type:'pause'|'resume'|'cancel'|'steer'|'answer'|'approve'|'reject', text?, questionId?, approvalId? }
 * 命令先写独立 KV key（agent_cmd:{taskId}:{commandId}），再更新任务展示状态；
 * runner heartbeat 下发并标记 delivered，core 采纳后事件/ack 回执标记 acked。
 * 独立 key 避免 events/checkpoint/heartbeat 整条写 task 时并发覆盖吞指令。
 */
async function agentCommandAction(request, store, id) {
  const project = await store.getProject(id);
  if (!project) return json({ error: '项目不存在' }, 404);
  const body = await request.json().catch(() => ({}));
  const type = String(body.type || '');
  if (!['pause', 'resume', 'cancel', 'steer', 'answer', 'approve', 'reject'].includes(type)) {
    return json({ error: '命令类型不合法（pause/resume/cancel/steer/answer/approve/reject）' }, 400);
  }
  const task = await store.getLatestAgentTask(id);
  if (!task) return json({ error: '该项目暂无 Agent 任务' }, 404);
  if (TERMINAL_AGENT_STATUSES.includes(task.status)) {
    return json({ error: `Agent 任务已结束（${task.status}），无法再下发命令`, code: 'TASK_FINISHED', task: await publicTaskWithCommands(store, task) }, 409);
  }
  const text = String(body.text != null ? body.text : body.answer || '').trim();
  if ((type === 'steer' || type === 'answer') && !text) {
    return json({ error: type === 'steer' ? 'steer 需要 text 指导内容' : 'answer 需要 text 回答内容' }, 400);
  }
  if (type === 'answer' && body.questionId && task.pendingQuestion && task.pendingQuestion.questionId && body.questionId !== task.pendingQuestion.questionId) {
    return json({ error: '待回答的问题已变化，请刷新后重试', code: 'QUESTION_CHANGED', task: await publicTaskWithCommands(store, task) }, 409);
  }
  if ((type === 'approve' || type === 'reject') && body.approvalId && task.pendingApproval && task.pendingApproval.approvalId && body.approvalId !== task.pendingApproval.approvalId) {
    return json({ error: '待确认的操作已变化，请刷新后重试', code: 'APPROVAL_CHANGED', task: await publicTaskWithCommands(store, task) }, 409);
  }

  const command = {
    id: crypto.randomUUID(),
    type,
    ...(text ? { text: text.slice(0, 4000) } : {}),
    ...(body.questionId ? { questionId: String(body.questionId) } : {}),
    ...(body.approvalId ? { approvalId: String(body.approvalId) } : {}),
    createdAt: Date.now(),
  };
  const storedCommand = await store.putAgentCommand(task.id, command);

  // cancel 且 runner 尚未拉取或已心跳超时：直接终结，不等 runner 确认
  if (type === 'cancel' && (!task.fetchedAt || isStalled(task))) {
    await finalizeCancelledAgentTask(store, project, task, '🛑 Agent 任务已取消');
    return json({ ok: true, command: storedCommand, immediate: true, task: await publicTaskWithCommands(store, task) });
  }

  if (type === 'pause' && ['running', 'waiting_input', 'waiting_approval', 'queued'].includes(task.status)) {
    task.status = 'paused';
    task.stage = 'paused';
    task.note = '已请求暂停…';
  } else if (type === 'resume' && task.status === 'paused') {
    task.status = 'running';
    task.stage = 'running';
    task.note = '已请求继续执行…';
  } else if (type === 'cancel') {
    task.status = 'cancelling';
    task.stage = 'cancelling';
    task.note = '已请求取消，等待执行器确认…';
  } else if (type === 'answer') {
    task.pendingQuestion = null;
    if (task.status === 'waiting_input') { task.status = 'running'; task.stage = 'running'; }
    task.note = '已回答，Agent 继续执行…';
  } else if (type === 'approve' || type === 'reject') {
    task.pendingApproval = null;
    if (task.status === 'waiting_approval') { task.status = 'running'; task.stage = 'running'; }
    task.note = type === 'approve' ? '已批准，Agent 继续执行…' : '已拒绝该操作，Agent 继续执行…';
  } else if (type === 'steer') {
    task.note = '已发送指导，Agent 将在下一步采纳…';
  }
  task.updatedAt = Date.now();
  await store.saveAgentTask(task);
  await syncAgentChatStatus(store, task);
  return json({ ok: true, command: storedCommand, task: await publicTaskWithCommands(store, task) });
}

/** 取消终结（命令即时取消 / runner 上报 cancelled 事件共用） */
async function finalizeCancelledAgentTask(store, project, task, historyNote) {
  task.status = 'cancelled';
  task.stage = 'cancelled';
  task.error = '';
  task.pendingQuestion = null;
  task.pendingApproval = null;
  task.commands = [];
  task.note = 'Agent 任务已取消';
  task.finishedAt = Date.now();
  task.updatedAt = Date.now();
  scrubTaskSecrets(task);
  await store.saveAgentTask(task);
  await store.expireAgentCommands(task.id).catch(() => {});
  const proj = project || (await store.getProject(task.projectId));
  if (proj) {
    proj.agentStatus = 'cancelled';
    proj.agentLastRun = {
      taskId: task.id, executor: task.executor || '', status: 'cancelled',
      finishedAt: task.finishedAt, steps: (task.usage && task.usage.steps) || 0,
      tokensUsed: (task.usage && task.usage.tokensUsed) || 0,
      changedFiles: task.changedFiles || [], previewUrl: task.previewUrl || '',
      degraded: !!task.degraded, error: '',
    };
    if (historyNote) proj.history.push({ role: 'system', content: historyNote });
    proj.updatedAt = Date.now();
    await store.saveProject(proj);
  }
  await store.clearChatStatus(task.projectId);
}

/**
 * POST /api/projects/:id/agent-task/resume —— stalled/failed/stopped 且有 checkpoint 时换新 token 重新派发
 * body: { executor?:'auto'|'github'|'cnb' }（可换执行器）
 */
async function agentResumeAction(request, store, id) {
  const project = await store.getProject(id);
  if (!project) return json({ error: '项目不存在' }, 404);
  const body = await request.json().catch(() => ({}));
  const task = await store.getLatestAgentTask(id);
  if (!task) return json({ error: '该项目暂无 Agent 任务' }, 404);
  const stalled = isStalled(task);
  if (!stalled && task.status !== 'failed' && task.status !== 'stopped') {
    return json({ error: `当前任务状态 ${task.status} 不可续跑（仅心跳超时 stalled、failed 或预算停机 stopped 可续跑）`, code: 'NOT_RESUMABLE', task: await publicTaskWithCommands(store, task) }, 409);
  }
  if (!task.checkpoint) {
    return json({ error: '该任务没有检查点（checkpoint），无法续跑，请新建 Agent 任务', code: 'NO_CHECKPOINT', task: await publicTaskWithCommands(store, task) }, 409);
  }
  const chatStatus = await store.getChatStatus(id);
  if (chatStatus && chatStatus.status === 'running' && chatStatus.taskId && chatStatus.taskId !== task.id) {
    return json({ error: '该项目已有其它后台任务在执行中', code: 'TASK_RUNNING' }, 409);
  }
  const settings = await store.getSettings();
  if (!settings.openaiBaseUrl || !settings.openaiKey || !settings.openaiModel) {
    return json({ error: '请先在「设置」中配置 OpenAI Base URL、Key 和模型' }, 400);
  }
  const plan = planDispatch(settings, project, body.executor);
  if (plan.error) return json({ error: plan.error.message, code: plan.error.code }, plan.error.status);

  // 换新 token + 刷新快照（旧 token 立即失效）；checkpoint 原样带回 runner
  const cf = await resolveCfSnapshot(store, settings);
  task.token = makeTaskToken();
  task.fetchedAt = null;
  task.runnerVersion = '';
  task.heartbeatAt = Date.now();
  task.status = 'queued';
  task.stage = 'queued';
  task.error = '';
  task.finishedAt = null;
  task.degraded = false;
  task.commands = [];
  task.stoppedReason = '';
  // 独立指令通道：未 ack 的 steer/answer/approve/reject 保留续跑下发，pause/cancel 过期
  await store.expireAgentCommands(task.id, (c) => ['pause', 'cancel'].includes(c.type)).catch(() => {});
  task.pendingQuestion = null;
  task.pendingApproval = null;
  task.resumeCount = (task.resumeCount || 0) + 1;
  task.requestedExecutor = plan.requested;
  task.settings = agentSettingsSnapshot(settings);
  task.cf = cf;
  task.project = agentProjectSnapshot(project);
  task.messages = buildMessages(project);
  task.autoPreview = !!(task.permissions && task.permissions.autoPreview) && !!cf;
  task.events = [...(Array.isArray(task.events) ? task.events : []), { type: 'resumed', note: `续跑派发（第 ${task.resumeCount} 次）`, receivedAt: Date.now() }].slice(-500);
  task.note = '正在重新派发续跑任务…';
  task.updatedAt = Date.now();
  await store.saveAgentTask(task);

  project.agentStatus = 'running';
  project.history.push({ role: 'system', content: `🔁 Agent 任务续跑派发（第 ${task.resumeCount} 次，携带检查点）` });
  project.updatedAt = Date.now();
  await store.saveProject(project);

  const dispatch = await dispatchAgentTask(store, settings, task, plan);
  if (!dispatch.ok) {
    await failAgentDispatch(store, project, task, dispatch.error);
    return json({ error: dispatch.error, code: 'DISPATCH_FAILED', task: await publicTaskWithCommands(store, task) }, 502);
  }
  await syncAgentChatStatus(store, task);
  return json({
    ok: true,
    taskId: task.id,
    status: task.status,
    executor: dispatch.executor,
    requestedExecutor: plan.requested,
    executorSwitched: dispatch.executorSwitched,
    switchReason: dispatch.switchReason || '',
    blockedExecutors: plan.blocked,
    resumeCount: task.resumeCount,
    task: await publicTaskWithCommands(store, task),
  });
}

/**
 * 异步对话（方案 B：CNB 外部执行器）
 * - 保存用户消息 → 生成一次性任务（含 LLM 配置与 Cloudflare 凭据快照）→ 触发 CNB 流水线 → 立即返回
 * - CNB runner（agent-runner/run.js，无时长限制）执行 LLM 循环/工具/部署/冒烟，结果回调写回项目
 * - 前端轮询 chat-status 获取实时进度（stage/note），任务完成时状态清除并刷新项目
 */
async function asyncChatAction(request, store, id) {
  const project = await store.getProject(id);
  if (!project) return json({ error: '项目不存在' }, 404);

  const body = await request.json().catch(() => ({}));
  const message = String(body.message || '').trim();
  if (!message) return json({ error: '消息不能为空' }, 400);

  const settings = await store.getSettings();
  // 任务回传地址：固定使用配置值（默认 workers.dev 永久域名），不随当前自定义域变化
  const baseUrl = String(settings.builderBaseUrl || DEFAULT_BUILDER_BASE_URL).replace(/\/+$/, '');
  if (!settings.openaiBaseUrl || !settings.openaiKey || !settings.openaiModel) {
    return json({ error: '请先在「设置」中配置 OpenAI Base URL、Key 和模型' }, 400);
  }
  // 后台执行器：github / cnb / none
  const executor = settings.executor === 'cnb' ? 'cnb' : settings.executor === 'github' ? 'github' : 'none';
  if (executor === 'none') {
    return json({ error: '尚未选择后台执行器（设置 → ④ 后台执行器：GitHub Actions / CNB），无法使用后台长任务对话；或直接使用普通流式对话' }, 400);
  }
  if (executor === 'github' && (!settings.ghRepo || !settings.ghToken)) {
    return json({ error: '已选择 GitHub Actions，但未配置仓库路径或 PAT（设置 → ④ 后台执行器）' }, 400);
  }
  if (executor === 'cnb' && (!settings.cnbRepo || !settings.cnbToken)) {
    return json({ error: '已选择 CNB，但未配置仓库路径或 Token（设置 → ④ 后台执行器）' }, 400);
  }

  // 同项目串行：Agent 任务进行中时不允许再起后台对话任务
  const runningAgent = await store.getLatestAgentTask(id);
  if (runningAgent && ACTIVE_AGENT_STATUSES.includes(runningAgent.status)) {
    return json({ error: '该项目已有 Agent 任务在执行中，请等待完成或先取消', code: 'AGENT_TASK_RUNNING', task: await publicTaskWithCommands(store, runningAgent) }, 409);
  }

  // 用户消息立即持久化（重试去重；即使后续失败，切换页面后记录也不丢失）
  const lastMsg = project.history[project.history.length - 1];
  if (lastMsg && lastMsg.role === 'user' && lastMsg.content === message) {
    project.history.pop();
  }
  project.history.push({ role: 'user', content: message });
  project.workflow = { requirementCard: buildRequirementCard(message, project), plan: makePlan('generate'), updatedAt: Date.now() };
  project.updatedAt = Date.now();
  await store.saveProject(project);

  await maybeCompact(store, settings, project); // 长对话自动压缩早期上下文
  await store.setChatStatus(id, { status: 'running', executor, taskId: '', startedAt: Date.now(), stage: 'preparing', note: '正在准备任务…', updatedAt: Date.now() });

  // 解析 Cloudflare 凭据（OAuth 自动刷新），快照进任务，runner 不依赖构建器登录态
  let cf;
  try {
    const cred = await getCredentials(store, settings);
    cf = { token: cred.token, accountId: cred.accountId };
    if (!settings.cfSubdomain) {
      const r = await getAccountSubdomain(cf.token, cf.accountId);
      settings.cfSubdomain = r.subdomain;
      await store.saveSettings(settings);
    }
    cf.subdomain = settings.cfSubdomain;
  } catch (e) {
    await store.clearChatStatus(id);
    return json({ error: `Cloudflare 凭据不可用：${e.message}` }, 400);
  }

  // 任务快照：一次性 token，LLM Key / CF Token 只经构建器 → runner 的单次拉取，不进 GitHub 环境/日志
  const taskId = crypto.randomUUID();
  const taskToken = crypto.randomUUID().replace(/-/g, '') + crypto.randomUUID().replace(/-/g, '');
  const task = {
    id: taskId,
    projectId: id,
    token: taskToken,
    executor,
    createdAt: Date.now(),
    autoDeploy: false, // V1 预览优先：旧 runner 读此字段也不会直上生产
    autoPreview: body.autoPreview !== undefined ? body.autoPreview !== false : body.autoDeploy !== false,
    requirementCard: project.workflow.requirementCard,
    userMessage: message,
    workerName: project.workerName,
    url: project.url || '',
    messages: buildMessages(project),
    settings: {
      openaiBaseUrl: settings.openaiBaseUrl,
      openaiKey: settings.openaiKey,
      openaiModel: settings.openaiModel,
      openaiApiType: settings.openaiApiType || 'chat',
    },
    maxToolRounds: Number(settings.maxToolRounds) || 8,
    cf,
    ghRunUrl: '',
    cnbSn: '',
    buildLogUrl: '',
    status: 'queued',
  };
  await store.saveTask(task);

  let queuedNote = '';
  if (executor === 'github') {
    // 触发 GitHub Actions workflow_dispatch（runner 在 .github/workflows/builder-task.yml）
    try {
      await triggerGithubWorkflow({
        repo: settings.ghRepo,
        token: settings.ghToken,
        ref: settings.ghRef || 'main',
        taskId,
        taskToken,
        baseUrl,
      });
      task.ghRunUrl = `https://github.com/${settings.ghRepo}/actions`;
      task.status = 'running';
      await store.saveTask(task);
    } catch (e) {
      await store.deleteTask(taskId);
      project.history.push({ role: 'system', content: `⚠️ GitHub Actions 任务提交失败：${e.message}` });
      project.updatedAt = Date.now();
      await store.saveProject(project);
      await store.clearChatStatus(id);
      return json({ error: e.message }, 502);
    }
    queuedNote = `任务已提交到 GitHub Actions（${settings.ghRepo}），排队等待执行… 运行日志：${task.ghRunUrl}`;
  } else {
    // 触发 CNB 云原生构建（api_trigger_builder 事件；可选 Clash 代理订阅解决访问 Cloudflare 网络问题）
    try {
      const r = await triggerCnbBuild({
        repo: settings.cnbRepo,
        token: settings.cnbToken,
        branch: settings.cnbBranch || 'main',
        taskId,
        taskToken,
        baseUrl,
        fallbackIp: settings.cnbFallbackIp || '',
        proxySub: settings.cnbProxySub || '',
      });
      task.cnbSn = r.sn || '';
      task.buildLogUrl = r.buildLogUrl || '';
      task.status = 'running';
      await store.saveTask(task);
    } catch (e) {
      await store.deleteTask(taskId);
      project.history.push({ role: 'system', content: `⚠️ CNB 任务提交失败：${e.message}` });
      project.updatedAt = Date.now();
      await store.saveProject(project);
      await store.clearChatStatus(id);
      return json({ error: e.message }, 502);
    }
    queuedNote = `任务已提交到 CNB 云构建（${settings.cnbRepo}${task.cnbSn ? ` SN ${task.cnbSn}` : ''}），排队等待执行…${
      task.buildLogUrl ? ` 日志：${task.buildLogUrl}` : ''
    }`;
  }
  await store.setChatStatus(id, {
    status: 'running',
    executor,
    taskId,
    startedAt: Date.now(),
    stage: 'queued',
    round: 0,
    note: queuedNote,
    updatedAt: Date.now(),
  });
  return json({ ok: true, taskId, status: 'queued' });
}

/**
 * 任务端点鉴权（协议 v2）：
 * - 令牌：x-task-token / Authorization Bearer 优先，query/body 旧兼容
 * - 若带 x-task-signature，校验 HMAC-SHA256(taskToken, rawBody) hex，不符 401
 * - token 过期（仅 Agent 任务且未终态）返回 410
 * @returns {{task:object}|{response:Response}}
 */
async function authenticateTask(store, taskId, request, url, body, rawBody) {
  const task = await store.getTask(taskId);
  if (!task || !task.token) return { response: json({ error: '任务不存在或令牌无效' }, 404) };
  const token = extractTaskToken(request, url, body);
  if (!timingSafeEqualStr(token, task.token)) {
    return { response: json({ error: '任务不存在或令牌无效' }, 404) };
  }
  const signature = request.headers.get('x-task-signature');
  if (signature && !(await verifyTaskSignature(task.token, rawBody || '', signature))) {
    return { response: json({ error: '回调签名校验失败', code: 'BAD_SIGNATURE' }, 401) };
  }
  if (task.tokenExpiresAt && Date.now() > task.tokenExpiresAt && !TERMINAL_AGENT_STATUSES.includes(task.status)) {
    return { response: json({ error: '任务令牌已过期，请通过续跑换新令牌', code: 'TOKEN_EXPIRED' }, 410) };
  }
  return { task };
}

/** 记录 runner 版本到任务 + settings.executorHealth（节流写） */
async function noteRunnerSeen(store, task, request, url, body) {
  const v = extractRunnerVersion(request, url, body);
  if (v) task.runnerVersion = v;
  if (task.executor) {
    await store.recordExecutorHealth(task.executor, { runnerVersion: v || undefined });
  }
  return v;
}

/** Agent 任务 payload v2（首次拉取下发，含密钥快照；重复拉取不再下发） */
function buildAgentPayload(task) {
  return {
    taskId: task.id,
    mode: 'agent',
    protocol: AGENT_PROTOCOL,
    minRunnerVersion: MIN_RUNNER_VERSION,
    executor: task.executor || '',
    project: task.project,
    userMessage: task.userMessage,
    requirementCard: task.requirementCard || null,
    settings: task.settings,
    cf: task.cf,
    budget: task.budget,
    permissions: task.permissions,
    checkpoint: task.checkpoint || null,
    previewDomainSuffix: task.previewDomainSuffix || 'logg.click',
    // 兼容字段（旧 runner / 上下文）
    workerName: task.workerName,
    url: task.url,
    messages: task.messages,
    autoDeploy: false,
    autoPreview: task.autoPreview !== false,
    maxToolRounds: Number(task.maxToolRounds) || 8,
    deadlineAt: task.deadlineAt || null,
    heartbeatIntervalMs: 15000,
    endpoints: {
      events: `/api/tasks/${task.id}/events`,
      checkpoint: `/api/tasks/${task.id}/checkpoint`,
      heartbeat: `/api/tasks/${task.id}/heartbeat`,
      progress: `/api/tasks/${task.id}/progress`,
      result: `/api/tasks/${task.id}/result`,
    },
  };
}

/**
 * runner 拉取任务：
 * - Agent 任务首次拉取返回完整 payload 并记 fetchedAt+runnerVersion；
 *   重复拉取返回 410 不再下发密钥（续跑走 /agent-task/resume 换 token）
 * - 旧任务保持原行为（可重复拉取，query token 兼容）
 */
async function taskFetchAction(request, store, taskId, url) {
  const { task, response } = await authenticateTask(store, taskId, request, url, null, '');
  if (response) return response;

  if (task.mode === 'agent') {
    if (task.status === 'cancelled') {
      return json({ error: '任务已被取消', code: 'TASK_CANCELLED' }, 410);
    }
    if (TERMINAL_AGENT_STATUSES.includes(task.status)) {
      return json({ error: '任务已结束', code: 'ALREADY_FINISHED' }, 410);
    }
    if (task.fetchedAt) {
      return json({ error: '任务 payload 已下发，不再重复下发密钥；如需续跑请走 resume 换新令牌', code: 'ALREADY_FETCHED' }, 410);
    }
    task.fetchedAt = Date.now();
    task.heartbeatAt = Date.now();
    if (task.status === 'queued') task.status = 'running';
    if (task.stage === 'queued') task.stage = 'running';
    task.note = 'Agent 执行器已领取任务，开始执行…';
    task.updatedAt = Date.now();
    await noteRunnerSeen(store, task, request, url, null);
    await store.saveAgentTask(task);
    await syncAgentChatStatus(store, task);
    return json(buildAgentPayload(task));
  }

  // 旧任务：行为不变，仅补充 fetchedAt/runnerVersion 记录
  if (!task.fetchedAt) task.fetchedAt = Date.now();
  await noteRunnerSeen(store, task, request, url, null);
  await store.saveTask(task);
  return json({
    taskId: task.id,
    mode: task.mode || 'chat',
    workerName: task.workerName,
    url: task.url,
    autoDeploy: false,
    autoPreview: task.autoPreview !== false,
    requirementCard: task.requirementCard || null,
    messages: task.messages,
    settings: task.settings,
    maxToolRounds: Number(task.maxToolRounds) || 8,
    cf: task.cf,
  });
}

/** POST /api/tasks/:id/events —— 批量事件落库（seq 去重、上限截断），更新 chat-status 与 executorHealth */
async function taskEventsAction(request, store, taskId, url, body, rawBody) {
  const { task, response } = await authenticateTask(store, taskId, request, url, body, rawBody);
  if (response) return response;
  if (TERMINAL_AGENT_STATUSES.includes(task.status)) {
    return json({ ok: true, ignored: true, accepted: 0, duplicates: 0, pendingCommands: 0 });
  }
  const incoming = Array.isArray(body.events) ? body.events : body.event ? [body.event] : body.type ? [body] : [];
  const { accepted, duplicates, ackCommandIds } = mergeEvents(task, incoming);
  const ackIds = [...ackCommandIds, ...(Array.isArray(body.ackCommandIds) ? body.ackCommandIds : [])];
  if (ackIds.length) await store.ackAgentCommands(task.id, ackIds).catch(() => {});
  await noteRunnerSeen(store, task, request, url, body);

  // runner 上报 cancelled 且正处于 cancelling：直接终结
  const cancelledEvent = incoming.some((e) => e && ['cancelled', 'cancel'].includes(String(e.type || '').toLowerCase()));
  if (task.mode === 'agent' && cancelledEvent && task.status === 'cancelling') {
    await finalizeCancelledAgentTask(store, null, task, '🛑 Agent 任务已取消');
    return json({ ok: true, accepted, duplicates, status: task.status, pendingCommands: 0 });
  }

  // KV 写优化：全是重复事件且无 ack 时不落盘
  if (accepted > 0 || ackIds.length) {
    if (task.mode === 'agent') {
      await store.saveAgentTask(task, { index: false });
      await syncAgentChatStatus(store, task);
    } else {
      await store.saveTask(task);
      await store.setChatStatus(task.projectId, {
        status: 'running', executor: task.executor || 'github', taskId,
        startedAt: task.createdAt || Date.now(), stage: task.stage || 'running',
        round: (task.usage && task.usage.steps) || 0, note: task.note || '执行中…', updatedAt: Date.now(),
      });
    }
  }
  const pending = await store.listAgentCommands(task.id).catch(() => []);
  return json({
    ok: true, accepted, duplicates, status: task.status,
    pendingCommands: pending.filter((c) => c.state === 'queued' || c.state === 'delivered').length,
  });
}

/** POST /api/tasks/:id/checkpoint —— 存检查点（续跑依据） */
async function taskCheckpointAction(request, store, taskId, url, body, rawBody) {
  const { task, response } = await authenticateTask(store, taskId, request, url, body, rawBody);
  if (response) return response;
  if (TERMINAL_AGENT_STATUSES.includes(task.status)) {
    return json({ ok: true, ignored: true });
  }
  let checkpoint = body.checkpoint !== undefined ? body.checkpoint : null;
  if (checkpoint === null && body.checkpoint === undefined) {
    const { token, runnerVersion, ...rest } = body;
    checkpoint = Object.keys(rest).length ? rest : null;
  }
  const size = checkpoint ? JSON.stringify(checkpoint).length : 0;
  if (size > MAX_CHECKPOINT_BYTES) {
    return json({ error: `检查点过大（${size} 字节，上限 ${MAX_CHECKPOINT_BYTES}）`, code: 'CHECKPOINT_TOO_LARGE' }, 413);
  }
  // KV 写优化：高频重复检查点节流（runner 侧已降频，此为旧 runner 兜底）；
  // ack 仍照常处理（指令可靠性优先），被节流的检查点由下一次推进覆盖。
  const persistCheckpoint = shouldPersistCheckpoint(task, checkpoint);
  if (persistCheckpoint) {
    task.checkpoint = checkpoint;
    task.checkpointAt = Date.now();
  }
  task.heartbeatAt = Date.now();
  task.updatedAt = Date.now();
  const cpUsage = body.usage || (checkpoint && (checkpoint.step != null || checkpoint.tokensUsed != null)
    ? { steps: checkpoint.step, tokensUsed: checkpoint.tokensUsed } : null);
  const cpTodos = body.todos || (checkpoint && checkpoint.todos);
  if (cpUsage || cpTodos) applyEventToTask(task, { type: 'checkpoint', usage: cpUsage, todos: cpTodos });
  if (Array.isArray(body.ackCommandIds) && body.ackCommandIds.length) {
    await store.ackAgentCommands(task.id, body.ackCommandIds).catch(() => {});
  }
  await noteRunnerSeen(store, task, request, url, body);
  if (persistCheckpoint) {
    if (task.mode === 'agent') {
      await store.saveAgentTask(task, { index: false });
      await syncAgentChatStatus(store, task);
    } else {
      await store.saveTask(task);
    }
  }
  return json({ ok: true, checkpointAt: task.checkpointAt, throttled: !persistCheckpoint });
}

/** POST /api/tasks/:id/heartbeat —— 更新心跳/usage，ack 已采纳指令，返回待下发 commands（独立 key，delivered 不删除） */
async function taskHeartbeatAction(request, store, taskId, url, body, rawBody) {
  const { task, response } = await authenticateTask(store, taskId, request, url, body, rawBody);
  if (response) return response;
  if (TERMINAL_AGENT_STATUSES.includes(task.status)) {
    return json({ ok: true, ignored: true, status: task.status, commands: [], serverTime: Date.now() });
  }
  // KV 写优化：心跳默认只读指令不落盘；状态变化或距上次落盘 >=60 秒才写 task。
  // 插话送达不受影响（每次心跳都读独立指令 key 下发），判死阈值 3 分钟 >> 60 秒落盘间隔。
  const beforeHeartbeat = {
    status: task.status, stage: task.stage, heartbeatAt: task.heartbeatAt,
    fetchedAt: task.fetchedAt, createdAt: task.createdAt,
    pendingQuestion: task.pendingQuestion || null, pendingApproval: task.pendingApproval || null,
  };
  task.heartbeatAt = Date.now();
  task.updatedAt = Date.now();
  if (body.stage || body.note || body.usage || body.todos || body.status) {
    applyEventToTask(task, {
      type: body.status ? String(body.status) : 'heartbeat',
      stage: body.stage, note: body.note, usage: body.usage, todos: body.todos,
      steps: body.steps, tokensUsed: body.tokensUsed,
    });
  }
  await noteRunnerSeen(store, task, request, url, body);
  if (Array.isArray(body.ackCommandIds) && body.ackCommandIds.length) {
    await store.ackAgentCommands(task.id, body.ackCommandIds).catch(() => {});
  }
  // 迁移旧任务嵌在 task.commands 的指令到独立 key（兼容已派发旧任务）
  let migratedLegacy = false;
  for (const legacy of Array.isArray(task.commands) ? task.commands : []) {
    if (legacy && legacy.id) { migratedLegacy = true; await store.putAgentCommand(task.id, legacy).catch(() => {}); }
  }
  task.commands = [];
  const commands = task.mode === 'agent' ? await store.deliverAgentCommands(task.id).catch(() => []) : [];
  const persist = migratedLegacy || shouldPersistHeartbeat(beforeHeartbeat, task);
  if (persist) {
    if (task.mode === 'agent') {
      await store.saveAgentTask(task, { index: false });
      await syncAgentChatStatus(store, task);
    } else {
      await store.saveTask(task);
    }
  }
  return json({
    ok: true,
    serverTime: Date.now(),
    status: task.status,
    commands,
    deadlineAt: task.deadlineAt || null,
    budget: task.budget || null,
  });
}

/** runner 上报进度（旧兼容 + v2 字段）：更新 chat-status，前端轮询可见实时阶段 */
async function taskProgressAction(request, store, taskId, url, body, rawBody) {
  const { task, response } = await authenticateTask(store, taskId, request, url, body, rawBody);
  if (response) return response;
  if (TERMINAL_AGENT_STATUSES.includes(task.status)) {
    return json({ ok: true, ignored: true, pendingCommands: 0 });
  }
  const beforeProgress = {
    status: task.status, stage: task.stage, heartbeatAt: task.heartbeatAt,
    fetchedAt: task.fetchedAt, createdAt: task.createdAt,
    pendingQuestion: task.pendingQuestion || null, pendingApproval: task.pendingApproval || null,
  };
  task.heartbeatAt = Date.now();
  task.updatedAt = Date.now();
  applyEventToTask(task, {
    type: body.type || 'progress',
    stage: body.stage, note: body.note, todos: body.todos,
    pendingQuestion: body.pendingQuestion, pendingApproval: body.pendingApproval,
    usage: body.usage, steps: body.steps != null ? body.steps : body.round, tokensUsed: body.tokensUsed,
  });
  await noteRunnerSeen(store, task, request, url, body);
  if (Array.isArray(body.ackCommandIds) && body.ackCommandIds.length) {
    await store.ackAgentCommands(task.id, body.ackCommandIds).catch(() => {});
  }
  if (task.mode === 'agent') {
    // KV 写优化：与心跳同节流（状态变化或 60 秒间隔才落盘）
    if (shouldPersistHeartbeat(beforeProgress, task)) {
      await store.saveAgentTask(task, { index: false });
      await syncAgentChatStatus(store, task);
    }
  } else {
    await store.saveTask(task);
    await store.setChatStatus(task.projectId, {
      status: 'running',
      executor: task.executor || 'github',
      taskId,
      startedAt: task.createdAt || Date.now(),
      stage: String(body.stage || 'running'),
      round: Number(body.round) || 0,
      note: String(body.note || '执行中…'),
      updatedAt: Date.now(),
    });
  }
  const pending = await store.listAgentCommands(task.id).catch(() => []);
  return json({ ok: true, pendingCommands: pending.filter((c) => c.state === 'queued' || c.state === 'delivered').length });
}

/** runner 回传结果：写回对话历史/代码/版本/记忆，并清理状态（Agent 任务保留记录供查看/续跑） */
async function taskResultAction(request, store, taskId, url, body, rawBody) {
  const { task, response } = await authenticateTask(store, taskId, request, url, body, rawBody);
  if (response) return response;
  if (task.mode === 'agent' && TERMINAL_AGENT_STATUSES.includes(task.status)) {
    return json({ ok: true, duplicate: true, status: task.status });
  }
  await noteRunnerSeen(store, task, request, url, body);
  if (Array.isArray(body.ackCommandIds) && body.ackCommandIds.length) {
    await store.ackAgentCommands(task.id, body.ackCommandIds).catch(() => {});
  }
  const r = await finishAsyncTask(store, task, body);
  return json(r.ok ? { ok: true, status: r.status, degraded: !!r.degraded } : { error: r.error }, r.ok ? 200 : 500);
}

/** diff 摘要文本（字符串 diff 截断；对象 diff 提取增删行/文件数） */
function formatAgentDiff(diff, changedFiles) {
  const filesNote = Array.isArray(changedFiles) && changedFiles.length
    ? `变更文件 ${changedFiles.length} 个：${changedFiles.slice(0, 10).join('、')}${changedFiles.length > 10 ? '…' : ''}`
    : '';
  if (typeof diff === 'string') {
    const head = diff.trim().slice(0, 600);
    return [filesNote, head].filter(Boolean).join('\n');
  }
  if (diff && typeof diff === 'object') {
    const bits = [];
    if (diff.added != null || diff.removed != null) bits.push(`新增 ${diff.added || 0} 行，删除 ${diff.removed || 0} 行`);
    if (diff.summary) bits.push(String(diff.summary).slice(0, 300));
    if (Array.isArray(diff.files) && diff.files.length) bits.push(`文件：${diff.files.map((f) => (typeof f === 'string' ? f : f.path || '')).filter(Boolean).slice(0, 10).join('、')}`);
    return [filesNote, bits.join('，')].filter(Boolean).join('；');
  }
  return filesNote;
}

/**
 * 把 runner 执行结果合并进项目（旧 payload 行为不变；Agent payload 扩展落库）：
 * - agent/files/diff 落项目（files、memoryV2、agentLastRun 摘要、版本快照）
 * - 预览采纳同现有逻辑（previewUrl 直接采纳；无预览但有代码则构建器补做预览）
 * - 旧 runner 结果无 agent 字段时标记 degraded 并在历史中说明
 */
async function finishAsyncTask(store, task, payload) {
  const project = await store.getProject(task.projectId);
  if (!project) return { ok: false, error: '项目不存在' };
  const isAgent = task.mode === 'agent';

  const error = String(payload.error || '').trim();
  const reply = String(payload.reply || '').trim();
  const agentInfo = payload.agent && typeof payload.agent === 'object' ? payload.agent : null;
  const stoppedReason = String(payload.stoppedReason || (agentInfo && agentInfo.stoppedReason) || '').trim();
  const cancelled = payload.cancelled === true || error === 'cancelled' || stoppedReason === 'cancelled'
    || (task.status === 'cancelling' && /cancel/i.test(error));
  if (isAgent && !agentInfo && !cancelled) task.degraded = true;

  const files = normalizeFiles(payload.files || (agentInfo && agentInfo.files));
  const code = (typeof payload.code === 'string' && payload.code) || deriveCodeFromFiles(files);
  const diff = agentInfo && agentInfo.diff !== undefined ? agentInfo.diff : payload.diff !== undefined ? payload.diff : null;
  const changedFiles = (agentInfo && Array.isArray(agentInfo.changedFiles) && agentInfo.changedFiles.map(String).slice(0, 200))
    || (Array.isArray(payload.changedFiles) && payload.changedFiles.map(String).slice(0, 200))
    || (files ? files.map((f) => f.path) : []);
  const memoryV2 = payload.memoryV2 || (agentInfo && agentInfo.memoryV2) || null;

  // 预算/验收停机是 stopped（保留部分成果、可续跑），绝不能显示 done
  let finalStatus = isAgent ? resolveAgentFinalStatus(payload, task) : (cancelled ? 'cancelled' : error ? 'failed' : 'done');
  if (cancelled) {
    finalStatus = 'cancelled';
    project.history.push({ role: 'system', content: '🛑 Agent 任务已取消' });
  } else if (finalStatus === 'failed') {
    const logLink = task.ghRunUrl ? `（运行日志：${task.ghRunUrl}）` : (task.buildLogUrl ? `（构建日志：${task.buildLogUrl}）` : '');
    project.history.push({ role: 'system', content: `⚠️ 对话任务执行失败：${error.slice(0, 500)}${logLink}` });
  } else {
    if (reply) project.history.push({ role: 'assistant', content: reply });
    if (code) project.code = code;
    if (files) project.files = files;
    if (memoryV2) project.memoryV2 = sanitizeDeep(memoryV2, 0, 8000);
    const toolResults = Array.isArray(payload.toolResults) ? payload.toolResults : [];
    toolResults.forEach((r, i) => {
      project.history.push({ role: 'system', content: formatToolResult(r, i + 1) });
    });
    const settings = await store.getSettings();
    if (!project.workflow) {
      project.workflow = { requirementCard: task.requirementCard || buildRequirementCard(task.userMessage, project), plan: makePlan('generate'), updatedAt: Date.now() };
    }
    if (payload.previewUrl) {
      // 新 runner 已做预览部署+测试：直接采纳结果，不触碰生产
      project.preview = {
        workerName: previewWorkerName(project.workerName),
        url: payload.previewUrl,
        tests: payload.tests || null,
        repairRounds: Number(payload.repairRounds) || 0,
        testedAt: Date.now(),
      };
      project.workflow.plan = finishPlan(setPlanStep(setPlanStep(project.workflow.plan, 'preview', 'done'), 'test', payload.tests && payload.tests.passed ? 'done' : 'failed'), !!(payload.tests && payload.tests.passed));
      project.workflow.updatedAt = Date.now();
      project.history.push({ role: 'system', content: `🧪 预览已部署（未上线生产）：${payload.previewUrl}` });
      if (payload.tests) project.history.push({ role: 'system', content: formatTestChecklist(payload.tests) });
      await updateProjectMemory(store, settings, project, task.userMessage);
      pushVersion(project, String(task.userMessage || '对话生成并预览').slice(0, 40), payload.previewUrl, { deployed: false, preview: true });
    } else if (code && finalStatus === 'done' && task.autoPreview !== false) {
      // 旧 runner 未做预览：构建器侧补做预览部署+自动测试+自修复，保证不直上生产
      // stopped（预算停机）不补做，避免停机后继续消耗模型额度
      await runPreviewWorkflow({ store, settings, project, message: task.userMessage, autoPreview: true, repair: true });
      await updateProjectMemory(store, settings, project, task.userMessage);
    } else if (payload.deployError && finalStatus === 'done') {
      project.history.push({ role: 'system', content: `⚠️ 代码已生成，但预览部署失败：${payload.deployError}` });
    } else if (isAgent && (files || code)) {
      // Agent 改了文件但未做预览（如无 CF 凭据）：仍留版本快照便于回滚
      pushVersion(project, String(task.userMessage || 'Agent 修改').slice(0, 40), project.url || '', { deployed: false, preview: false });
    }
    if (isAgent && diff != null) {
      const diffText = formatAgentDiff(diff, changedFiles);
      if (diffText) project.history.push({ role: 'system', content: `📝 变更摘要：${diffText}`.slice(0, 1200) });
    }
    if (finalStatus === 'stopped') {
      project.history.push({
        role: 'system',
        content: `⏸️ Agent 任务已停止（${stoppedReason || payload.deployError || 'budget'}），已完成部分已保留，可凭检查点续跑。`,
      });
    }
  }
  if (isAgent && task.degraded) {
    project.history.push({
      role: 'system',
      content: `⚠️ 执行器 runner 未返回 agent 字段（疑似旧版 runner），本次以降级模式完成；请把 agent-runner / agent-core 同步到 ≥ ${MIN_RUNNER_VERSION} 后再用 Agent 模式。`,
    });
  }

  if (isAgent) {
    task.status = finalStatus;
    task.stage = finalStatus;
    task.stoppedReason = stoppedReason || (finalStatus === 'stopped' ? String(payload.deployError || 'budget') : '');
    task.note = finalStatus === 'done' ? 'Agent 任务已完成'
      : finalStatus === 'stopped' ? `Agent 任务已停止（${task.stoppedReason}），可凭检查点续跑`
      : finalStatus === 'cancelled' ? 'Agent 任务已取消'
      : `Agent 任务失败：${error.slice(0, 200)}`;
    task.error = cancelled || finalStatus === 'stopped' ? '' : error.slice(0, 1000);
    task.finishedAt = Date.now();
    task.updatedAt = Date.now();
    task.heartbeatAt = Date.now();
    task.pendingQuestion = null;
    task.pendingApproval = null;
    task.commands = [];
    if (agentInfo) {
      if (Array.isArray(agentInfo.todos)) {
        // 结果 todo 与运行中清单合并，避免单项/截断清单覆盖完整清单
        task.todos = mergeTodos(task.todos, sanitizeDeep(agentInfo.todos.slice(0, 100)));
      }
      applyEventToTask(task, { type: 'result', steps: agentInfo.steps, tokensUsed: agentInfo.tokensUsed });
    }
    if (diff != null) task.diff = sanitizeDeep(diff, 0, 20000);
    task.changedFiles = changedFiles;
    if (payload.previewUrl) task.previewUrl = String(payload.previewUrl);
    if (payload.tests != null) task.tests = sanitizeDeep(payload.tests);
    scrubTaskSecrets(task);

    project.agentStatus = finalStatus;
    project.agentLastRun = {
      taskId: task.id,
      executor: task.executor || '',
      status: finalStatus,
      finishedAt: task.finishedAt,
      steps: (task.usage && task.usage.steps) || 0,
      tokensUsed: (task.usage && task.usage.tokensUsed) || 0,
      todos: Array.isArray(task.todos) ? task.todos : [],
      changedFiles,
      diff: diff != null ? sanitizeDeep(diff, 0, 20000) : null,
      previewUrl: task.previewUrl || '',
      tests: task.tests || null,
      degraded: !!task.degraded,
      stoppedReason: task.stoppedReason || '',
      error: task.error,
    };
  }
  project.updatedAt = Date.now();
  await store.saveProject(project);
  await store.clearChatStatus(project.id);
  if (isAgent) {
    await store.saveAgentTask(task);
    await store.expireAgentCommands(task.id).catch(() => {});
  } else await store.deleteTask(task.id);
  return { ok: true, status: finalStatus, degraded: !!task.degraded };
}

/** 对话：调用大模型 → 提取代码 → 自动部署 */
async function chatAction(request, store, id) {
  const project = await store.getProject(id);
  if (!project) return json({ error: '项目不存在' }, 404);

  const body = await request.json().catch(() => ({}));
  const message = String(body.message || '').trim();
  if (!message) return json({ error: '消息不能为空' }, 400);

  const settings = await store.getSettings();
  if (!settings.openaiBaseUrl || !settings.openaiKey || !settings.openaiModel) {
    return json({ error: '请先在「设置」中配置 OpenAI Base URL、Key 和模型' }, 400);
  }

  // 追加用户消息（立即持久化：即使后续失败，切换页面后记录也不会丢失）
  const lastMsg = project.history[project.history.length - 1];
  if (lastMsg && lastMsg.role === 'user' && lastMsg.content === message) {
    project.history.pop(); // 上次失败重试去重
  }
  project.history.push({ role: 'user', content: message });
  project.workflow = { requirementCard: buildRequirementCard(message, project), plan: makePlan('generate'), updatedAt: Date.now() };
  await store.saveProject(project);

  await store.setChatStatus(id, { status: 'running', startedAt: Date.now(), stage: 'thinking', round: 1, note: '正在思考…', updatedAt: Date.now() });
  await maybeCompact(store, settings, project); // 长对话自动压缩早期上下文
  const messages = buildMessages(project);

  let reply;
  try {
    reply = await callChatCompletion(settings, messages);
  } catch (e) {
    await store.clearChatStatus(id);
    // 保留用户消息，并记录失败原因（便于切换页面后看到）
    project.history.push({ role: 'system', content: `⚠️ 对话调用失败：${e.message}` });
    project.updatedAt = Date.now();
    await store.saveProject(project);
    return json({ error: e.message }, 502);
  }

  project.history.push({ role: 'assistant', content: reply });
  project.updatedAt = Date.now();

  // 提取代码块 → V1 预览优先：只部署预览 Worker，自动测试，失败自修复（最多 2 轮）
  let code = extractCode(reply);
  const autoPreview = body.autoPreview !== undefined ? body.autoPreview !== false : body.autoDeploy !== false;
  let preview = null;
  let tests = null;
  let deployError = null;
  if (code) {
    project.code = code;
    try {
      const wf = await runPreviewWorkflow({ store, settings, project, message, autoPreview, repair: true });
      preview = wf.preview; tests = wf.tests; code = project.code;
      if (wf.error) deployError = wf.error;
    } catch (e) {
      deployError = e.message;
      project.history.push({ role: 'system', content: `⚠️ 代码已生成，但预览部署失败：${e.message}（生产未改动）` });
    }
  } else {
    project.workflow.plan = finishPlan(project.workflow.plan, false);
  }

  let testResult = null;
  const testSpec = extractHttpTest(reply);
  if (testSpec) {
    testResult = await executeHttpTest(testSpec);
    project.history.push({ role: 'system', content: formatTestResult(testResult, 'HTTP ') });
  }
  if (code && message) {
    await updateProjectMemory(store, settings, project, message);
  }
  project.updatedAt = Date.now();
  await store.saveProject(project);
  await store.clearChatStatus(id);
  return json({
    project, reply, code,
    deployed: false, url: project.url || '', deployError,
    previewDeployed: !!preview, previewUrl: preview ? preview.url : '', preview, tests,
    workflow: project.workflow, testResult, smokeTest: null,
  });
}

/**
 * 流式对话（递归工具循环）：
 * - SSE 逐字输出；若模型输出 test-http / MARKDOWN 工具块，系统在同一轮对话内自动执行并把结果回填给模型，
 *   模型可基于结果继续输出（修改代码、再次测试…），直到无工具调用或达到轮次上限（MAX_TOOL_ROUNDS）
 * 事件：delta（增量文本）/ tool（工具执行摘要）/ toolnote（提示）/ done / error
 */
async function streamChatAction(request, store, id) {
  const project = await store.getProject(id);
  if (!project) return json({ error: '项目不存在' }, 404);

  const body = await request.json().catch(() => ({}));
  const message = String(body.message || '').trim();
  if (!message) return json({ error: '消息不能为空' }, 400);

  const settings = await store.getSettings();
  if (!settings.openaiBaseUrl || !settings.openaiKey || !settings.openaiModel) {
    return json({ error: '请先在「设置」中配置 OpenAI Base URL、Key 和模型' }, 400);
  }

  // 用户消息立即持久化（重试去重）
  const lastMsg = project.history[project.history.length - 1];
  if (lastMsg && lastMsg.role === 'user' && lastMsg.content === message) {
    project.history.pop();
  }
  project.history.push({ role: 'user', content: message });
  project.workflow = { requirementCard: buildRequirementCard(message, project), plan: makePlan('generate'), updatedAt: Date.now() };
  project.updatedAt = Date.now();
  await store.saveProject(project);
  await store.setChatStatus(id, { status: 'running', startedAt: Date.now(), stage: 'thinking', note: '正在生成代码…', updatedAt: Date.now() });

  // P0优化：上下文压缩延后到对话结束后后台执行，不阻塞用户发消息
  let messages = buildMessages(project);

  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const MAX_TOOL_ROUNDS = Math.min(30, Math.max(2, Number(settings.maxToolRounds) || 8));
  const allToolResults = [];

  const stream = new ReadableStream({
    async start(controller) {
      const send = (event, data) => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
      };
      send('workflow', { workflow: project.workflow, stage: 'generate' });
      const taskStartedAt = Date.now();
      const MAX_TASK_MS = 600000; // 任务总时长兜底（10 分钟）
      let forcedEnd = false;
      try {
        let lastRoundText = '';
        const allRoundTexts = []; // 聚合所有轮次文本（代码可能出现在任意一轮）
        // ============ 递归工具循环 ============
        for (let round = 0; ; round++) {
          await store.setChatStatus(id, {
            status: 'running',
            startedAt: (await store.getChatStatus(id))?.startedAt || Date.now(),
            stage: 'thinking',
            round: round + 1,
            note: `第 ${round + 1} 轮生成中…`,
            updatedAt: Date.now(),
          });
          // 长会话：每轮都用最新项目代码重建上下文
          const curCtx = await store.getProject(id);
          messages = buildMessages(curCtx);
          const { response: llmRes, isResponses } = await streamChatCompletion(settings, messages);
          const reader = llmRes.body.getReader();
          let buffer = '';
          let roundText = '';
          // 可靠心跳：Promise.race 让「读流」与「20 秒定时器」竞争。
          // 即使模型长时间无输出（read 挂起），心跳分支也会定期刷新 chat-status，避免前端误判中断。
          let nextBeat = Date.now() + 20000; // 心跳绝对到期时间（数据密集也不会推迟心跳）
          while (true) {
            const raced = await Promise.race([
              reader.read().then(
                (v) => ({ type: 'data', v }),
                (e) => ({ type: 'error', e })
              ),
              new Promise((r) => setTimeout(() => r({ type: 'beat' }), Math.max(0, nextBeat - Date.now()))),
            ]);
            if (raced.type === 'beat') {
              if (Date.now() >= nextBeat) {
                nextBeat = Date.now() + 20000;
                await store.setChatStatus(id, {
                  status: 'running',
                  startedAt: taskStartedAt,
                  stage: 'thinking',
                  round: round + 1,
                  note: `第 ${round + 1} 轮生成中（已输出 ${roundText.length} 字，等待模型输出…）`,
                  updatedAt: Date.now(),
                });
                // 总时长兜底：超时强制结束，避免任务永久悬挂
                if (Date.now() - taskStartedAt > MAX_TASK_MS) {
                  forcedEnd = true;
                  try { await reader.cancel(); } catch (_) { /* ignore */ }
                  break;
                }
              }
              continue;
            }
            if (raced.type === 'error') break; // 流被 cancel 或网络错误
            const { done, value } = raced.v;
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            let idx;
            while ((idx = buffer.indexOf('\n\n')) >= 0) {
              const chunk = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              for (const line of chunk.split('\n')) {
                if (!line.startsWith('data:')) continue;
                const dataStr = line.slice(5).trim();
                if (dataStr === '[DONE]') continue;
                let evt;
                try { evt = JSON.parse(dataStr); } catch { continue; }
                let delta = '';
                if (isResponses) {
                  if (evt.type === 'response.output_text.delta' || evt.type === 'output_text.delta') {
                    delta = evt.delta || '';
                  }
                } else if (evt.choices && evt.choices[0] && evt.choices[0].delta) {
                  delta = evt.choices[0].delta.content || '';
                }
                if (delta) {
                  roundText += delta;
                  send('delta', { text: delta });
                }
              }
            }
          }
          lastRoundText = roundText;
          allRoundTexts.push(roundText);

          if (forcedEnd) {
            // 任务超时：记录中断并结束整个对话（跳过部署），避免前端永久等待
            const curT = await store.getProject(id);
            curT.history.push({
              role: 'system',
              content: `⚠️ 对话超时（超过 ${Math.round(MAX_TASK_MS / 60000)} 分钟），已自动结束；已发送的内容保留在记录中，可重新发送或拆分需求。`,
            });
            curT.updatedAt = Date.now();
            await store.saveProject(curT);
            await store.clearChatStatus(id);
            send('error', {
              error: `任务超时（${Math.round(MAX_TASK_MS / 60000)} 分钟上限），请重试或拆分需求`,
            });
            controller.close();
            return;
          }

          // 保存本论回复
          const cur = await store.getProject(id);
          cur.history.push({ role: 'assistant', content: roundText });
          cur.updatedAt = Date.now();

          // 检查工具调用
          const tests = extractAllHttpTests(roundText);
          if (!tests.length) {
            await store.saveProject(cur);
            break; // 无工具调用，结束递归
          }

          // 执行工具并回填结果
          let toolIdx = 0;
          for (const spec of tests) {
            toolIdx++;
            await store.setChatStatus(id, {
              status: 'running',
              startedAt: (await store.getChatStatus(id))?.startedAt || Date.now(),
              stage: 'tool',
              round: round + 1,
              note: `正在执行工具：${String(spec).split('\n')[0] || 'HTTP 请求'}`,
              updatedAt: Date.now(),
            });
            const r = await executeHttpTest(spec);
            allToolResults.push(r);
            cur.history.push({ role: 'system', content: formatToolResult(r, toolIdx) });
            send('tool', { result: r });
          }
          await store.saveProject(cur);

          if (round >= MAX_TOOL_ROUNDS - 1) {
            send('toolnote', { message: `已达到工具自动调用轮次上限（${MAX_TOOL_ROUNDS}），如需继续可再发一条消息` });
            break;
          }
          // 更新上下文后自动进入下一轮（递归对话的核心）
          messages = [{ role: 'system', content: SYSTEM_PROMPT }, ...cur.history.slice(-40)];
        }

        // ============ 循环结束：V1 预览部署 + 自动测试 + 自修复 ============
        await store.setChatStatus(id, {
          status: 'running',
          startedAt: (await store.getChatStatus(id))?.startedAt || Date.now(),
          stage: 'preview',
          round: 0,
          note: '正在部署预览并自动测试…',
          updatedAt: Date.now(),
        });
        const cur = await store.getProject(id);
        if (!cur.workflow) cur.workflow = project.workflow;
        let deployError = null;
        let preview = null;
        let tests = null;
        const fullReply = allRoundTexts.join('\n');
        let code = extractCode(fullReply);
        const autoPreview = body.autoPreview !== undefined ? body.autoPreview !== false : body.autoDeploy !== false;
        if (code) {
          cur.code = code;
          try {
            const wf = await runPreviewWorkflow({
              store, settings, project: cur, message, autoPreview, repair: true,
              send: (stage, data) => send('workflow', { stage, ...data }),
            });
            preview = wf.preview; tests = wf.tests; code = cur.code;
            if (wf.error) deployError = wf.error;
          } catch (e) {
            deployError = e.message;
            cur.history.push({ role: 'system', content: `⚠️ 代码已生成，但预览部署失败：${e.message}（生产未改动）` });
          }
          if (message) await updateProjectMemory(store, settings, cur, message);
        } else {
          cur.workflow.plan = finishPlan(cur.workflow.plan, false);
        }
        cur.updatedAt = Date.now();
        await store.saveProject(cur);
        await store.clearChatStatus(id);
        send('workflow', { workflow: cur.workflow, preview, tests, stage: 'confirm' });
        send('done', {
          reply: fullReply,
          code,
          deployed: false,
          url: cur.url || '',
          deployError,
          previewDeployed: !!preview,
          previewUrl: preview ? preview.url : '',
          preview,
          tests,
          workflow: cur.workflow,
          testResult: allToolResults.length ? allToolResults[allToolResults.length - 1] : null,
          project: cur,
        });

        controller.close();
      } catch (e) {
        try {
          const cur = await store.getProject(id);
          cur.history.push({ role: 'system', content: `⚠️ 对话中断：${e.message}` });
          cur.updatedAt = Date.now();
          await store.saveProject(cur);
        } catch (_) { /* ignore */ }
        await store.clearChatStatus(id);
        send('error', { error: e.message });
        controller.close();
      }
    },
  });

  const response = new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
    },
  });

  // P0优化：上下文压缩在 stream 关闭后后台执行（不阻塞对话响应）
  // Cloudflare Workers 环境中 ctx 通过闭包捕获，waitUntil 保持 request 生命周期
  try {
    const freshProject = await store.getProject(id);
    if (freshProject) await maybeCompact(store, settings, freshProject);
  } catch (_) { /* compact failure should never block the response */ }

  return response;
}

/**
 * 更新项目功能记忆：部署成功后把本次需求与功能变更并入项目简介。
 * 优先用 LLM 整合摘要，失败时降级为只记录需求更新列表。
 */
async function updateProjectMemory(store, settings, project, userMessage) {
  // 兼容旧格式：doc 优先，旧 summary/updates 回退
  const oldMemory = project.memory || {};
  const oldDoc = oldMemory.doc || oldMemory.summary || '（暂无记录）';
  const oldUpdates = (oldMemory.updates || []).map((u) => `${new Date(u.at).toLocaleString()}：${u.text}`).join('\n');
  const prompt = [
    {
      role: 'system',
      content:
        '你是项目记忆维护者。根据「旧记忆文档」「本次用户需求」「当前代码」，输出更新后的详细项目记忆文档（Markdown），必须包含：## 一、需求（用户核心需求，保留历史并合并新增）## 二、功能（已实现功能清单，逐条说明）## 三、技术信息（路由、外部依赖、关键实现与注意事项）## 四、变更记录（保留历史，末尾追加本次：时间+需求+改动）。要求详细准确，作为后续代码生成的依据，600 字以内，不要输出代码。',
    },
    {
      role: 'user',
      content: `旧记忆文档：\n${oldDoc}\n\n旧更新记录：\n${oldUpdates || '（无）'}\n\n本次用户需求：\n${String(userMessage || '').slice(0, 300)}\n\n当前项目代码开头（供参考）：\n${String(project.code || '').slice(0, 1500)}`,
    },
  ];
  try {
    const doc = await callChatCompletion(settings, prompt);
    project.memory = { doc: String(doc || '').slice(0, 3000), updatedAt: Date.now() };
  } catch (_) {
    // 降级：在记忆文档末尾追加变更记录
    const append = `\n- ${new Date().toLocaleString()}：${String(userMessage || '').slice(0, 200)}`;
    project.memory = {
      doc: `${oldDoc}${oldUpdates ? '' : ''}\n\n## 变更记录（降级追加）${append}`.slice(0, 3000),
      updatedAt: Date.now(),
    };
  }
}

/** 上下文参数：早期对话压缩后只保留最近 N 条完整消息 */
const CONTEXT_KEEP = 20;
const COMPACT_THRESHOLD = 35;

/** 组装 LLM 上下文：系统提示词 + 当前项目代码 + 历史（长会话锚定当前代码状态，支持压缩摘要） */
function buildMessages(project) {
  const history = project.history || [];
  const messages = [
    { role: 'system', content: SYSTEM_PROMPT },
    {
      role: 'system',
      content: `当前项目代码（${project.workerName || ''}，修改请基于此代码，这是最新工作副本）：
\`\`\`javascript
${project.code || '(暂无代码)'}
\`\`\``,
    },
  ];
  // 注入项目详细记忆（需求/功能/技术信息），作为后续代码生成的依据
  if (project.memory && (project.memory.doc || project.memory.summary)) {
    messages.push({
      role: 'system',
      content: `【项目功能记忆：后续代码生成的依据，请据此理解项目并继续开发】\n${project.memory.doc || project.memory.summary}`,
    });
  }

  if (project.compacted && project.compacted.summary) {
    // 早期对话已压缩为摘要，保留要点；最近消息完整保留
    messages.push({
      role: 'system',
      content: `以下是更早对话的压缩摘要（约 ${project.compacted.count || 0} 条消息，请始终遵守其中的用户需求与已完成/遗留事项）：\n${project.compacted.summary}`,
    });
    messages.push(...history.slice(-CONTEXT_KEEP));
  } else {
    messages.push(...history.slice(-40));
  }
  return messages;
}

/**
 * 上下文压缩：历史消息过多时，把早期消息交给 LLM 生成要点摘要存入 project.compacted。
 * history 本身完整保留（供 UI 展示），仅 LLM 上下文使用压缩版，防止长对话遗忘早期需求。
 */
async function maybeCompact(store, settings, project) {
  const history = project.history || [];
  if (history.length <= COMPACT_THRESHOLD) return false;
  const old = history.slice(0, history.length - CONTEXT_KEEP);
  if (!old.length) return false;
  const text = old
    .map((m) => `[${m.role}] ${String(m.content || '').slice(0, 300)}`)
    .join('\n')
    .slice(0, 8000);
  const summaryPrompt = [
    {
      role: 'system',
      content:
        '你是一个对话摘要器。请把下面的对话压缩成中文要点摘要，必须保留：1) 用户的核心需求与约束（尤其早期提过、后续容易遗忘的需求）；2) 已完成的功能与改动（解决了哪些问题）；3) 当前代码状态；4) 待办/遗留问题。不要输出代码，控制在 250 字以内。',
    },
    { role: 'user', content: text },
  ];
  try {
    const summary = await callChatCompletion(settings, summaryPrompt);
    project.compacted = { at: Date.now(), summary: String(summary).slice(0, 800), count: old.length };
    project.updatedAt = Date.now();
    await store.saveProject(project);
    return true;
  } catch (e) {
    console.error('[compact]', e && e.message);
    return false;
  }
}

/** 上一已部署（生产）版本代码，用于差异对比 */
function lastDeployedCode(project) {
  const versions = (project.versions || []).filter((v) => v.deployed && !v.preview);
  return versions.length ? versions[versions.length - 1].code || '' : '';
}

/** 正式部署确认信息：项目/目标/行数/差异/预览测试结果 */
function confirmationInfo(project, settings, code, actionLabel) {
  const targetCode = code || project.code || '';
  const diff = diffSummary(lastDeployedCode(project), targetCode);
  const subdomain = (settings && settings.cfSubdomain) || '';
  return {
    action: actionLabel || '正式部署',
    projectName: project.name,
    workerName: project.workerName,
    targetUrl: project.url || (subdomain ? `https://${project.workerName}.${subdomain}.workers.dev` : `${project.workerName}.workers.dev`),
    lines: targetCode ? targetCode.split('\n').length : 0,
    diff,
    diffText: formatDiffSummary(diff),
    previewUrl: (project.preview && project.preview.url) || '',
    previewTests: project.preview && project.preview.tests
      ? {
          passed: !!project.preview.tests.passed,
          passCount: project.preview.tests.passCount || 0,
          warnCount: project.preview.tests.warnCount || 0,
          failCount: project.preview.tests.failCount || 0,
          testedAt: project.preview.tests.testedAt || null,
        }
      : null,
    requirementCard: (project.workflow && project.workflow.requirementCard) || null,
  };
}

/** 手动正式部署：必须带 confirm:true，否则只返回确认信息不部署 */
async function deployAction(request, store, id) {
  const project = await store.getProject(id);
  if (!project) return json({ error: '项目不存在' }, 404);
  const body = await request.json().catch(() => ({}));
  const settings = await store.getSettings();
  if (body.confirm !== true) {
    return json({ needsConfirm: true, confirmation: confirmationInfo(project, settings, project.code, '正式部署') });
  }
  const oauth = await store.getOAuth();
  const hasCred = (oauth && oauth.accessToken) || (settings.cfToken && settings.cfAccountId);
  if (!hasCred) {
    return json({ error: '请先在「设置」中完成 Cloudflare 在线登录，或填写 API Token + Account ID' }, 400);
  }
  if (!project.code) return json({ error: '项目还没有可部署的代码' }, 400);
  try {
    const r = await doDeploy(store, settings, project, '手动部署');
    project.url = r.url;
    project.deployed = true;
    project.deployedAt = Date.now();
    project.updatedAt = Date.now();
    if (project.workflow) {
      project.workflow.plan = setPlanStep(project.workflow.plan, 'confirm', 'done');
      project.workflow.updatedAt = Date.now();
    }
    project.history.push({ role: 'system', content: `✅ 已正式部署到：${r.url}` });
    pushVersion(project, '手动部署', r.url);
    await store.saveProject(project);
    return json({ project, url: r.url });
  } catch (e) {
    return json({ error: e.message }, 502);
  }
}

/** 手动预览部署+自动测试（不自修复、不触碰生产） */
async function previewAction(store, id) {
  const project = await store.getProject(id);
  if (!project) return json({ error: '项目不存在' }, 404);
  if (!project.code) return json({ error: '项目还没有可部署的代码' }, 400);
  const settings = await store.getSettings();
  if (!project.workflow) {
    project.workflow = { requirementCard: buildRequirementCard(project.description || project.name, project), plan: makePlan('static'), updatedAt: Date.now() };
  }
  try {
    const wf = await runPreviewWorkflow({ store, settings, project, message: '手动预览', autoPreview: true, repair: false });
    project.updatedAt = Date.now();
    await store.saveProject(project);
    return json({ project, preview: wf.preview, tests: wf.tests, workflow: project.workflow, error: wf.error || null });
  } catch (e) {
    return json({ error: e.message }, 502);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * V1 预览工作流：静态检查 → 预览部署 → 自动测试 → 失败自修复（最多 2 轮）。
 * 只部署 <workerName>-preview，绝不触碰生产 Worker 与 project.url/deployed。
 */
async function runPreviewWorkflow({ store, settings, project, message, autoPreview = true, repair = true, send }) {
  if (!project.workflow) {
    project.workflow = { requirementCard: buildRequirementCard(message, project), plan: makePlan('generate'), updatedAt: Date.now() };
  }
  const emit = (stage) => { try { send && send(stage, { workflow: project.workflow, preview: project.preview || null }); } catch (_) { /* ignore */ } };
  let plan = setPlanStep(project.workflow.plan, 'generate', 'done');
  plan = setPlanStep(plan, 'static', 'running');
  project.workflow.plan = plan;
  project.workflow.updatedAt = Date.now();
  emit('static');

  let check = staticCheck(project.code);
  project.workflow.staticCheck = check;
  if (!autoPreview) {
    project.workflow.plan = finishPlan(setPlanStep(plan, 'static', check.ok ? 'done' : 'failed'), check.ok);
    project.history.push({ role: 'system', content: check.ok ? '🔎 静态检查通过（未开启自动预览，生产未改动）' : `🔎 静态检查未通过：${check.issues.join('；')}` });
    return { preview: null, tests: null, staticCheck: check, error: check.ok ? null : check.issues.join('；') };
  }

  const previewName = previewWorkerName(project.workerName);
  let preview = null;
  let tests = null;
  let repairRounds = 0;
  let lastError = null;

  for (let round = 0; round <= 2; round++) {
    check = staticCheck(project.code);
    project.workflow.staticCheck = check;
    project.workflow.plan = setPlanStep(project.workflow.plan, 'static', check.ok ? 'done' : 'failed');
    if (!check.ok) {
      lastError = `静态检查未通过：${check.issues.join('；')}`;
      tests = { passed: false, passCount: 0, warnCount: 0, failCount: check.issues.length, results: check.issues.map((i) => ({ route: '(静态检查)', verdict: 'fail', error: i })), testedAt: Date.now() };
    } else {
      project.workflow.plan = setPlanStep(project.workflow.plan, 'preview', 'running');
      emit('preview');
      try {
        const r = await deployToScript(store, settings, previewName, project.code, { previewDomain: true });
        preview = { workerName: previewName, url: r.url, workersDevUrl: r.workersDevUrl || '', customDomain: r.customDomain || '', domainError: r.domainError || '', testedAt: null, tests: null, repairRounds };
        project.preview = preview;
        project.workflow.plan = setPlanStep(project.workflow.plan, 'preview', 'done');
        project.workflow.plan = setPlanStep(project.workflow.plan, 'test', 'running');
        emit('test');
        tests = await runPreviewTests(r.url, project.code);
        preview.tests = tests;
        preview.testedAt = tests.testedAt;
        preview.repairRounds = repairRounds;
        project.preview = preview;
        project.workflow.plan = setPlanStep(project.workflow.plan, 'test', tests.passed ? 'done' : 'failed');
        lastError = tests.passed ? null : `自动测试 ${tests.failCount} 项未通过`;
      } catch (e) {
        lastError = e.message;
        project.workflow.plan = setPlanStep(project.workflow.plan, 'preview', 'failed');
        tests = null;
        break;
      }
    }
    emit('test');
    if (tests && tests.passed) break;
    if (!repair || round >= 2) break;
    // 自修复：把失败信息回喂模型，最多 2 轮
    repairRounds++;
    project.history.push({ role: 'system', content: `🛠️ 预览测试未通过，正在自动修复（第 ${repairRounds}/2 轮）…` });
    emit('repair');
    try {
      const failText = tests ? formatTestChecklist(tests) : lastError;
      const reply = await callChatCompletion(settings, [
        { role: 'system', content: SYSTEM_PROMPT },
        {
          role: 'user',
          content: `下面这个 Cloudflare Worker 预览测试失败，请修复后输出完整代码（只输出一个 javascript 代码块，不要解释）。\n需求卡：${JSON.stringify(project.workflow.requirementCard || {})}\n失败信息：\n${failText}\n当前代码：\n\`\`\`javascript\n${project.code}\n\`\`\``,
        },
      ]);
      const fixed = extractCode(reply);
      if (!fixed || fixed === project.code) { lastError = '自修复未产生新代码，已停止'; break; }
      project.code = fixed;
      project.history.push({ role: 'assistant', content: reply });
    } catch (e) {
      lastError = `自修复调用失败：${e.message}`;
      break;
    }
  }

  const ok = !!(tests && tests.passed);
  project.workflow.plan = finishPlan(project.workflow.plan, ok);
  project.workflow.updatedAt = Date.now();
  if (preview) {
    project.history.push({ role: 'system', content: `🧪 预览已部署（未上线生产）：${preview.url}` });
    if (tests) project.history.push({ role: 'system', content: formatTestChecklist(tests) });
    if (!ok) project.history.push({ role: 'system', content: `⚠️ 预览测试未通过${repair ? `（已自修复 ${repairRounds} 轮）` : ''}，已停下等待人工确认，生产未改动。` });
    pushVersion(project, String(message || '预览部署').slice(0, 40) || '预览部署', preview.url, { deployed: false, preview: true });
  } else if (lastError) {
    project.history.push({ role: 'system', content: `⚠️ 预览部署失败：${lastError}（生产未改动）` });
  }
  emit('confirm');
  return { preview, tests, staticCheck: check, repairRounds, error: ok ? null : lastError };
}

/** 部署到指定脚本名并返回 workers.dev 地址 */
async function deployToScript(store, settings, scriptName, code, opts = {}) {
  const cred = await getCredentials(store, settings);
  if (!settings.cfSubdomain) {
    const sd = await getAccountSubdomain(cred.token, cred.accountId);
    settings.cfSubdomain = sd;
    await store.saveSettings(settings);
  }
  await deployWorker({ cfToken: cred.token, accountId: cred.accountId, scriptName, code });
  const workersDevUrl = `https://${scriptName}.${settings.cfSubdomain}.workers.dev`;
  if (opts.previewDomain) {
    // 预览绑自定义域名：构建器 fetch 同账号 workers.dev 会被 1042 拦截，自定义域名可正常自动测试
    const suffix = settings.previewDomainSuffix || 'logg.click';
    const hostname = `${scriptName}.${suffix}`;
    try {
      await attachCustomDomain(cred.token, cred.accountId, hostname, scriptName, suffix);
      return { url: `https://${hostname}`, workersDevUrl, customDomain: hostname };
    } catch (e) {
      return { url: workersDevUrl, workersDevUrl, domainError: e.message };
    }
  }
  return { url: workersDevUrl, workersDevUrl };
}

/** 执行生产部署 */
async function doDeploy(store, settings, project, note) {
  return deployToScript(store, settings, project.workerName, project.code);
}
