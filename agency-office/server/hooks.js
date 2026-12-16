// Claude Code Hooks 即時事件：記錄每個事件，並追蹤「正在執行的代理工作實例」。
// 已註冊的代理角色（registry）和實際執行中的實例（這裡）分開保存。
// 子代理「結束執行」只代表程序結束，不等於任務驗收通過。

export const HOOK_SCHEMA = `
CREATE TABLE IF NOT EXISTS hook_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  event TEXT NOT NULL,
  session_id TEXT,
  agent_id TEXT,
  agent_type TEXT,
  tool_name TEXT,
  tool_use_id TEXT,
  summary TEXT,
  file_path TEXT,
  error TEXT,
  cwd TEXT
);
CREATE INDEX IF NOT EXISTS hook_events_session ON hook_events(session_id);
CREATE TABLE IF NOT EXISTS agent_instances (
  instance_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  agent_id TEXT,
  agent_type TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  last_event_at TEXT NOT NULL,
  current_tool TEXT,
  current_tool_at TEXT,
  last_tool TEXT,
  tool_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_message TEXT,
  files TEXT NOT NULL DEFAULT '[]',
  cwd TEXT,
  task_id INTEGER
);
CREATE INDEX IF NOT EXISTS agent_instances_status ON agent_instances(status);
`;

export const HOOK_EVENTS = ['SessionStart', 'SessionEnd', 'SubagentStart', 'SubagentStop', 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'UserPromptSubmit'];
export const INSTANCE_STATUS = { running: '執行中', idle: '等待輸入', finished: '執行結束（未驗收）', ended: '工作階段結束', failed: '異常', unknown: '狀態未知' };

const clip = (v, n) => (v == null ? null : String(v).slice(0, n));
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

/** 只保留需要的欄位：不存檔案內容、不存工具輸出全文 */
export function normalizeHookEvent(body) {
  const event = String(body.hook_event_name || '');
  if (!HOOK_EVENTS.includes(event)) throw new Error(`不支援的事件：${event || '（空白）'}`);
  const sessionId = clip(body.session_id, 100);
  if (!sessionId) throw new Error('缺少 session_id');
  const ti = body.tool_input && typeof body.tool_input === 'object' ? body.tool_input : {};
  const filePath = typeof ti.file_path === 'string' ? clip(ti.file_path, 500) : typeof ti.notebook_path === 'string' ? clip(ti.notebook_path, 500) : null;
  let summary = null;
  // 指令只記第一個字、網址只記主機：完整內容可能含檔案內容或憑證
  if (typeof ti.command === 'string') summary = `指令：${ti.command.trim().split(/\s+/)[0].slice(0, 60)}`;
  else if (typeof ti.description === 'string') summary = ti.description;
  else if (typeof ti.pattern === 'string') summary = ti.pattern;
  else if (typeof ti.query === 'string') summary = ti.query;
  else if (typeof ti.url === 'string') { try { summary = `網址：${new URL(ti.url).host}`; } catch { summary = '網址'; } }
  else if (filePath) summary = filePath;
  if (event === 'SessionStart') summary = `啟動方式：${body.source || '未記錄'}`;
  if (event === 'SessionEnd') summary = `結束原因：${body.reason || '未記錄'}`;
  if (event === 'SubagentStop' || event === 'Stop') summary = body.last_assistant_message ? clip(body.last_assistant_message, 300) : null;
  return {
    event, sessionId,
    agentId: clip(body.agent_id, 100),
    agentType: clip(body.agent_type, 120),
    toolName: clip(body.tool_name, 120),
    toolUseId: clip(body.tool_use_id, 120),
    summary: clip(summary, 300),
    filePath: FILE_TOOLS.has(String(body.tool_name)) ? filePath : null,
    error: clip(body.error, 1000),
    cwd: clip(body.cwd, 500),
  };
}

