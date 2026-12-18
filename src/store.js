/**
 * KV 数据访问层
 *
 * 数据模型：
 * - settings           => { openaiBaseUrl, openaiKey, openaiModel, cfToken, cfAccountId, cfSubdomain }
 * - oauth_device       => { clientId, deviceCode, expiresAt, interval }（进行中的设备码登录）
 * - cf_oauth           => { clientId, accessToken, refreshToken, expiresAt, accountId, accountName, email }（在线登录态）
 * - projects           => [{ id, name, workerName, url, deployed, updatedAt }]（项目列表索引）
 * - project:{id}       => 完整项目（含代码与对话历史）
 */

export function makeStore(kv) {
  // 请求级缓存：同一请求生命周期内 listProjects() 只读 KV 一次，后续命中内存
  // saveProject/deleteProject 同步更新缓存，避免重复 KV read
  let _listCache = null;

  return {
    async getSettings() {
      const raw = await kv.get('settings', 'json');
      return raw || {};
    },

    async saveSettings(settings) {
      await kv.put('settings', JSON.stringify(settings));
      return settings;
    },

    async listProjects() {
      if (_listCache !== null) return _listCache;
      const raw = await kv.get('projects', 'json');
      _listCache = raw || [];
      return _listCache;
    },

    async saveProjectList(list) {
      _listCache = list; // 同步更新缓存
      await kv.put('projects', JSON.stringify(list));
    },

    async getProject(id) {
      const raw = await kv.get(`project:${id}`, 'json');
      return raw || null;
    },

    /** 保存完整项目，并同步更新项目列表索引（按更新时间倒序） */
    async saveProject(project) {
      await kv.put(`project:${project.id}`, JSON.stringify(project));

      const list = await this.listProjects();
      const meta = {
        id: project.id,
        name: project.name,
        workerName: project.workerName,
        url: project.url || '',
        deployed: !!project.deployed,
        previewUrl: (project.preview && project.preview.url) || '',
        source: project.source || 'created',
        agentStatus: project.agentStatus || null,
        updatedAt: project.updatedAt || Date.now(),
      };
      const idx = list.findIndex((p) => p.id === project.id);
      if (idx >= 0) list[idx] = meta;
      else list.unshift(meta);
      list.sort((a, b) => b.updatedAt - a.updatedAt);
      await this.saveProjectList(list);
    },

    async deleteProject(id) {
      await kv.delete(`project:${id}`);
      await kv.delete(`agent_task:${id}`);
      const list = await this.listProjects();
      await this.saveProjectList(list.filter((p) => p.id !== id));
    },

    // ============ CNB 异步任务（外部执行器） ============
    // task:{id} => { id, projectId, token, createdAt, autoDeploy, userMessage, workerName,
    //                url, messages, settings, cf, cnbSn, status }（含 expirationTtl 自动清理）

    async getTask(id) {
      const raw = await kv.get(`task:${id}`, 'json');
      return raw || null;
    },

    async saveTask(task, ttl = 14400) {
      await kv.put(`task:${task.id}`, JSON.stringify(task), { expirationTtl: ttl });
    },

    async touchTask(id, ttl = 14400) {
      // 续期：任务进行中防止 KV 过期（进度上报时调用）
      const task = await this.getTask(id);
      if (task) await this.saveTask(task, ttl);
    },

    async deleteTask(id) {
      await kv.delete(`task:${id}`);
    },

    // ============ Agent 任务协议 v2（索引 / 检查点 / 事件都在 task 记录内） ============
    // agent_task:{projectId} => 最新 agent 任务 id（索引，TTL 7 天）
    // task:{id}（mode:'agent'）额外含 protocol/budget/permissions/commands/events/
    //   checkpoint/heartbeatAt/todos/pendingQuestion/pendingApproval/usage/diff 等

    async getAgentTaskIndex(projectId) {
      const raw = await kv.get(`agent_task:${projectId}`, 'json');
      return (raw && raw.taskId) || null;
    },

    async setAgentTaskIndex(projectId, taskId, ttl = 7 * 24 * 3600) {
      await kv.put(`agent_task:${projectId}`, JSON.stringify({ taskId, updatedAt: Date.now() }), { expirationTtl: ttl });
    },

    async clearAgentTaskIndex(projectId) {
      await kv.delete(`agent_task:${projectId}`);
    },

    /** 取项目最新 agent 任务（索引指向的记录；校验 mode/projectId 防串扰） */
    async getLatestAgentTask(projectId) {
      const taskId = await this.getAgentTaskIndex(projectId);
      if (!taskId) return null;
      const task = await this.getTask(taskId);
      if (!task || task.mode !== 'agent' || task.projectId !== projectId) return null;
      return task;
    },

    /**
     * 保存 agent 任务并刷新索引。TTL：终态保留 7 天（供查看/续跑失败任务），
     * 进行中至少覆盖 token 过期时间 + 1 天（stalled 后仍可 resume）。
     */
    async saveAgentTask(task) {
      const terminal = ['done', 'failed', 'cancelled'].includes(task.status);
      let ttl = 7 * 24 * 3600;
      if (!terminal && task.tokenExpiresAt) {
        ttl = Math.max(4 * 3600, Math.ceil((task.tokenExpiresAt - Date.now()) / 1000) + 24 * 3600);
        ttl = Math.min(ttl, 7 * 24 * 3600);
      }
      await this.saveTask(task, ttl);
      await this.setAgentTaskIndex(task.projectId, task.id);
    },

    /**
     * 记录执行器健康度（runnerVersion / lastSeenAt）到 settings.executorHealth。
     * 节流：版本未变且 lastSeenAt 在 60 秒内则不写 KV，避免心跳写放大。
     */
    async recordExecutorHealth(executor, patch = {}) {
      if (!['github', 'cnb'].includes(executor)) return false;
      const settings = await this.getSettings();
      const health = settings.executorHealth || {};
      const prev = health[executor] || {};
      const now = Date.now();
      const versionChanged = patch.runnerVersion && patch.runnerVersion !== prev.runnerVersion;
      if (!versionChanged && prev.lastSeenAt && now - prev.lastSeenAt < 60_000 && !patch.lastTaskAt) return false;
      health[executor] = {
        ...prev,
        ...(patch.runnerVersion ? { runnerVersion: String(patch.runnerVersion) } : {}),
        lastSeenAt: now,
        ...(patch.lastTaskAt ? { lastTaskAt: patch.lastTaskAt } : {}),
      };
      settings.executorHealth = health;
      await this.saveSettings(settings);
      return true;
    },

    // ============ 对话进行中状态（用于页面切换后恢复提示） ============

  async getChatStatus(id) {
    const raw = await kv.get(`chat_status:${id}`, 'json');
    return raw || null;
  },

  async setChatStatus(id, status) {
    // TTL 10 分钟：runner 心跳每 2 分钟续期；若执行器挂掉，状态自动过期，前端不再无限显示「执行中」
    await kv.put(`chat_status:${id}`, JSON.stringify(status), { expirationTtl: 600 });
  },

  async clearChatStatus(id) {
    await kv.delete(`chat_status:${id}`);
  },

  // ============ 访问密码与登录会话 ============

  async getAccessConfig() {
    const raw = await kv.get('access_config', 'json');
    return raw || null;
  },

  async saveAccessConfig(cfg) {
    await kv.put('access_config', JSON.stringify(cfg));
  },

  async saveAuthSession(token, ttl) {
    await kv.put(`auth_session:${token}`, '1', { expirationTtl: ttl });
  },

  async hasAuthSession(token) {
    return !!(await kv.get(`auth_session:${token}`));
  },

  // ============ OAuth（Cloudflare 在线登录） ============

    /** 进行中的设备码流程 */
    async getOAuthDevice() {
      const raw = await kv.get('oauth_device', 'json');
      return raw || null;
    },

    async saveOAuthDevice(device) {
      await kv.put('oauth_device', JSON.stringify(device));
    },

    async clearOAuthDevice() {
      await kv.delete('oauth_device');
    },

    /** 已登录的 OAuth 凭据（access/refresh token 等） */
    async getOAuth() {
      const raw = await kv.get('cf_oauth', 'json');
      return raw || null;
    },

    async saveOAuth(oauth) {
      await kv.put('cf_oauth', JSON.stringify(oauth));
    },

    async clearOAuth() {
      await kv.delete('cf_oauth');
    },
  };
}
