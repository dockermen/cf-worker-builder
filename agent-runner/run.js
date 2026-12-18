/**
 * 执行器薄壳（GitHub Actions / CNB 共用）
 * - 拉取任务（令牌走请求头，不进 URL/日志；上报带 HMAC 签名）
 * - mode=agent → 启动 agent-core；否则走 legacy 旧对话循环（兼容）
 * - 自更新引导：任务可带 agentBundle {version, sha256, files:[{path,url,sha256}]}
 *   薄壳下载并校验哈希后落盘到 .agent-core-update/ 再导入；无 bundle 时用仓库内 agent-core。
 *   这样同步一次薄壳后，后续 agent-core 更新可由构建器下发，无需再改执行器仓库。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TASK_ID = process.env.TASK_ID || '';
const TASK_TOKEN = process.env.TASK_TOKEN || '';
const BASE_URL = String(process.env.BUILDER_BASE_URL || '').replace(/\/+$/, '');
const RUNNER_VERSION = '1.2.0';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(`[runner ${TASK_ID.slice(0, 8)}]`, ...a);

// ---- 代理（CNB 场景）：构建器/Cloudflare 走代理，模型直连 ----
const CLASH_PROXY = String(process.env.CLASH_PROXY || '').trim();
let proxiedFetch = fetch;
if (CLASH_PROXY) {
  try {
    const { ProxyAgent } = await import('undici');
    const agent = new ProxyAgent(CLASH_PROXY);
    proxiedFetch = (url, opts = {}) => fetch(url, { ...opts, dispatcher: agent });
    let ok = false;
    for (let i = 0; i < 4 && !ok; i++) {
      try {
        const probe = await proxiedFetch(`${BASE_URL}/api/auth/check`, { signal: AbortSignal.timeout(12000) });
        ok = probe.status < 500;
      } catch { if (i < 3) await sleep(3000); }
    }
    if (!ok) { proxiedFetch = fetch; log('代理健康检查失败，降级直连'); }
    else log('已启用代理（构建器/Cloudflare 走代理，模型直连）');
  } catch (e) {
    proxiedFetch = fetch;
    log('代理未生效（undici 不可用），直连:', e.message);
  }
}

function sign(bodyText) {
  return crypto.createHmac('sha256', TASK_TOKEN).update(bodyText).digest('hex');
}

async function postJson(pathname, payload, tries = 3) {
  const bodyText = JSON.stringify(payload);
  let lastErr;
  for (let i = 0; i < tries; i++) {
    try {
      const res = await proxiedFetch(`${BASE_URL}${pathname}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-task-token': TASK_TOKEN,
          'x-runner-version': RUNNER_VERSION,
          'x-task-signature': sign(bodyText),
        },
        body: bodyText,
      });
      if (res.ok) return await res.json().catch(() => ({}));
      lastErr = new Error(`HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
      if (res.status === 401 || res.status === 404) break;
    } catch (e) { lastErr = e; }
    await sleep(2000 * (i + 1));
  }
  throw lastErr || new Error('POST 失败');
}

async function fetchTask() {
  let lastErr;
  for (let i = 0; i < 3; i++) {
    try {
      const res = await proxiedFetch(`${BASE_URL}/api/tasks/${TASK_ID}`, {
        headers: { 'x-task-token': TASK_TOKEN, 'x-runner-version': RUNNER_VERSION },
      });
      if (!res.ok) throw new Error(`拉取任务失败 HTTP ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
      return await res.json();
    } catch (e) { lastErr = e; log(`拉取任务失败（${i + 1}/3）:`, e.message); await sleep(3000 * (i + 1)); }
  }
  throw lastErr;
}

/** 自更新：下载构建器下发的 agent-core 文件并校验 sha256，返回入口模块路径或 null */
async function maybeSelfUpdate(task) {
  const bundle = task && task.agentBundle;
  if (!bundle || !Array.isArray(bundle.files) || !bundle.files.length) return null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-core-update-'));
  for (const f of bundle.files) {
    const rel = String(f.path || '').replace(/^\/+/, '');
    if (!rel || rel.includes('..')) throw new Error(`agentBundle 路径非法: ${rel}`);
    const url = String(f.url || '').startsWith('http') ? f.url : `${BASE_URL}${f.url}`;
    const res = await proxiedFetch(url, { headers: { 'x-task-token': TASK_TOKEN } });
    if (!res.ok) throw new Error(`agentBundle 下载失败 ${rel}: HTTP ${res.status}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const hash = crypto.createHash('sha256').update(buf).digest('hex');
    if (f.sha256 && hash !== f.sha256) throw new Error(`agentBundle 校验失败: ${rel}`);
    const dest = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, buf);
  }
  log(`agent-core 自更新完成: v${bundle.version || '?'}（${bundle.files.length} 文件，哈希校验通过）`);
  return path.join(dir, 'index.js');
}

async function runAgentMode(task) {
  const entry = (await maybeSelfUpdate(task).catch((e) => { log('自更新失败，回退仓库内 agent-core:', e.message); return null; }))
    || new URL('../agent-core/index.js', import.meta.url).pathname;
  const core = await import(entry);
  log(`Agent 模式启动: core v${core.AGENT_CORE_VERSION || '?'} runner v${RUNNER_VERSION}`);

  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-workspace-'));
  let eventBuffer = [];
  let flushTimer = null;
  let ackCommandIds = [];
  let latestUsage = null;
  let latestNote = '';
  const flushEvents = async () => {
    if (!eventBuffer.length && !ackCommandIds.length) return;
    const batch = eventBuffer; eventBuffer = [];
    const ackSnapshot = [...new Set(ackCommandIds)];
    try {
      await postJson(`/api/tasks/${TASK_ID}/events`, { events: batch, runnerVersion: RUNNER_VERSION, ackCommandIds: ackSnapshot }, 2);
      ackCommandIds = ackCommandIds.filter((id) => !ackSnapshot.includes(id));
    } catch (e) { log('事件上报失败（忽略）:', e.message); }
  };
  const onEvent = (event) => {
    if (event && event.commandId) ackCommandIds.push(String(event.commandId));
    if (event && event.detail && event.detail.commandId) ackCommandIds.push(String(event.detail.commandId));
    const usage = (event && event.usage) || (event && event.detail && event.detail.usage);
    if (usage && (usage.steps != null || usage.tokensUsed != null)) {
      latestUsage = { steps: Number(usage.steps) || 0, tokensUsed: Number(usage.tokensUsed) || 0 };
    } else if (event && (event.step != null || event.tokensUsed != null)) {
      latestUsage = { steps: Number(event.step) || 0, tokensUsed: Number(event.tokensUsed) || 0 };
    }
    if (event && (event.summary || event.note)) latestNote = String(event.summary || event.note).slice(0, 200);
    eventBuffer.push(event);
    // KV 写优化：事件合并窗口 3s→10s（每批构建器只写一次 task）；
    // 指令采纳/暂停/提问/审批/终态等重要事件立即上报，不等窗口。
    const IMPORTANT = ['steer', 'command_ack', 'pause', 'resume', 'cancel', 'cancelled',
      'question', 'waiting_input', 'approval', 'waiting_approval', 'done', 'error', 'budget'];
    if (eventBuffer.length >= 20 || IMPORTANT.includes(String(event && event.type || ''))) flushEvents().catch(() => {});
    else if (!flushTimer) flushTimer = setTimeout(() => { flushTimer = null; flushEvents().catch(() => {}); }, 10000);
  };

  let pendingCommands = [];
  const pendingCommandIds = new Set();
  let lastHeartbeatAt = 0;
  const heartbeat = async () => {
    lastHeartbeatAt = Date.now();
    try {
      const ackSnapshot = [...new Set(ackCommandIds)];
      const r = await postJson(`/api/tasks/${TASK_ID}/heartbeat`, {
        runnerVersion: RUNNER_VERSION,
        note: latestNote || 'Agent 执行中',
        ...(latestUsage ? { usage: latestUsage, steps: latestUsage.steps, tokensUsed: latestUsage.tokensUsed } : {}),
        ...(ackSnapshot.length ? { ackCommandIds: ackSnapshot } : {}),
      }, 1);
      if (ackSnapshot.length) ackCommandIds = ackCommandIds.filter((id) => !ackSnapshot.includes(id));
      if (Array.isArray(r.commands)) {
        for (const cmd of r.commands) {
          if (cmd && cmd.id) {
            if (!pendingCommandIds.has(cmd.id)) { pendingCommandIds.add(cmd.id); pendingCommands.push(cmd); }
          } else if (cmd) pendingCommands.push(cmd);
        }
      }
    } catch { /* 心跳失败不中断任务 */ }
  };
  const beat = setInterval(heartbeat, 15000);
  beat.unref?.();
  await heartbeat();

  // 路由 fetch：模型域名直连，其余（构建器/Cloudflare/目标站）走代理
  let modelHost = '';
  try { modelHost = new URL(task.settings?.openaiBaseUrl || '').host; } catch { /* ignore */ }
  const routedFetch = (url, opts) => {
    try { if (modelHost && new URL(url).host === modelHost) return fetch(url, opts); } catch { /* ignore */ }
    return proxiedFetch(url, opts);
  };

  // 预览部署回调：复用构建器 deploy/workflow 逻辑，预览域名 logg.click 子域
  const previewDeploy = async ({ code, workerName }) => {
    const { deployWorker, attachCustomDomain } = await import('../src/deploy.js');
    const { previewWorkerName, runPreviewTests } = await import('../src/workflow.js');
    const previewName = previewWorkerName(workerName || task.workerName);
    await deployWorker({ cfToken: task.cf.token, accountId: task.cf.accountId, scriptName: previewName, code, fetchImpl: proxiedFetch });
    const suffix = task.previewDomainSuffix || 'logg.click';
    let url = `https://${previewName}.${task.cf.subdomain}.workers.dev`;
    try {
      await attachCustomDomain(task.cf.token, task.cf.accountId, `${previewName}.${suffix}`, previewName, suffix, proxiedFetch);
      url = `https://${previewName}.${suffix}`;
    } catch (e) { log('预览自定义域名绑定失败，回退 workers.dev:', e.message); }
    const tests = await runPreviewTests(url, code, proxiedFetch).catch(() => null);
    return { url, tests };
  };

  // KV 写优化：检查点上报节流（45 秒窗内只保留最新，尾随补发；结果回传前强制补发）
  let pendingCheckpoint = null;
  let lastCheckpointPostAt = 0;
  let checkpointTimer = null;
  const postCheckpoint = async () => {
    if (!pendingCheckpoint) return;
    const cp = pendingCheckpoint; pendingCheckpoint = null;
    lastCheckpointPostAt = Date.now();
    try { await postJson(`/api/tasks/${TASK_ID}/checkpoint`, { checkpoint: cp }, 2); } catch { /* ignore */ }
  };
  const onCheckpoint = async (cp) => {
    pendingCheckpoint = cp;
    const wait = 45000 - (Date.now() - lastCheckpointPostAt);
    if (wait <= 0) { await postCheckpoint(); return; }
    if (!checkpointTimer) {
      checkpointTimer = setTimeout(() => { checkpointTimer = null; postCheckpoint().catch(() => {}); }, wait);
      checkpointTimer.unref?.();
    }
  };

  try {
    const result = await core.runAgent(task, {
      workspaceDir,
      fetchImpl: routedFetch,
      onEvent,
      onCheckpoint,
      // 指令轮询节流：8 秒内已心跳过则只取本地队列（15 秒定时心跳负责收集新指令，
      // 插话最迟一个心跳周期内送达）；等待答复时 core 高频轮询也不会放大请求。
      pollCommands: async () => {
        if (Date.now() - lastHeartbeatAt >= 8000) await heartbeat();
        const c = pendingCommands; pendingCommands = [];
        for (const cmd of c) if (cmd && cmd.id) pendingCommandIds.delete(cmd.id);
        return c;
      },
      previewDeploy: task.cf && task.cf.token ? previewDeploy : undefined,
    });
    if (checkpointTimer) { clearTimeout(checkpointTimer); checkpointTimer = null; }
    await postCheckpoint();
    await flushEvents();
    await postJson(`/api/tasks/${TASK_ID}/result`, {
      reply: result.reply || '',
      code: result.code || null,
      files: result.files || null,
      previewUrl: result.previewUrl || '',
      tests: result.tests || null,
      cancelled: result.stoppedReason === 'cancelled',
      stoppedReason: result.stoppedReason || '',
      ackCommandIds: [...new Set(ackCommandIds)],
      deployError: result.ok || String(result.stoppedReason || '').startsWith('budget_') || result.stoppedReason === 'acceptance_failed'
        ? null : (result.stoppedReason || 'Agent 未完成'),
      agent: {
        todos: result.todos || [], steps: result.steps || 0, tokensUsed: result.tokensUsed || 0,
        diff: result.diff || '', changedFiles: (result.changedFiles || []).map((f) => f.path || f),
        protocol: result.protocol || '', stoppedReason: result.stoppedReason || '',
        runnerVersion: RUNNER_VERSION, coreVersion: core.AGENT_CORE_VERSION || '',
      },
    }, 4);
    log('Agent 任务完成并已回传');
  } finally {
    clearInterval(beat);
    await flushEvents().catch(() => {});
  }
}

async function main() {
  if (!TASK_ID || !TASK_TOKEN || !BASE_URL) throw new Error('缺少环境变量 TASK_ID / TASK_TOKEN / BUILDER_BASE_URL');
  const task = await fetchTask();
  if (task.mode === 'agent') {
    await runAgentMode(task);
  } else {
    globalThis.__BUILDER_TASK__ = task;
    await import('./legacy.js');
  }
}

main().catch(async (e) => {
  console.error('[runner] 任务失败:', e && e.message ? e.message : e);
  try { await postJson(`/api/tasks/${TASK_ID}/result`, { error: String((e && e.message) || e).slice(0, 500) }, 2); }
  catch { process.exit(1); }
}).finally(() => setTimeout(() => process.exit(0), 3000));