export class HookTracker {
  constructor(db, { now = () => Date.now(), staleAfterMs = 15 * 60 * 1000, taskForSession = () => null } = {}) {
    this.db = db;
    this.now = now;
    this.staleAfterMs = staleAfterMs;
    this.taskForSession = taskForSession;
    db.exec(HOOK_SCHEMA);
  }

  iso() { return new Date(this.now()).toISOString(); }

  ingest(body) {
    const e = normalizeHookEvent(body);
    const at = this.iso();
    // Hook 事件只保留 7 天（每 500 筆清一次）
    if (((this.ingested = (this.ingested || 0) + 1) % 500) === 1) {
      this.db.prepare('DELETE FROM hook_events WHERE at < ?').run(new Date(this.now() - 7 * 86400e3).toISOString());
    }
    this.db.prepare(`INSERT INTO hook_events (at, event, session_id, agent_id, agent_type, tool_name, tool_use_id, summary, file_path, error, cwd)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(at, e.event, e.sessionId, e.agentId, e.agentType, e.toolName, e.toolUseId, e.summary, e.filePath, e.error, e.cwd);
    // 子代理內的事件帶 agent_id；沒有的是主代理（老闆正在對話的 Claude）
    const sub = Boolean(e.agentId);
    const instanceId = sub ? `${e.sessionId}:${e.agentId}` : `${e.sessionId}:main`;
    const agentType = e.agentType || (sub ? 'general-purpose' : 'main');
    const kind = sub ? 'subagent' : 'main';
    const get = () => this.db.prepare('SELECT * FROM agent_instances WHERE instance_id = ?').get(instanceId);
    const ensure = (status) => {
      if (!get()) {
        this.db.prepare(`INSERT INTO agent_instances (instance_id, session_id, agent_id, agent_type, kind, status, started_at, last_event_at, cwd, task_id)
          VALUES (?,?,?,?,?,?,?,?,?,?)`).run(instanceId, e.sessionId, e.agentId, agentType, kind, status, at, at, e.cwd, this.taskForSession(e.sessionId));
      }
    };
    const upd = (fields) => {
      const keys = Object.keys(fields);
      this.db.prepare(`UPDATE agent_instances SET ${keys.map((k) => `${k} = ?`).join(', ')}, last_event_at = ? WHERE instance_id = ?`)
        .run(...keys.map((k) => fields[k]), at, instanceId);
    };
    switch (e.event) {
      case 'SessionStart': ensure('idle'); upd({ status: 'idle', ended_at: null }); break;
      case 'UserPromptSubmit': ensure('running'); upd({ status: 'running' }); break;
      case 'SubagentStart': ensure('running'); upd({ status: 'running', ended_at: null, agent_type: agentType }); break;
      case 'PreToolUse': ensure('running'); upd({ status: 'running', current_tool: e.toolName, current_tool_at: at }); break;
      case 'PostToolUse': {
        ensure('running');
        const r = get();
        const files = JSON.parse(r.files || '[]');
        if (e.filePath && !files.includes(e.filePath)) files.push(e.filePath);
        upd({ status: 'running', current_tool: null, last_tool: e.toolName, tool_count: r.tool_count + 1, files: JSON.stringify(files.slice(-50)) });
        break;
      }
      case 'PostToolUseFailure': ensure('running'); upd({ current_tool: null, last_tool: e.toolName, last_error: `${e.toolName || '工具'}：${e.error || '未記錄原因'}` }); break;
      case 'SubagentStop': ensure('finished'); upd({ status: 'finished', ended_at: at, current_tool: null, last_message: e.summary }); break;
      case 'Stop': ensure('idle'); upd({ status: 'idle', current_tool: null, last_message: e.summary }); break;
      case 'SessionEnd':
        ensure('ended');
        upd({ status: 'ended', ended_at: at, current_tool: null });
        // 工作階段結束時，還標著執行中的子代理一併結束（沒有收到 SubagentStop，標為狀態未知）
        this.db.prepare(`UPDATE agent_instances SET status = 'unknown', ended_at = ?, current_tool = NULL, last_error = COALESCE(last_error, '工作階段結束時沒有收到子代理結束事件')
          WHERE session_id = ? AND kind = 'subagent' AND status = 'running'`).run(at, e.sessionId);
        break;
      default:
    }
    return { ok: true, instanceId, event: e.event };
  }

  /** 執行實例清單（長時間沒有事件的「執行中」標為狀態未知，不假裝還在工作） */
  instances({ limit = 200 } = {}) {
    const nowMs = this.now();
    return this.db.prepare('SELECT * FROM agent_instances ORDER BY last_event_at DESC LIMIT ?').all(limit).map((r) => {
      let status = r.status;
      if (status === 'running' && nowMs - Date.parse(r.last_event_at) > this.staleAfterMs) status = 'unknown';
      return {
        instanceId: r.instance_id, sessionId: r.session_id, agentId: r.agent_id, agentType: r.agent_type, kind: r.kind,
        status, statusLabel: INSTANCE_STATUS[status] || status, startedAt: r.started_at, endedAt: r.ended_at, lastEventAt: r.last_event_at,
        currentTool: r.current_tool, currentToolAt: r.current_tool_at, lastTool: r.last_tool, toolCount: r.tool_count,
        lastError: r.last_error, lastMessage: r.last_message, files: JSON.parse(r.files || '[]'), cwd: r.cwd, taskId: r.task_id,
      };
    });
  }

  events({ sessionId, limit = 200 } = {}) {
    const rows = sessionId
      ? this.db.prepare('SELECT * FROM hook_events WHERE session_id = ? ORDER BY id DESC LIMIT ?').all(sessionId, limit)
      : this.db.prepare('SELECT * FROM hook_events ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map((r) => ({ id: r.id, at: r.at, event: r.event, sessionId: r.session_id, agentId: r.agent_id, agentType: r.agent_type, toolName: r.tool_name, toolUseId: r.tool_use_id, summary: r.summary, filePath: r.file_path, error: r.error }));
  }

  /** 最近一次收到事件的時間（判斷 Hooks 有沒有接上） */
  lastEventAt() {
    const r = this.db.prepare('SELECT at FROM hook_events ORDER BY id DESC LIMIT 1').get();
    return r ? r.at : null;
  }

  /**
   * 把子代理實例轉成和對話紀錄相同格式的「執行」，給狀態計算用。
   * 對話紀錄裡已經有同一次執行（同工作階段、同類型、開始時間相近）就只補上最新工具，不重複算。
   */
  mergeIntoRuns(runs) {
    const out = runs.map((r) => ({ ...r }));
    for (const inst of this.instances().filter((i) => i.kind === 'subagent')) {
      const t0 = Date.parse(inst.startedAt);
      const match = out.find((r) => r.sessionId === inst.sessionId && r.agentType === inst.agentType && Math.abs(Date.parse(r.startedAt) - t0) < 120000);
      if (match) {
        if (inst.status === 'running' && inst.currentTool && (!match.currentToolAt || inst.currentToolAt > match.currentToolAt)) {
          match.currentTool = inst.currentTool;
          match.currentToolAt = inst.currentToolAt;
        }
        match.hookInstanceId = inst.instanceId;
        continue;
      }
      const status = { running: 'running', finished: 'completed', unknown: 'unknown', failed: 'failed' }[inst.status] || 'completed';
      out.push({
        toolUseId: `hook:${inst.instanceId}`, agentType: inst.agentType, description: `（Hooks 即時事件）${inst.lastMessage ? inst.lastMessage.slice(0, 60) : ''}`,
        status, startedAt: inst.startedAt, endedAt: inst.endedAt, lastActivityAt: inst.lastEventAt, sessionId: inst.sessionId,
        currentTool: inst.status === 'running' ? inst.currentTool : null, currentToolAt: inst.currentToolAt, totalTokens: null, durationMs: null,
        evidence: { source: 'hooks', instanceId: inst.instanceId, files: inst.files }, hookInstanceId: inst.instanceId,
      });
    }
    return out;
  }
}
