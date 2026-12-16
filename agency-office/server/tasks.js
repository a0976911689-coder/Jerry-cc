// 任務、交付物、通知、老闆指令。所有狀態轉換都寫進 task_events，保留完整歷史。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { tx, getSettings } from './db.js';

export const DEPS_DIR = '_前置成果';
const TEXT_LIMIT = 20000;
const MAX_DELIVERABLE_FILES = 200;
const MAX_DELIVERABLE_BYTES = 20 * 1024 * 1024;
const MAX_TASK_BYTES = 100 * 1024 * 1024;
// Claude Code 會自動載入成指令的檔名：不列為交付物、不複製給下游、執行前清掉
export const INSTRUCTION_FILES = new Set(['CLAUDE.md', 'CLAUDE.local.md', 'AGENTS.md']);

/**
 * 只讀「base 資料夾裡的一般檔案」：解析捷徑後仍要在 base 裡面，本身不能是捷徑，大小有上限。
 * 用在交付物與會議決策檔，避免被換成捷徑檔讀到工作區外的資料。
 */
export function safeReadFile(baseDir, relPath, maxBytes = MAX_DELIVERABLE_BYTES) {
  const base = path.resolve(baseDir);
  const full = path.resolve(base, relPath);
  if (!full.startsWith(base + path.sep)) throw new HttpError(403, 'forbidden');
  let st;
  try { st = fs.lstatSync(full); } catch { throw new HttpError(410, '檔案已經不在工作區（可能被刪除）'); }
  if (st.isSymbolicLink() || !st.isFile()) throw new HttpError(403, '這個項目不是一般檔案，基於安全不讀取');
  if (st.nlink > 1) throw new HttpError(403, '這個檔案是硬連結，基於安全不讀取');
  let realBase;
  let real;
  try { realBase = fs.realpathSync(base); real = fs.realpathSync(full); } catch { throw new HttpError(410, '檔案已經不在工作區'); }
  if (!real.startsWith(realBase + path.sep)) throw new HttpError(403, '檔案位置在工作區之外，基於安全不讀取');
  if (st.size > maxBytes) throw new HttpError(413, `檔案太大（${Math.round(st.size / 1048576)} MB）`);
  return fs.readFileSync(real);
}

export const TASK_STATUS = {
  pending_approval: '等待老闆批准',
  blocked: '等待其他任務',
  queued: '排隊中',
  running: '執行中',
  review: '已交付，待驗收',
  accepted: '驗收通過',
  failed: '失敗',
  paused: '已暫停',
  cancelled: '已取消',
};
export const OPEN_STATUSES = ['pending_approval', 'blocked', 'queued', 'running', 'paused'];
export const DELIVERED = ['review', 'accepted'];

export class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

const PRIORITY = new Set([1, 2, 3]);

function rowToTask(r) {
  if (!r) return null;
  return {
    id: r.id, title: r.title, instructions: r.instructions, acceptance: r.acceptance, agentId: r.agent_id,
    status: r.status, statusLabel: TASK_STATUS[r.status] || r.status, priority: r.priority, source: r.source,
    meetingId: r.meeting_id, meetingPhase: r.meeting_phase, scheduleId: r.schedule_id, triggerDepth: r.trigger_depth || 0, planMode: Boolean(r.plan_mode), planAuto: Boolean(r.plan_auto), planRoot: r.plan_root ?? null,
    requiresApproval: Boolean(r.requires_approval), approvedAt: r.approved_at, dueAt: r.due_at, notBefore: r.not_before,
    createdAt: r.created_at, updatedAt: r.updated_at, startedAt: r.started_at, finishedAt: r.finished_at,
    attempts: r.attempts, maxAttempts: r.max_attempts, reworkCount: r.rework_count, lastError: r.last_error,
    resultText: r.result_text, costUsd: r.cost_usd, tokens: r.tokens, sessionId: r.session_id, workspace: r.workspace,
    reviewStatus: r.review_status, reviewNote: r.review_note, reviewedAt: r.reviewed_at,
  };
}

export class TaskStore {
  /** @param {import('node:sqlite').DatabaseSync} db */
  constructor(db, { now = () => Date.now(), workspacesDir, agentExists = () => true } = {}) {
    this.db = db;
    this.now = now;
    this.workspacesDir = workspacesDir;
    this.agentExists = agentExists;
    this.listeners = new Set();
  }

