/**
 * KV 写优化单测：计数 mock 验证节流不丢指令、典型 Agent 任务写入量对比。
 * 运行：node test/kv-writes.test.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { makeStore } from '../src/store.js';
import { shouldPersistHeartbeat, shouldPersistCheckpoint } from '../src/agent-task.js';

function countingKv() {
  const map = new Map();
  const counts = { put: 0, delete: 0, get: 0 };
  return {
    map, counts,
    async get(key, type) {
      counts.get++;
      const v = map.get(key);
      if (v == null) return null;
      return type === 'json' ? JSON.parse(v) : v;
    },
    async put(key, value) { counts.put++; map.set(key, String(value)); },
    async delete(key) { counts.delete++; map.delete(key); },
    async list({ prefix = '', limit = 1000, cursor } = {}) {
      const names = [...map.keys()].filter((k) => k.startsWith(prefix)).sort();
      const start = cursor ? Number(cursor) : 0;
      const page = names.slice(start, start + limit);
      const complete = start + limit >= names.length;
      return { keys: page.map((name) => ({ name })), list_complete: complete, ...(complete ? {} : { cursor: String(start + limit) }) };
    },
  };
}

test('saveAgentTask 索引只在指向变化时写', async () => {
  const kv = countingKv();
  const store = makeStore(kv);
  const task = { id: 't1', projectId: 'p1', status: 'running' };
  await store.saveAgentTask(task); // task + index = 2
  assert.equal(kv.counts.put, 2);
  await store.saveAgentTask(task); // 索引未变，只写 task
  assert.equal(kv.counts.put, 3);
  await store.saveAgentTask(task, { index: false }); // 常规保存跳过索引
  assert.equal(kv.counts.put, 4);
  await store.saveAgentTask({ id: 't2', projectId: 'p1', status: 'queued' }); // 新任务索引变化
  assert.equal(kv.counts.put, 6);
  assert.equal(await store.getAgentTaskIndex('p1'), 't2');
});

test('saveProject 列表 meta 未变时跳过列表写', async () => {
  const kv = countingKv();
  const store = makeStore(kv);
  const project = { id: 'p1', name: 'A', workerName: 'a', url: '', deployed: false, updatedAt: 1000, code: 'x' };
  await store.saveProject(project); // project + list
  assert.equal(kv.counts.put, 2);
  project.code = 'y'; project.updatedAt = 2000;
  await store.saveProject(project); // 只写 project
  assert.equal(kv.counts.put, 3);
  project.name = 'B';
  await store.saveProject(project); // meta 变化，写 project + list
  assert.equal(kv.counts.put, 5);
});

test('setChatStatus 同阶段 60 秒内节流，阶段变化立即写', async () => {
  const kv = countingKv();
  const store = makeStore(kv);
  const s = { status: 'running', stage: 'running', taskId: 't1', note: 'a', updatedAt: Date.now() };
  assert.equal(await store.setChatStatus('p1', s), true);
  assert.equal(await store.setChatStatus('p1', { ...s, note: 'b', updatedAt: Date.now() }), false);
  assert.equal(kv.counts.put, 1);
  assert.equal(await store.setChatStatus('p1', { ...s, stage: 'waiting_input', updatedAt: Date.now() }), true);
  assert.equal(kv.counts.put, 2);
  assert.equal(await store.setChatStatus('p1', { ...s, stage: 'waiting_input' }, { force: true }), true);
  assert.equal(kv.counts.put, 3);
});

test('deliverAgentCommands 不落盘 delivered，ack 前可重发、不丢指令', async () => {
  const kv = countingKv();
  const store = makeStore(kv);
  await store.putAgentCommand('t1', { id: 'c1', type: 'steer', text: '加接口', createdAt: 1 });
  const putsAfterPut = kv.counts.put;
  const d1 = await store.deliverAgentCommands('t1');
  const d2 = await store.deliverAgentCommands('t1');
  assert.equal(d1.length, 1);
  assert.equal(d1[0].state, 'delivered'); // 返回值标注
  assert.equal(d2.length, 1); // 未 ack 可重发
  assert.equal(kv.counts.put, putsAfterPut); // 下发零写入
  await store.ackAgentCommands('t1', ['c1']);
  assert.equal((await store.listAgentCommands('t1'))[0].state, 'acked');
  assert.equal((await store.deliverAgentCommands('t1')).length, 0);
});

test('recordExecutorHealth 5 分钟节流，版本变化立即写', async () => {
  const kv = countingKv();
  const store = makeStore(kv);
  assert.equal(await store.recordExecutorHealth('github', { runnerVersion: '1.2.0', lastTaskAt: 1 }), true);
  assert.equal(await store.recordExecutorHealth('github', { runnerVersion: '1.2.0', lastTaskAt: 2 }), false);
  assert.equal(await store.recordExecutorHealth('github', { runnerVersion: '1.3.0' }), true);
  assert.equal(kv.counts.put, 2);
});

test('心跳/检查点节流判定', () => {
  const now = 1_000_000;
  const before = { status: 'running', stage: 'running', heartbeatAt: now - 15_000, pendingQuestion: null, pendingApproval: null };
  // 无状态变化、距上次落盘 15 秒：不落盘（usage/note 变化不触发）
  assert.equal(shouldPersistHeartbeat(before, { ...before, heartbeatAt: now, usage: { steps: 9 } }, now), false);
  // 60 秒到点落盘（判死阈值 3 分钟，安全）
  assert.equal(shouldPersistHeartbeat({ ...before, heartbeatAt: now - 61_000 }, { ...before, heartbeatAt: now }, now), true);
  // 状态变化立即落盘
  assert.equal(shouldPersistHeartbeat(before, { ...before, status: 'waiting_input', stage: 'waiting_input' }, now), true);
  assert.equal(shouldPersistHeartbeat(before, { ...before, pendingApproval: { id: 'a1' } }, now), true);

  const task = { status: 'running', checkpoint: { step: 10 }, checkpointAt: now - 5_000 };
  assert.equal(shouldPersistCheckpoint(task, { step: 11 }, now), false); // 推进<3 且 <20s
  assert.equal(shouldPersistCheckpoint(task, { step: 13 }, now), true); // 推进>=3
  assert.equal(shouldPersistCheckpoint({ ...task, checkpointAt: now - 21_000 }, { step: 11 }, now), true);
  assert.equal(shouldPersistCheckpoint({ ...task, status: 'paused' }, { step: 11 }, now), true);
  assert.equal(shouldPersistCheckpoint({ status: 'running' }, { step: 1 }, now), true); // 首个
});

/**
 * 典型 Agent 任务写入量模拟（24 步 / 67 事件 / 5 分钟 / 1 条插话）。
 * 改前模型（旧逻辑计数）：每次 saveAgentTask=2 写（task+index），chatStatus 每次 1 写，
 * 心跳 = 定时 20 次 + 每步 poll 24 次，事件 flush 约 30 批，检查点约 25 次。
 * 改后用真实 store + 节流判定跑同等节奏计数。
 */
