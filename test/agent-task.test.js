/**
 * Agent 任务协议修复单测：指令独立 KV key 防并发覆盖、steer ack、预算停机状态、
 * usage 实时更新、默认 token 上限、todo 合并、事件 tool 透传。
 * 运行：node test/agent-task.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeBudget, normalizeAgentEvent, mergeTodos, mergeEvents, applyEventToTask,
  resolveAgentFinalStatus, publicAgentTask, DEFAULT_AGENT_BUDGET,
} from '../src/agent-task.js';
import { makeStore } from '../src/store.js';
import { isPlausibleRoute, extractRoutes } from '../src/tools.js';
import { json } from '../src/util.js';

function mockKv() {
  const map = new Map();
  return {
    map,
    async get(key, type) {
      const v = map.get(key);
      if (v == null) return null;
      return type === 'json' ? JSON.parse(v) : v;
    },
    async put(key, value) { map.set(key, String(value)); },
    async delete(key) { map.delete(key); },
    async list({ prefix = '', limit = 1000, cursor } = {}) {
      const names = [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = names.slice(start, start + limit);
      const complete = start + limit >= names.length;
      return {
        keys: page.map((name) => ({ name })),
        list_complete: complete,
        ...(complete ? {} : { cursor: String(start + limit) }),
      };
    },
  };
}

test('默认预算：40 步 / 30 分钟 / 250000 token；显式值尊重，0 不限，留空回默认', () => {
  assert.equal(DEFAULT_AGENT_BUDGET.maxTokens, 250000);
  const d = normalizeBudget(null, null);
  assert.deepEqual([d.maxSteps, d.maxMs, d.maxTokens], [40, 30 * 60 * 1000, 250000]);
  // 旧设置 maxTokens=null（旧版不限）迁移到新默认
  assert.equal(normalizeBudget(null, { maxTokens: null }).maxTokens, 250000);
  // 用户显式设值尊重
  assert.equal(normalizeBudget(null, { maxTokens: 100000 }).maxTokens, 100000);
  assert.equal(normalizeBudget({ maxTokens: 150000 }, { maxTokens: 100000 }).maxTokens, 150000);
  // 显式 0 = 不限且持久语义保留
  assert.equal(normalizeBudget({ maxTokens: 0 }, null).maxTokens, 0);
  assert.equal(normalizeBudget(null, { maxTokens: 0 }).maxTokens, 0);
  // 留空 = 默认
  assert.equal(normalizeBudget({ maxTokens: '' }, { maxTokens: 0 }).maxTokens, 250000);
});

test('事件 detail 摊平：tool/commandId/usage/todos/note 透传', () => {
  const ev = normalizeAgentEvent({
    seq: 5, ts: 1, type: 'tool', summary: '调用 write_file',
    detail: { name: 'write_file', commandId: 'cmd-1', usage: { steps: 3, tokensUsed: 9000 }, todos: [{ title: 'A', status: 'doing' }] },
  });
  assert.equal(ev.tool, 'write_file');
  assert.equal(ev.commandId, 'cmd-1');
  assert.deepEqual(ev.usage, { steps: 3, tokensUsed: 9000 });
  assert.equal(ev.note, '调用 write_file');
  assert.equal(ev.todos[0].title, 'A');
});

test('usage 随事件实时更新，note 随阶段更新', () => {
  const task = { status: 'running', note: 'Agent 执行器已领取任务…', usage: { steps: 0, tokensUsed: 0 }, todos: [], events: [] };
  applyEventToTask(task, { seq: 1, type: 'tool', summary: '调用 read_file', detail: { name: 'read_file', usage: { steps: 2, tokensUsed: 5000 } } });
  assert.deepEqual(task.usage, { steps: 2, tokensUsed: 5000 });
  assert.equal(task.note, '调用 read_file');
  applyEventToTask(task, { seq: 2, type: 'tool_result', summary: 'write_file 完成', detail: { name: 'write_file', usage: { steps: 3, tokensUsed: 12000 } } });
  assert.deepEqual(task.usage, { steps: 3, tokensUsed: 12000 });
  assert.equal(task.note, 'write_file 完成');
});

test('todo 单项更新合并，不覆盖完整清单', () => {
  const full = [
    { id: 'todo-1', title: '建页面', status: 'done' },
    { id: 'todo-2', title: '写 API', status: 'doing' },
    { id: 'todo-3', title: '验收', status: 'pending' },
  ];
  const merged = mergeTodos(full, [{ title: '写 API', status: 'done' }]);
  assert.equal(merged.length, 3);
  assert.equal(merged[1].status, 'done');
  assert.equal(merged[2].title, '验收');
  // 新清单整体替换
  const replaced = mergeTodos(full, [{ title: '新任务一', status: 'doing' }, { title: '新任务二', status: 'pending' }]);
  assert.deepEqual(replaced.map((t) => t.title), ['新任务一', '新任务二']);
});

test('预算停机状态为 stopped 而非 done（含旧 runner deployError 兼容）', () => {
  const task = { status: 'running', usage: { steps: 0, tokensUsed: 0 }, todos: [], events: [] };
  applyEventToTask(task, {
    seq: 9, type: 'budget', summary: 'token 预算超限，停机',
    detail: { stoppedReason: 'budget_tokens', usage: { steps: 16, tokensUsed: 107817 } },
  });
  assert.equal(task.status, 'stopped');
  assert.equal(task.stoppedReason, 'budget_tokens');
  assert.match(task.note, /token 预算超限/);

  assert.equal(resolveAgentFinalStatus({ agent: { stoppedReason: 'budget_tokens' } }, {}), 'stopped');
  assert.equal(resolveAgentFinalStatus({ stoppedReason: 'budget_steps' }, {}), 'stopped');
  assert.equal(resolveAgentFinalStatus({ deployError: 'budget_tokens', agent: {} }, {}), 'stopped'); // 旧 runner
  assert.equal(resolveAgentFinalStatus({ stoppedReason: 'acceptance_failed' }, {}), 'stopped');
  assert.equal(resolveAgentFinalStatus({ cancelled: true }, {}), 'cancelled');
  assert.equal(resolveAgentFinalStatus({ error: 'boom' }, {}), 'failed');
  assert.equal(resolveAgentFinalStatus({ reply: 'ok', agent: {} }, {}), 'done');
});

test('指令独立 KV key：整条 task 并发覆盖不丢指令，delivered→acked 状态流转', async () => {
  const kv = mockKv();
  const store = makeStore(kv);
  const task = { id: 'task-1', projectId: 'p1', status: 'running', commands: [], events: [], usage: { steps: 0, tokensUsed: 0 } };
  await store.saveAgentTask(task);

  // steer 指令写独立 key
  const cmd = await store.putAgentCommand('task-1', { id: 'cmd-steer-1', type: 'steer', text: '加 /api/health', createdAt: 1000 });
  assert.equal(cmd.state, 'queued');
  assert.ok(kv.map.has('agent_cmd:task-1:cmd-steer-1'));

  // 模拟并发：events 处理器读到旧 task（无 commands）并整条写回 —— 旧设计会吞指令
  const stale = JSON.parse(kv.map.get('task:task-1') || '{}');
  stale.note = 'events 并发写回';
  stale.commands = [];
  await store.saveAgentTask(stale);

  // 指令仍在
  let commands = await store.listAgentCommands('task-1');
  assert.equal(commands.length, 1);
  assert.equal(commands[0].text, '加 /api/health');

  // heartbeat 下发标记 delivered（不删除，可重发）
  const delivered = await store.deliverAgentCommands('task-1');
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].state, 'delivered');
  const redelivered = await store.deliverAgentCommands('task-1');
  assert.equal(redelivered.length, 1);

  // core 采纳事件带 commandId → ack
  const t2 = { status: 'running', usage: { steps: 0, tokensUsed: 0 }, todos: [], events: [] };
  const { ackCommandIds } = mergeEvents(t2, [{
    seq: 3, type: 'steer', summary: '指导已采纳：加 /api/health', detail: { commandId: 'cmd-steer-1' },
  }]);
  assert.deepEqual(ackCommandIds, ['cmd-steer-1']);
  await store.ackAgentCommands('task-1', ackCommandIds);
  commands = await store.listAgentCommands('task-1');
  assert.equal(commands[0].state, 'acked');
  assert.ok(commands[0].ackedAt);
  // ack 后不再下发
  assert.equal((await store.deliverAgentCommands('task-1')).length, 0);

  // 公开视图含指令状态与 tool/stoppedReason，不含密钥字段
  const pub = publicAgentTask(
    { id: 'task-1', status: 'stopped', stoppedReason: 'budget_tokens', usage: { steps: 1, tokensUsed: 2 }, todos: [], events: [{ seq: 1, type: 'tool', summary: '调用 x', detail: { name: 'write_file' } }], token: 'secret', settings: { openaiKey: 'k' } },
    Date.now(), commands,
  );
  assert.equal(pub.commands[0].state, 'acked');
  assert.equal(pub.events[0].tool, 'write_file');
  assert.equal(pub.stoppedReason, 'budget_tokens');
  assert.equal(pub.token, undefined);
  assert.equal(JSON.stringify(pub).includes('secret'), false);
});

test('假路由过滤：字段名拼接与前缀残片被排除', () => {
  assert.equal(isPlausibleRoute('/title/done/createdAt'), false);
  assert.equal(isPlausibleRoute('/api/'), false);
  assert.equal(isPlausibleRoute('/api/todos'), true);
  assert.equal(isPlausibleRoute('/api/health'), true);
  assert.equal(isPlausibleRoute('/'), true);
  const routes = extractRoutes("if(url.pathname==='/api/todos'){} if(url.pathname.startsWith('/api/')){}");
  assert.deepEqual(routes, ['/', '/api/todos']);
});

test('json 响应带准确 Content-Length（UTF-8 字节数）', async () => {
  const res = json({ note: '中文内容' });
  const text = await res.text();
  assert.equal(Number(res.headers.get('content-length')), new TextEncoder().encode(text).length);
});