  iso() { return new Date(this.now()).toISOString(); }
  onChange(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  changed(kind, payload) { for (const fn of this.listeners) fn(kind, payload); }

  // ---------- 讀取 ----------
  get(id) { return rowToTask(this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id)); }
  mustGet(id) {
    const t = this.get(Number(id));
    if (!t) throw new HttpError(404, `找不到任務 #${id}`);
    return t;
  }
  list({ status, agentId, meetingId, limit = 500 } = {}) {
    const where = [];
    const args = [];
    if (status) { where.push(`status IN (${status.map(() => '?').join(',')})`); args.push(...status); }
    if (agentId) { where.push('agent_id = ?'); args.push(agentId); }
    if (meetingId) { where.push('meeting_id = ?'); args.push(meetingId); }
    const sql = `SELECT * FROM tasks ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY id DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, limit).map(rowToTask);
  }
  deps(id) { return this.db.prepare('SELECT depends_on FROM task_deps WHERE task_id = ?').all(id).map((r) => r.depends_on); }
  dependents(id) { return this.db.prepare('SELECT task_id FROM task_deps WHERE depends_on = ?').all(id).map((r) => r.task_id); }
  events(id) { return this.db.prepare('SELECT at, type, message FROM task_events WHERE task_id = ? ORDER BY id').all(id); }
  deliverables(taskId) {
    const rows = taskId
      ? this.db.prepare('SELECT * FROM deliverables WHERE task_id = ? ORDER BY id').all(taskId)
      : this.db.prepare('SELECT * FROM deliverables ORDER BY id DESC LIMIT 500').all();
    return rows.map((r) => ({ id: r.id, taskId: r.task_id, path: r.rel_path, size: r.size, sha256: r.sha256, createdAt: r.created_at }));
  }
  detail(id) {
    const t = this.mustGet(id);
    return { ...t, dependsOn: this.deps(t.id), dependents: this.dependents(t.id), events: this.events(t.id), deliverables: this.deliverables(t.id) };
  }

  log(taskId, type, message = '') {
    this.db.prepare('INSERT INTO task_events (task_id, at, type, message) VALUES (?,?,?,?)').run(taskId, this.iso(), type, message);
  }

  notify(level, title, body = '', { taskId = null, agentId = null } = {}) {
    const r = this.db.prepare('INSERT INTO notifications (at, level, title, body, task_id, agent_id) VALUES (?,?,?,?,?,?)')
      .run(this.iso(), level, title, body, taskId, agentId);
    const n = { id: Number(r.lastInsertRowid), at: this.iso(), level, title, body, taskId, agentId, read: false };
    this.changed('notification', n);
    return n;
  }
  notifications({ unreadOnly = false, limit = 100 } = {}) {
    return this.db.prepare(`SELECT * FROM notifications ${unreadOnly ? 'WHERE read = 0' : ''} ORDER BY id DESC LIMIT ?`).all(limit)
      .map((r) => ({ id: r.id, at: r.at, level: r.level, title: r.title, body: r.body, taskId: r.task_id, agentId: r.agent_id, read: Boolean(r.read) }));
  }
  markRead(ids) {
    if (ids === 'all') this.db.exec('UPDATE notifications SET read = 1');
    else for (const id of ids) this.db.prepare('UPDATE notifications SET read = 1 WHERE id = ?').run(id);
  }

  bossAction(action, { agentId = null, taskId = null, note = '' } = {}) {
    this.db.prepare('INSERT INTO boss_actions (at, action, agent_id, task_id, note) VALUES (?,?,?,?,?)').run(this.iso(), action, agentId, taskId, note);
  }
  bossActions({ agentId, limit = 100 } = {}) {
    const rows = agentId
      ? this.db.prepare('SELECT * FROM boss_actions WHERE agent_id = ? ORDER BY id DESC LIMIT ?').all(agentId, limit)
      : this.db.prepare('SELECT * FROM boss_actions ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map((r) => ({ id: r.id, at: r.at, action: r.action, agentId: r.agent_id, taskId: r.task_id, note: r.note }));
  }

  // ---------- 建立 ----------
  create(input) {
    const title = String(input.title || '').trim();
    const agentId = String(input.agentId || '').trim();
    if (!title) throw new HttpError(400, '任務標題不能空白');
    if (title.length > 200) throw new HttpError(400, '任務標題太長（最多 200 字）');
    if (!agentId) throw new HttpError(400, '請指定負責的員工');
    if (!this.agentExists(agentId)) throw new HttpError(400, `沒有這位員工：${agentId}`);
    const priority = input.priority === undefined ? 2 : Number(input.priority);
    if (!PRIORITY.has(priority)) throw new HttpError(400, '優先順序只能是 1（高）、2（中）、3（低）');
    if (input.dependsOn !== undefined && !Array.isArray(input.dependsOn)) throw new HttpError(400, 'dependsOn 必須是任務編號的陣列');
    const dependsOn = [...new Set((input.dependsOn || []).map(Number))];
    if (dependsOn.some((d) => !Number.isInteger(d) || d <= 0)) throw new HttpError(400, 'dependsOn 只能放任務編號');
    if (String(input.instructions || '').length > TEXT_LIMIT) throw new HttpError(400, `任務說明太長（最多 ${TEXT_LIMIT} 字）`);
    if (String(input.acceptance || '').length > 4000) throw new HttpError(400, '驗收標準太長（最多 4000 字）');
    const maxAttempts = input.maxAttempts === undefined ? 2 : Number(input.maxAttempts);
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 5) throw new HttpError(400, '最多嘗試次數只能是 1 到 5');
    for (const d of dependsOn) if (!this.get(d)) throw new HttpError(400, `依賴的任務 #${d} 不存在`);
    const dueAt = input.dueAt ? new Date(input.dueAt) : null;
    if (dueAt && Number.isNaN(dueAt.getTime())) throw new HttpError(400, '截止時間格式錯誤');
    const source = input.source || 'boss';
    const settings = getSettings(this.db);
    const requiresApproval = input.requiresApproval !== undefined
      ? Boolean(input.requiresApproval)
      : source !== 'boss' && source !== 'meeting' && !settings.autoApproveSystemTasks;
    const now = this.iso();

    const id = tx(this.db, () => {
      const r = this.db.prepare(`INSERT INTO tasks (title, instructions, acceptance, agent_id, status, priority, source, meeting_id, meeting_phase,
        schedule_id, requires_approval, approved_at, due_at, created_at, updated_at, max_attempts, trigger_depth, plan_mode, plan_auto, plan_root)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        title, String(input.instructions || ''), String(input.acceptance || ''), agentId, 'queued', priority, source,
        input.meetingId ?? null, input.meetingPhase ?? null, input.scheduleId ?? null, requiresApproval ? 1 : 0,
        requiresApproval ? null : now, dueAt ? dueAt.toISOString() : null, now, now, maxAttempts, Number(input.triggerDepth) || 0, input.planMode ? 1 : 0, input.planMode && input.planAuto ? 1 : 0, input.planRoot ?? null);
      const newId = Number(r.lastInsertRowid);
      for (const d of dependsOn) this.db.prepare('INSERT INTO task_deps (task_id, depends_on) VALUES (?,?)').run(newId, d);
      return newId;
    });
    this.log(id, 'created', `由${{ boss: '老闆', schedule: '排程', meeting: '會議', system: '系統' }[source] || source}建立，指派給 ${agentId}`);
    this.refreshStatus(id);
    const t = this.get(id);
    if (t.status === 'pending_approval') this.notify('approval', `任務 #${id} 等待批准`, t.title, { taskId: id, agentId });
    this.changed('task', t);
    return t;
  }

  /** 依批准與依賴關係決定 queued / blocked / pending_approval */
  refreshStatus(id) {
    const t = this.get(id);
    if (!t || !['queued', 'blocked', 'pending_approval'].includes(t.status)) return t;
    let next;
    if (t.requiresApproval && !t.approvedAt) next = 'pending_approval';
    else {
      const deps = this.deps(id).map((d) => this.get(d));
      const failedDep = deps.find((d) => d && ['failed', 'cancelled'].includes(d.status));
      if (failedDep) {
        this.setStatus(id, 'failed', { lastError: `依賴的任務 #${failedDep.id} ${TASK_STATUS[failedDep.status]}，無法開始` });
        return this.get(id);
      }
      next = deps.every((d) => d && DELIVERED.includes(d.status)) ? 'queued' : 'blocked';
    }
    if (next !== t.status) this.setStatus(id, next);
    return this.get(id);
  }

  setStatus(id, status, fields = {}) {
    const cols = ['status = ?', 'updated_at = ?'];
    const args = [status, this.iso()];
    const map = {
      startedAt: 'started_at', finishedAt: 'finished_at', lastError: 'last_error', resultText: 'result_text', costUsd: 'cost_usd',
      tokens: 'tokens', sessionId: 'session_id', workspace: 'workspace', attempts: 'attempts', notBefore: 'not_before',
      reviewStatus: 'review_status', reviewNote: 'review_note', reviewedAt: 'reviewed_at', approvedAt: 'approved_at',
      statusBeforePause: 'status_before_pause', reworkCount: 'rework_count', agentId: 'agent_id', priority: 'priority',
    };
    for (const [k, v] of Object.entries(fields)) {
      if (!map[k]) throw new Error(`unknown field ${k}`);
      cols.push(`${map[k]} = ?`);
      args.push(v === undefined ? null : v);
    }
    args.push(id);
    const before = this.get(id);
    this.db.prepare(`UPDATE tasks SET ${cols.join(', ')} WHERE id = ?`).run(...args);
    if (before && before.status !== status) this.log(id, 'status', `${TASK_STATUS[before.status] || before.status} → ${TASK_STATUS[status] || status}${fields.lastError ? `：${fields.lastError}` : ''}`);
    const t = this.get(id);
    this.changed('task', t);
    // 上游交付、失敗、取消，或從已交付被退回重做時，重新檢查下游（退回時下游要重新等待，不能拿舊成果先做）
    if (before && before.status !== status && (DELIVERED.includes(status) || ['failed', 'cancelled'].includes(status) || DELIVERED.includes(before.status))) {
      for (const dep of this.dependents(id)) this.refreshStatus(dep);
    }
    return t;
  }

  // ---------- 老闆操作 ----------
  approve(id, note = '') {
    const t = this.mustGet(id);
    if (t.status !== 'pending_approval') throw new HttpError(409, `任務 #${id} 目前是「${t.statusLabel}」，不需要批准`);
    this.db.prepare('UPDATE tasks SET approved_at = ? WHERE id = ?').run(this.iso(), id);
    this.log(id, 'approved', note || '老闆批准');
    this.bossAction('approve', { agentId: t.agentId, taskId: id, note });
    return this.refreshStatus(id);
  }

  cancel(id, note = '') {
    const t = this.mustGet(id);
    if (['accepted', 'cancelled'].includes(t.status)) throw new HttpError(409, `任務 #${id} 已經${t.statusLabel}`);
    if (t.status === 'running' && !(this.stopRunning && this.stopRunning(id, 'cancel', note))) throw new HttpError(409, '任務正在收尾，請稍後再取消');
    this.bossAction('cancel', { agentId: t.agentId, taskId: id, note });
    return this.setStatus(id, 'cancelled', { lastError: note || '老闆取消' });
  }

  pause(id) {
    const t = this.mustGet(id);
    if (t.status === 'running') {
      if (!(this.stopRunning && this.stopRunning(id, 'pause'))) throw new HttpError(409, '任務正在收尾，請稍後再暫停');
      this.bossAction('pause', { agentId: t.agentId, taskId: id });
      return this.setStatus(id, 'paused', { statusBeforePause: 'queued', lastError: '老闆暫停，執行已中止；按「繼續」會重新執行' });
    }
    if (!['queued', 'blocked', 'pending_approval'].includes(t.status)) throw new HttpError(409, `「${t.statusLabel}」的任務不能暫停`);
    this.bossAction('pause', { agentId: t.agentId, taskId: id });
    return this.setStatus(id, 'paused', { statusBeforePause: t.status });
  }

  resume(id) {
    const t = this.mustGet(id);
    if (t.status !== 'paused') throw new HttpError(409, '只有暫停中的任務可以繼續');
    this.bossAction('resume', { agentId: t.agentId, taskId: id });
    this.setStatus(id, 'queued');
    return this.refreshStatus(id);
  }

  setPriority(id, priority) {
    const t = this.mustGet(id);
    const p = Number(priority);
    if (!PRIORITY.has(p)) throw new HttpError(400, '優先順序只能是 1、2、3');
    this.db.prepare('UPDATE tasks SET priority = ?, updated_at = ? WHERE id = ?').run(p, this.iso(), id);
    this.log(id, 'priority', `優先順序 ${t.priority} → ${p}`);
    this.bossAction('priority', { agentId: t.agentId, taskId: id, note: String(p) });
    const out = this.get(id);
    this.changed('task', out);
    return out;
  }

  edit(id, input) {
    const t = this.mustGet(id);
    if (!['queued', 'blocked', 'pending_approval', 'paused', 'failed'].includes(t.status)) throw new HttpError(409, `「${t.statusLabel}」的任務不能修改`);
    const title = input.title !== undefined ? String(input.title).trim() : t.title;
    if (!title) throw new HttpError(400, '任務標題不能空白');
    if (title.length > 200) throw new HttpError(400, '任務標題太長（最多 200 字）');
    if (input.instructions !== undefined && String(input.instructions).length > TEXT_LIMIT) throw new HttpError(400, `任務說明太長（最多 ${TEXT_LIMIT} 字）`);
    if (input.acceptance !== undefined && String(input.acceptance).length > 4000) throw new HttpError(400, '驗收標準太長（最多 4000 字）');
    let dueAt = t.dueAt;
    if (input.dueAt !== undefined) {
      const d = input.dueAt ? new Date(input.dueAt) : null;
      if (d && Number.isNaN(d.getTime())) throw new HttpError(400, '截止時間格式錯誤');
      dueAt = d ? d.toISOString() : null;
    }
    this.db.prepare('UPDATE tasks SET title = ?, instructions = ?, acceptance = ?, due_at = ?, updated_at = ? WHERE id = ?').run(
      title, input.instructions !== undefined ? String(input.instructions) : t.instructions,
      input.acceptance !== undefined ? String(input.acceptance) : t.acceptance, dueAt, this.iso(), id);
    this.log(id, 'edited', '老闆修改任務內容');
    this.bossAction('edit', { agentId: t.agentId, taskId: id });
    const out = this.get(id);
    this.changed('task', out);
    return out;
  }

  reassign(id, agentId) {
    const t = this.mustGet(id);
    if (!['queued', 'blocked', 'pending_approval', 'paused', 'failed'].includes(t.status)) throw new HttpError(409, `「${t.statusLabel}」的任務不能重新分配`);
    if (!this.agentExists(agentId)) throw new HttpError(400, `沒有這位員工：${agentId}`);
    this.db.prepare('UPDATE tasks SET agent_id = ?, updated_at = ? WHERE id = ?').run(agentId, this.iso(), id);
    this.log(id, 'reassigned', `${t.agentId} → ${agentId}`);
    this.bossAction('reassign', { agentId, taskId: id, note: `從 ${t.agentId}` });
    if (t.status === 'failed') return this.retry(id, '重新分配後重新執行');
    const out = this.get(id);
    this.changed('task', out);
    return out;
  }

  /** 要求重新執行：失敗、已交付或已驗收的任務都可以重跑一次 */
  retry(id, note = '老闆要求重新執行') {
    const t = this.mustGet(id);
    if (!['failed', 'review', 'accepted', 'cancelled'].includes(t.status)) throw new HttpError(409, `「${t.statusLabel}」的任務不需要重新執行`);
    this.bossAction('retry', { agentId: t.agentId, taskId: id, note });
    this.db.prepare('UPDATE tasks SET max_attempts = max(max_attempts, attempts + 1), rework_count = rework_count + ?, review_status = NULL, not_before = NULL WHERE id = ?')
      .run(DELIVERED.includes(t.status) ? 1 : 0, id);
    this.log(id, 'retry', note);
    this.setStatus(id, 'queued');
    return this.refreshStatus(id);
  }

  /** 驗收 */
  review(id, verdict, note = '') {
    const t = this.mustGet(id);
    if (t.status !== 'review') throw new HttpError(409, `任務 #${id} 目前是「${t.statusLabel}」，不在待驗收狀態`);
    if (verdict === 'accept') {
      this.bossAction('accept', { agentId: t.agentId, taskId: id, note });
      return this.setStatus(id, 'accepted', { reviewStatus: 'accepted', reviewNote: note, reviewedAt: this.iso() });
    }
    if (verdict === 'reject') {
      if (!note.trim()) throw new HttpError(400, '驗收不通過時，請寫下要修改的地方');
      if (note.length > 2000) throw new HttpError(400, '意見太長（最多 2000 字）');
      if (t.instructions.length + note.length > TEXT_LIMIT + 10000) throw new HttpError(409, '這個任務累積的修改意見太多了，請用「修改任務」整理說明後再重跑');
      this.bossAction('reject', { agentId: t.agentId, taskId: id, note });
      this.db.prepare(`UPDATE tasks SET instructions = instructions || ?, rework_count = rework_count + 1,
        max_attempts = max(max_attempts, attempts + 1), review_status = 'rejected', review_note = ?, reviewed_at = ? WHERE id = ?`)
        .run(`\n\n【老闆驗收意見，請依此修改】${note}`, note, this.iso(), id);
      this.log(id, 'rejected', note);
      return this.setStatus(id, 'queued');
    }
    throw new HttpError(400, 'verdict 只能是 accept 或 reject');
  }

  warn(agentId, note) {
    if (!this.agentExists(agentId)) throw new HttpError(404, `沒有這位員工：${agentId}`);
    if (!String(note || '').trim()) throw new HttpError(400, '警告內容不能空白');
    this.bossAction('warn', { agentId, note });
    this.notify('warning', `已對 ${agentId} 發出警告`, note, { agentId });
    return { ok: true };
  }

  // ---------- 交付物 ----------
  workspaceFor(id) { return path.join(this.workspacesDir, `T-${id}`); }

  /**
   * 掃描任務工作區，把檔案登記成交付物（附 SHA-256 指紋）。
   * 回傳：all＝這個任務所有交付物；fresh＝這一輪新增或內容有變的檔案；warnings＝略過的項目。
   * 每個檔案各自處理錯誤，單一檔案出問題不會讓整個流程失敗。
   */
  collectDeliverables(id) {
    const dir = this.workspaceFor(id);
    const files = [];
    const warnings = [];
    const walk = (d, rel = '', depth = 0) => {
      if (depth > 8 || files.length >= MAX_DELIVERABLE_FILES) return;
      let entries = [];
      try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (!rel && e.name === DEPS_DIR) continue; // 前置任務成果的副本，不算這個任務的交付
        if (e.name.startsWith('.') || INSTRUCTION_FILES.has(e.name)) { warnings.push(`${r}（隱藏檔或 AI 指令檔，不列為交付物）`); continue; }
        const full = path.join(d, e.name);
        if (e.isSymbolicLink()) { warnings.push(`${r}（捷徑檔，不列為交付物）`); continue; }
        if (e.isDirectory()) walk(full, r, depth + 1);
        else if (e.isFile()) files.push({ full, rel: r });
        if (files.length >= MAX_DELIVERABLE_FILES) { warnings.push(`檔案超過 ${MAX_DELIVERABLE_FILES} 個，其餘未登記`); return; }
      }
    };
    walk(dir);
    const ins = this.db.prepare('INSERT OR IGNORE INTO deliverables (task_id, rel_path, size, sha256, created_at) VALUES (?,?,?,?,?)');
    const fresh = [];
    let total = 0;
    for (const f of files) {
      try {
        const st = fs.lstatSync(f.full);
        if (!st.isFile()) continue;
        if (st.nlink > 1) { warnings.push(`${f.rel}（硬連結，不列為交付物）`); continue; }
        // 先判斷單件上限，被略過的大檔不佔合計額度
        if (st.size > MAX_DELIVERABLE_BYTES) { warnings.push(`${f.rel}（${Math.round(st.size / 1048576)} MB，超過 ${MAX_DELIVERABLE_BYTES / 1048576} MB 上限，未登記）`); continue; }
        if (total + st.size > MAX_TASK_BYTES) { warnings.push(`${f.rel}（這個任務的交付物合計超過 ${MAX_TASK_BYTES / 1048576} MB，未登記）`); continue; }
        total += st.size;
        const sha = crypto.createHash('sha256').update(fs.readFileSync(f.full)).digest('hex');
        if (ins.run(id, f.rel, st.size, sha, this.iso()).changes > 0) fresh.push(f.rel);
      } catch (err) {
        warnings.push(`${f.rel}（讀取失敗：${err.code || err.message}）`);
      }
    }
    return { all: this.deliverables(id), fresh, warnings };
  }

  /** 安全讀取交付物檔案：防路徑穿越、不跟隨捷徑檔、限制大小 */
  readDeliverable(deliverableId) {
    const row = this.db.prepare('SELECT * FROM deliverables WHERE id = ?').get(Number(deliverableId));
    if (!row) throw new HttpError(404, '找不到交付物');
    const buf = safeReadFile(this.workspaceFor(row.task_id), row.rel_path, MAX_DELIVERABLE_BYTES);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    return { name: row.rel_path, buf, modified: sha !== row.sha256 };
  }
}