test('典型 Agent 任务 KV 写量：改后显著低于改前', async () => {
  const steps = 24;
  const durationMs = 5 * 60 * 1000;
  // ---- 改前估算 ----
  const before = {
    create: 5, fetch: 4,
    heartbeat: (durationMs / 15000 + steps) * 3, // (定时+poll) × (task+index+chat)
    events: 30 * 3,
    checkpoint: 25 * 3,
    result: 6, health: 5, command: 3, // put+delivered+ack
  };
  const beforeTotal = Object.values(before).reduce((a, b) => a + b, 0);

  // ---- 改后实跑（store 原语 + 与处理器相同的节流判定）----
  const kv = countingKv();
  const store = makeStore(kv);
  const t0 = Date.now();
  const task = {
    id: 't1', projectId: 'p1', status: 'queued', stage: 'queued',
    heartbeatAt: t0, createdAt: t0, usage: { steps: 0, tokensUsed: 0 }, events: [],
  };
  const project = { id: 'p1', name: 'A', workerName: 'a', updatedAt: t0 };
  await store.saveAgentTask(task); // create: task+index
  await store.saveProject(project); // project+list
  await store.setChatStatus('p1', { status: 'running', stage: 'queued', taskId: 't1', updatedAt: t0 });
  task.status = 'running'; task.stage = 'running';
  await store.saveAgentTask(task, { index: false }); // fetch
  await store.setChatStatus('p1', { status: 'running', stage: 'running', taskId: 't1', updatedAt: t0 });

  let persistedHeartbeatAt = t0;
  let checkpointAt = 0; let checkpointStep = -99;
  // 5 分钟：每 15 秒心跳一次（20 次）+ 每步 poll（合并进同节奏近似），
  // 事件 10 秒窗合并约 18 批，检查点每 3 步/60 秒约 9 次
  for (let sec = 15; sec <= 300; sec += 15) {
    const now = t0 + sec * 1000;
    const beforeHb = { status: 'running', stage: 'running', heartbeatAt: persistedHeartbeatAt, pendingQuestion: null, pendingApproval: null };
    if (shouldPersistHeartbeat(beforeHb, { ...beforeHb, heartbeatAt: now }, now)) {
      task.heartbeatAt = now;
      await store.saveAgentTask(task, { index: false });
      await store.setChatStatus('p1', { status: 'running', stage: 'running', taskId: 't1', updatedAt: now });
      persistedHeartbeatAt = now;
    }
    if (sec % 30 === 0) { // 事件批（约每 30 秒一批有效事件，含重要事件即时批的近似）
      await store.saveAgentTask(task, { index: false });
      await store.setChatStatus('p1', { status: 'running', stage: 'running', taskId: 't1', updatedAt: now });
    }
    const step = Math.min(steps, Math.round((sec / 300) * steps));
    const cpTask = { status: 'running', checkpoint: { step: checkpointStep }, checkpointAt };
    if (shouldPersistCheckpoint(cpTask, { step }, now)) {
      checkpointAt = now; checkpointStep = step;
      await store.saveAgentTask(task, { index: false });
    }
  }
  // 插话一条：put + ack（delivered 不落盘）
  await store.putAgentCommand('t1', { id: 'c1', type: 'steer', text: 'x', createdAt: t0 });
  await store.deliverAgentCommands('t1');
  await store.ackAgentCommands('t1', ['c1']);
  // 结果：saveProject（列表 meta 未变只写 project）+ saveAgentTask + chat 清理 delete
  project.updatedAt = t0 + durationMs;
  await store.saveProject(project);
  task.status = 'done';
  await store.saveAgentTask(task, { index: false });
  await store.clearChatStatus('p1');

  const afterTotal = kv.counts.put + kv.counts.delete;
  console.log(`典型 Agent 任务 KV 写：改前约 ${beforeTotal} 次 → 改后 ${afterTotal} 次（put ${kv.counts.put} + delete ${kv.counts.delete}）`);
  assert.ok(afterTotal < beforeTotal * 0.35, `改后 ${afterTotal} 应显著低于改前 ${beforeTotal}`);
  assert.ok(afterTotal <= 60, `改后单任务应 <=60 写，实际 ${afterTotal}`);
});
