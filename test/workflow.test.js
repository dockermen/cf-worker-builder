import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRequirementCard, makePlan, previewWorkerName, staticCheck,
  buildTestChecklist, runPreviewTests, diffSummary, formatDiffSummary,
} from '../src/workflow.js';

test('需求卡推导路由/存储/登录/风险', () => {
  const card = buildRequirementCard('做一个带登录的收藏 API，GET /api/list 保存到 KV', { code: '' });
  assert.ok(card.routes.includes('/api/list'));
  assert.match(card.storage, /持久化/);
  assert.match(card.login, /登录/);
  assert.equal(card.risk, '高');
  assert.ok(card.acceptance.length >= 3);
});

test('计划清单六步且状态正确', () => {
  const plan = makePlan('preview');
  assert.equal(plan.length, 6);
  assert.equal(plan[0].status, 'done');
  assert.equal(plan.find((s) => s.key === 'preview').status, 'running');
  assert.equal(plan.find((s) => s.key === 'confirm').status, 'pending');
});

test('预览 Worker 命名', () => {
  assert.equal(previewWorkerName('weather-ab12'), 'weather-ab12-preview');
  assert.equal(previewWorkerName('weather-ab12-preview'), 'weather-ab12-preview');
});

test('静态检查拦截无入口与硬编码密钥', () => {
  assert.equal(staticCheck('export default { async fetch() { return new Response("ok") } }').ok, true);
  assert.equal(staticCheck('const x = 1').ok, false);
  assert.equal(staticCheck('export default { async fetch() {} } const k="sk-1234567890abcdefghij"').ok, false);
});

test('测试清单提取路由且只用 GET', () => {
  const code = `export default { async fetch(req){ const url=new URL(req.url); if(url.pathname==='/api/hello') return Response.json({}); return new Response('hi') } }`;
  const list = buildTestChecklist(code, 'https://x-preview.example.workers.dev');
  assert.deepEqual(list.map((x) => x.route), ['/', '/api/hello']);
  assert.ok(list.every((x) => x.method === 'GET'));
});

test('自动测试通过/失败判定与重试', async () => {
  const code = `export default { async fetch(req){ const url=new URL(req.url); if(url.pathname==='/api/hello') return Response.json({}); return new Response('hi') } }`;
  let rootCalls = 0;
  const okFetch = async (url) => {
    if (url.endsWith('.workers.dev') && ++rootCalls < 2) return new Response('nf', { status: 404 });
    return new Response('ok', { status: 200 });
  };
  const ok = await runPreviewTests('https://x-preview.example.workers.dev', code, okFetch, { waitMs: 0, retryMs: 0 });
  assert.equal(ok.passed, true);
  assert.equal(ok.passCount, 2);

  const bad = await runPreviewTests('https://x-preview.example.workers.dev', code,
    async () => new Response('err', { status: 500 }), { waitMs: 0, retryMs: 0, maxAttempts: 2 });
  assert.equal(bad.passed, false);
  assert.equal(bad.failCount, 2);
});

test('差异摘要增删行与路由变化', () => {
  const oldCode = "export default {\n async fetch(req){ const url=new URL(req.url); if(url.pathname==='/old') return new Response('o'); return new Response('hi') }\n}";
  const newCode = "export default {\n async fetch(req){ const url=new URL(req.url); if(url.pathname==='/new') return new Response('n'); return new Response('hi') }\n // extra\n}";
  const diff = diffSummary(oldCode, newCode);
  assert.ok(diff.added >= 1 && diff.removed >= 1);
  assert.ok(diff.routesAdded.includes('/new'));
  assert.ok(diff.routesRemoved.includes('/old'));
  assert.match(formatDiffSummary(diff), /新增/);
  assert.equal(diffSummary(newCode, newCode).changed, false);
});


test('需求卡过滤假路由（字段名拼接/前缀残片）', () => {
  const card = buildRequirementCard('做待办应用，字段 /title/done/createdAt，接口 /api/todos 和 /api/', { code: '' });
  assert.ok(card.routes.includes('/api/todos'));
  assert.equal(card.routes.includes('/title/done/createdAt'), false);
  assert.equal(card.routes.includes('/api/'), false);
});
