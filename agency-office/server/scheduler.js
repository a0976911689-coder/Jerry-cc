// 背景調度：任務佇列、依賴、預算、重試、中斷後恢復、排程、事件觸發、緊急停止。
// 獨立於前端：關掉網頁，只要伺服器還在跑，任務就繼續。
import fs from 'node:fs';
import path from 'node:path';
import { getSettings, setSetting } from './db.js';
import { DELIVERED, DEPS_DIR, safeReadFile, INSTRUCTION_FILES } from './tasks.js';
import { taipeiDay } from './status.js';

const TZ = 'Asia/Taipei';
const MAX_TRIGGER_DEPTH = 3;

/** 清掉工作區任何一層的 AI 指令檔（CLAUDE.md 等）與 .claude 資料夾，避免被當成指令自動載入 */
function removeInstructionFiles(dir, depth = 0) {
  if (depth > 8) return;
  let entries = [];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (INSTRUCTION_FILES.has(e.name) || (e.name === '.claude' && depth > 0)) fs.rmSync(full, { recursive: true, force: true });
    else if (e.isDirectory() && !e.isSymbolicLink()) removeInstructionFiles(full, depth + 1);
  }
}

/** 伺服器重啟後，停掉上次留下、還在跑的員工程序（只停確定是 claude 的程序） */
function killStale(pid) {
  if (!pid) return;
  try {
    const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    if (!/claude/.test(cmd) || !cmd.includes('--restricted')) return;
    try { process.kill(-pid, 'SIGKILL'); } catch { process.kill(pid, 'SIGKILL'); }
  } catch { /* 程序已不在，或不是 Linux */ }
}

/** 下一次「每天 HH:MM（台灣時間）」的 UTC 時間 */
export function nextDailyRun(atTime, fromMs) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(atTime || ''));
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) return null;
  // 台灣固定 UTC+8，沒有日光節約
  const local = new Date(fromMs + 8 * 3600e3);
  let target = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), h, mi) - 8 * 3600e3;
  if (target <= fromMs) target += 24 * 3600e3;
  return target;
}

export class Scheduler {
  constructor({ db, store, executor, now = () => Date.now(), tickMs = 3000 }) {
    this.db = db;
    this.store = store;
    this.executor = executor;
    this.now = now;
    this.tickMs = tickMs;
    this.running = new Map(); // taskId -> { runId, kill, agentId, reservedUsd, activity }
    this.draining = new Map(); // 已中止、程序還沒結束：taskId -> { agentId }
    // 讓任務系統的「暫停／取消」可以停止執行中的任務
    store.stopRunning = (id, mode, note) => this.stopTask(id, mode, note);
    this.timer = null;
    this.executorAvailable = executor ? executor.available() : false;
    this.lastBudgetNoticeDay = null;
  }

  iso() { return new Date(this.now()).toISOString(); }

  /** 執行中任務最近使用的工具（來自執行器串流） */
  activityOf(taskId) { const r = this.running.get(taskId); return r && r.activity ? r.activity : null; }

  /**
   * 伺服器重啟：資料庫裡還標「執行中」的任務，程序已不在。
   * - 沒結束的那一輪：保留預留金額當花費（估計值），殘留的員工程序一併停掉
   * - 被重啟打斷的那一輪不算重試次數；但同一任務被打斷 3 次以上就判定失敗，避免無限重跑
   */
  recover() {
    const open = this.db.prepare('SELECT * FROM task_runs WHERE finished_at IS NULL').all();
    for (const run of open) {
      if (this.running.has(run.task_id)) continue;
      killStale(run.pid);
      this.closeRun(run.id, { costUsd: null, outcome: 'interrupted', estimated: true });
      this.store.log(run.task_id, 'cost_estimate', `伺服器重啟時任務中斷，實際花費無法取得；保守以預算上限 US$${run.reserved_usd.toFixed(2)} 計入（估計值）`);
    }
    const stale = this.store.list({ status: ['running'] });
    for (const t of stale) {
      if (this.running.has(t.id)) continue;
      const interrupted = this.db.prepare("SELECT COUNT(*) AS n FROM task_runs WHERE task_id = ? AND outcome = 'interrupted'").get(t.id).n;
      if (interrupted >= 3) {
        this.store.setStatus(t.id, 'failed', { finishedAt: this.iso(), lastError: `伺服器重啟時任務中斷，已經被打斷 ${interrupted} 次` });
        this.store.notify('error', `任務 #${t.id} 失敗`, '多次因伺服器重啟中斷', { taskId: t.id, agentId: t.agentId });
      } else {
        this.store.setStatus(t.id, 'queued', { attempts: Math.max(0, t.attempts - 1), notBefore: null, lastError: '伺服器重啟時任務中斷，已重新排入（這次不算重試次數）' });
      }
    }
    return stale.length;
  }

  start() {
    this.recover();
    this.timer = setInterval(() => { this.tick().catch((e) => this.store.notify('error', '調度器錯誤', String(e && e.message))); }, this.tickMs);
    this.timer.unref?.();
    return this;
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 今天（台灣時間）已花費：依每一輪的結束時間加總。只查最近兩天，資料再多也不會變慢。 */
  spentToday() {
    const today = taipeiDay(new Date(this.now()), TZ);
    const since = new Date(this.now() - 2 * 24 * 3600e3).toISOString();
    const rows = this.db.prepare('SELECT finished_at, cost_usd FROM task_runs WHERE finished_at IS NOT NULL AND finished_at >= ?').all(since);
    return rows.filter((r) => taipeiDay(r.finished_at, TZ) === today).reduce((x, r) => x + (r.cost_usd || 0), 0);
  }

  /** 還沒結束的每一輪都佔著預留金額，不管是哪一天開始的（跨過午夜仍在跑的也算） */
  reservedNow() {
    return this.db.prepare('SELECT COALESCE(SUM(reserved_usd), 0) AS n FROM task_runs WHERE finished_at IS NULL').get().n;
  }

  budgetState() {
    const s = getSettings(this.db);
    const spent = this.spentToday();
    const reserved = this.reservedNow();
    return { dailyBudgetUsd: s.dailyBudgetUsd, taskBudgetUsd: s.taskBudgetUsd, spentTodayUsd: spent, reservedUsd: reserved, remainingUsd: Math.max(0, s.dailyBudgetUsd - spent - reserved) };
  }

  async tick() {
    if (this.stopped) return;
    const s = getSettings(this.db);
    this.runSchedules(s);
    if (s.emergencyStop) return;
    // 啟動時找不到 claude 的話，之後每分鐘再檢查一次，裝好就能開始派工
    if (this.executor && !this.executorAvailable && this.now() - (this.lastAvailCheck || 0) > 60000) {
      this.lastAvailCheck = this.now();
      this.executorAvailable = this.executor.available();
    }
    if (!s.executorEnabled || !this.executorAvailable) return;

    const nowIso = this.iso();
    // 被中止但程序還沒真正結束的，員工仍算忙碌，任務也先不重派（避免舊程序的檔案被算成新一輪成果）
    const busyAgents = new Set([...this.running.values(), ...this.draining.values()].map((r) => r.agentId));
    const queued = this.db.prepare(`SELECT id FROM tasks WHERE status = 'queued' AND (not_before IS NULL OR not_before <= ?)
      ORDER BY priority ASC, id ASC`).all(nowIso).map((r) => this.store.get(r.id));
    for (const t of queued) {
      if (this.running.size >= Math.max(1, Number(s.concurrency) || 1)) break;
      if (busyAgents.has(t.agentId) || this.draining.has(t.id)) continue; // 一位員工一次做一件事
      const b = this.budgetState();
      const taskBudget = Math.min(s.taskBudgetUsd, b.remainingUsd);
      if (taskBudget < Math.min(0.5, s.taskBudgetUsd)) {
        const today = taipeiDay(new Date(this.now()), TZ);
        if (this.lastBudgetNoticeDay !== today) {
          this.lastBudgetNoticeDay = today;
          this.store.notify('approval', '今日預算已用完，任務暫停派發', `今日已花費 US$${b.spentTodayUsd.toFixed(2)}，上限 US$${b.dailyBudgetUsd}。要繼續請在設定提高每日預算。`);
        }
        break;
      }
      busyAgents.add(t.agentId);
      try {
        this.startTask(t, taskBudget, s);
      } catch (err) {
        const entry = this.running.get(t.id);
        if (entry && entry.runId) this.closeRun(entry.runId, { costUsd: 0, outcome: 'error', ranExecutor: false });
        this.running.delete(t.id);
        this.store.setStatus(t.id, 'failed', { finishedAt: this.iso(), lastError: `無法開始執行：${err.message}` });
        this.store.notify('error', `任務 #${t.id} 無法開始`, err.message, { taskId: t.id, agentId: t.agentId });
      }
    }
  }

  /** 準備工作資料夾：清掉員工不該留的設定檔，放入前置任務成果的副本 */
  prepareWorkspace(t, workspace) {
    fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
    for (const name of ['.claude', '.mcp.json', DEPS_DIR]) fs.rmSync(path.join(workspace, name), { recursive: true, force: true });
    removeInstructionFiles(workspace);
    const deps = this.store.deps(t.id).map((d) => this.store.get(d)).filter(Boolean);
    const depsContext = [];
    for (const d of deps) {
      const relDir = `${DEPS_DIR}/T-${d.id}`;
      const target = path.join(workspace, relDir);
      fs.mkdirSync(target, { recursive: true });
      // 只複製登記過的交付物（每個檔名最新的版本），而且用安全讀取，不跟隨捷徑檔
      const latest = new Map();
      for (const f of this.store.deliverables(d.id)) latest.set(f.path, f);
      for (const f of latest.values()) {
        if (f.path === '員工回報.md' && latest.size > 1) continue;
        if (f.path.split('/').some((seg) => INSTRUCTION_FILES.has(seg) || seg.startsWith('.'))) continue;
        try {
          const buf = safeReadFile(this.store.workspaceFor(d.id), f.path);
          fs.mkdirSync(path.dirname(path.join(target, f.path)), { recursive: true });
          fs.writeFileSync(path.join(target, f.path), buf);
        } catch { /* 前置檔案不見了就略過，員工會在回報說明 */ }
      }
      depsContext.push({ id: d.id, title: d.title, agentId: d.agentId, relDir });
    }
    return depsContext;
  }

  startTask(t, budgetUsd, s) {
    const workspace = this.store.workspaceFor(t.id);
    const depsContext = this.prepareWorkspace(t, workspace);
    const attempts = t.attempts + 1;
    const startedAt = this.iso();
    const runId = Number(this.db.prepare('INSERT INTO task_runs (task_id, attempt, started_at, reserved_usd) VALUES (?,?,?,?)').run(t.id, attempts, startedAt, budgetUsd).lastInsertRowid);
    this.store.setStatus(t.id, 'running', { startedAt, attempts, workspace, lastError: null });
    this.store.log(t.id, 'dispatch', `第 ${attempts} 次執行，預算上限 US$${budgetUsd.toFixed(2)}，執行器 ${this.executor.name}`);
    const entry = { runId, kill: () => {}, agentId: t.agentId, reservedUsd: budgetUsd, startedAtMs: this.now() };
    this.running.set(t.id, entry);
    const handle = this.executor.run(this.store.get(t.id), {
      workspace, budgetUsd, timeoutMs: (Number(s.taskTimeoutMin) || 20) * 60000, depsContext,
      onActivity: (tool) => {
        const r = this.running.get(t.id);
        if (!r || r.runId !== runId || this.stopped) return;
        r.activity = { tool, at: this.iso() };
        this.store.changed('activity', { taskId: t.id, tool });
      },
    });
    entry.kill = handle.kill;
    if (handle.pid) this.db.prepare('UPDATE task_runs SET pid = ? WHERE id = ?').run(handle.pid, runId);
    // 結束處理再出錯也要接住：記錄並把任務標失敗，絕不讓例外變成未處理而讓伺服器停掉
    return handle.done
      .finally(() => { const d = this.draining.get(t.id); if (d && d.runId === runId) this.draining.delete(t.id); })
      .then((r) => this.finishTask(t.id, runId, r))
      .catch((e) => this.finishTask(t.id, runId, { ok: false, error: String(e && e.message) }))
      .catch((e) => {
        try {
          this.running.delete(t.id);
          this.closeRun(runId, { costUsd: null, outcome: 'error', estimated: true });
          this.store.setStatus(t.id, 'failed', { finishedAt: this.iso(), lastError: `結束處理失敗：${e && e.message}` });
          this.store.notify('error', `任務 #${t.id} 結束處理失敗`, String(e && e.message), { taskId: t.id, agentId: t.agentId });
        } catch { /* 資料庫已關閉等情況 */ }
      });
  }

  /** 結束一輪執行。拿不到實際花費時保留預留金額（估計值）；執行器根本沒啟動時記 0。只處理一次。 */
  closeRun(runId, { costUsd, outcome, estimated = false, ranExecutor = true }) {
    const run = this.db.prepare('SELECT * FROM task_runs WHERE id = ?').get(runId);
    if (!run || run.finished_at) return 0;
    const cost = costUsd != null ? costUsd : ranExecutor ? run.reserved_usd : 0;
    const est = costUsd == null && (ranExecutor || estimated) ? 1 : 0;
    this.db.prepare('UPDATE task_runs SET finished_at = ?, cost_usd = ?, estimated = ?, outcome = ? WHERE id = ?').run(this.iso(), cost, est, outcome, runId);
    this.db.prepare('UPDATE tasks SET cost_usd = COALESCE(cost_usd, 0) + ? WHERE id = ?').run(cost, run.task_id);
    return cost;
  }

  finishTask(id, runId, r) {
    if (this.stopped) return; // 伺服器關閉中，交給下次啟動的 recover() 處理
    const entry = this.running.get(id);
    // 已經不是這一輪（例如緊急停止後又重新開始），舊程序的結束不能影響新的一輪
    if (entry && entry.runId !== runId) { this.closeRun(runId, { costUsd: r.costUsd ?? null, outcome: 'superseded', ranExecutor: r.ranExecutor !== false }); return; }
    this.running.delete(id);
    const ranExecutor = r.ranExecutor !== false;
    const cost = this.closeRun(runId, { costUsd: r.costUsd ?? null, outcome: r.ok ? 'ok' : r.killed ? 'killed' : 'failed', ranExecutor });
    if (r.costUsd == null && ranExecutor && cost > 0) {
      this.store.log(id, 'cost_estimate', `${r.killed ? '任務被中止' : '執行器沒有回報花費'}，實際花費無法取得；保守以本次預算上限 US$${cost.toFixed(2)} 計入（估計值）`);
    }
    const t = this.store.get(id);
    if (!t || t.status !== 'running') return; // 已被緊急停止等改變
    const finishedAt = this.iso();
    const workspace = this.store.workspaceFor(id);
    if (r.resultText) {
      try {
        fs.mkdirSync(workspace, { recursive: true });
        fs.writeFileSync(path.join(workspace, '員工回報.md'), `# 任務 #${id} 員工回報\n\n${r.resultText}\n`);
      } catch (err) { this.store.log(id, 'warning', `無法寫入員工回報：${err.message}`); }
    }
    const { fresh, warnings } = this.store.collectDeliverables(id);
    if (warnings.length) this.store.log(id, 'warning', `交付物掃描注意事項：${warnings.slice(0, 10).join('；')}`);
    // 只有這一輪新產生或改過的檔案才算這次交付；退回重做時沒有新檔案不算完成
    const realFiles = fresh.filter((f) => f !== '員工回報.md');
    const base = { finishedAt, tokens: (t.tokens || 0) + (r.tokens || 0) || r.tokens, sessionId: r.sessionId, resultText: r.resultText || t.resultText };

    if (r.ok && realFiles.length) {
      this.store.setStatus(id, 'review', { ...base, lastError: null, reviewStatus: 'pending' });
      this.store.notify('info', `任務 #${id} 已交付，等待驗收`, `${t.agentId}：${t.title}（${realFiles.length} 個檔案）`, { taskId: id, agentId: t.agentId });
      this.fireEventTriggers(this.store.get(id));
      return;
    }
    const error = r.ok ? '執行結束，但這一輪沒有產生或修改任何成果檔案，不算完成' : r.error || '執行失敗';
    if (t.attempts < t.maxAttempts && !r.killed && ranExecutor) {
      const notBefore = new Date(this.now() + 60000 * t.attempts).toISOString();
      this.store.setStatus(id, 'queued', { ...base, finishedAt: null, lastError: error, notBefore });
      this.store.notify('warning', `任務 #${id} 第 ${t.attempts} 次失敗，稍後重試`, error, { taskId: id, agentId: t.agentId });
    } else {
      this.store.setStatus(id, 'failed', { ...base, lastError: error });
      this.store.notify('error', `任務 #${id} 失敗`, `${t.agentId}：${error}`, { taskId: id, agentId: t.agentId });
    }
  }

  /**
   * 單獨停止一件執行中的任務（老闆按暫停或取消）。
   * 中止程序、以預算上限保守計入花費（估計值），程序真正結束前員工仍算忙碌。
   * 任務不在執行中就回傳 false。
   */
  stopTask(id, mode, note = '') {
    const r = this.running.get(id);
    if (!r) return false;
    const label = mode === 'cancel' ? '取消' : '暫停';
    r.kill(`老闆${label}${note ? `：${note}` : ''}`);
    this.running.delete(id);
    this.draining.set(id, { agentId: r.agentId, runId: r.runId });
    const cost = this.closeRun(r.runId, { costUsd: null, outcome: 'killed' });
    this.store.log(id, 'cost_estimate', `老闆${label}中止執行，實際花費無法取得；保守以本次預算上限 US$${cost.toFixed(2)} 計入（估計值）`);
    return true;
  }

  emergencyStop(on) {
    setSetting(this.db, 'emergencyStop', Boolean(on));
    if (on) {
      for (const [id, r] of this.running) {
        r.kill('緊急停止');
        this.running.delete(id);
        this.draining.set(id, { agentId: r.agentId, runId: r.runId });
        const cost = this.closeRun(r.runId, { costUsd: null, outcome: 'killed' });
        this.store.log(id, 'cost_estimate', `緊急停止中止執行，實際花費無法取得；保守以本次預算上限 US$${cost.toFixed(2)} 計入（估計值）`);
        this.store.setStatus(id, 'paused', { statusBeforePause: 'queued', lastError: '老闆按下緊急停止，任務已中止' });
      }
      this.store.notify('error', '已啟動緊急停止', '所有執行中的任務已中止，新任務不會派發。');
    } else {
      this.store.notify('info', '已解除緊急停止', '任務恢復派發。被中止的任務維持「已暫停」，需要時請手動繼續。');
    }
    this.store.bossAction(on ? 'emergency_stop' : 'emergency_release');
  }

  // ---------- 排程 ----------
  runSchedules(s) {
    if (s.emergencyStop) return;
    const nowMs = this.now();
    const due = this.db.prepare("SELECT * FROM schedules WHERE enabled = 1 AND kind IN ('interval','daily') AND next_run_at IS NOT NULL AND next_run_at <= ?").all(new Date(nowMs).toISOString());
    for (const sc of due) {
      // 同一排程上一個任務還沒結束就不再加，避免堆積
      const open = this.db.prepare("SELECT COUNT(*) AS n FROM tasks WHERE schedule_id = ? AND status IN ('pending_approval','blocked','queued','running','paused')").get(sc.id).n;
      const next = sc.kind === 'interval' ? nowMs + sc.every_minutes * 60000 : nextDailyRun(sc.at_time, nowMs);
      this.db.prepare('UPDATE schedules SET next_run_at = ?, last_run_at = ? WHERE id = ?').run(next ? new Date(next).toISOString() : null, new Date(nowMs).toISOString(), sc.id);
      if (open) continue;
      try {
        // 執行長每日派工：附上過去 24 小時交付的成果（副本會放進工作資料夾），以及目前公司狀況，執行長才知道接下來要派什麼
        let instructions = sc.instructions;
        let dependsOn = [];
        if (sc.plan_mode) {
          const since = new Date(nowMs - 24 * 3600e3).toISOString();
          // 只依賴已驗收的成果；等驗收的只列出來，避免老闆退回重做時派工任務被卡住或判失敗
          dependsOn = this.db.prepare("SELECT id FROM tasks WHERE status = 'accepted' AND finished_at >= ? ORDER BY finished_at DESC LIMIT 10").all(since).map((r) => r.id);
          const inReview = this.db.prepare("SELECT id, title, agent_id FROM tasks WHERE status = 'review' ORDER BY finished_at DESC LIMIT 15").all();
          const count = (st) => this.db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE status IN (${st.map(() => '?').join(',')})`).get(...st).n;
          const failed = this.db.prepare("SELECT id, title, agent_id, last_error FROM tasks WHERE status = 'failed' AND updated_at >= ? LIMIT 10").all(since);
          instructions += `\n\n## 公司目前狀況（系統自動附上，${new Date(nowMs).toISOString()}）\n- 過去 24 小時已驗收：${dependsOn.length} 件（成果副本在工作資料夾的前置成果資料夾）\n- 已交付、等老闆驗收（還不能當定案依據）：${inReview.length ? inReview.map((x) => `#${x.id}「${x.title}」（${x.agent_id}）`).join('；') : '無'}\n- 等老闆批准：${count(['pending_approval'])} 件；等老闆驗收：${count(['review'])} 件；排隊或執行中：${count(['queued', 'blocked', 'running'])} 件\n- 過去 24 小時失敗：${failed.length ? failed.map((x) => `#${x.id}「${x.title}」（${x.agent_id}）：${x.last_error || '未記錄'}`).join('；') : '無'}\n- 今日預算：每日上限 US${s.dailyBudgetUsd}，單一任務上限 US${s.taskBudgetUsd}`;
        }
        this.store.create({ title: sc.title, instructions, acceptance: sc.acceptance, agentId: sc.agent_id, source: 'schedule', scheduleId: sc.id, requiresApproval: Boolean(sc.requires_approval), planMode: Boolean(sc.plan_mode), dependsOn });
      } catch (err) {
        // 單一排程出錯（例如員工已不在名冊）不影響其他排程與派工
        this.store.notify('error', `排程 #${sc.id}「${sc.title}」無法建立任務`, err.message);
      }
    }
  }

  fireEventTriggers(task) {
    if (!task || !DELIVERED.includes(task.status)) return;
    const rows = this.db.prepare("SELECT * FROM schedules WHERE enabled = 1 AND kind = 'on_delivered' AND trigger_agent_id = ?").all(task.agentId);
    for (const sc of rows) {
      if (task.scheduleId === sc.id) continue; // 不自己觸發自己
      // 接續鏈太長代表排程互相觸發，停下來請老闆決定，避免無限派工花錢
      if (task.triggerDepth >= MAX_TRIGGER_DEPTH) {
        this.store.notify('warning', `排程 #${sc.id} 沒有接續觸發`, `任務 #${task.id} 已經是第 ${task.triggerDepth} 層接續任務，可能是排程互相觸發，已停止自動接續。`, { taskId: task.id });
        continue;
      }
      // 同一件任務被退回重做或重跑後再次交付，不重複觸發
      const fired = this.db.prepare('INSERT OR IGNORE INTO schedule_fires (schedule_id, source_task_id, at) VALUES (?,?,?)').run(sc.id, task.id, this.iso()).changes;
      if (!fired) continue;
      try {
        this.store.create({
          title: `${sc.title}（接續任務 #${task.id}）`.slice(0, 200), instructions: `${sc.instructions}\n\n請參考任務 #${task.id}「${task.title}」的成果。`,
          acceptance: sc.acceptance, agentId: sc.agent_id, source: 'schedule', scheduleId: sc.id, dependsOn: [task.id], requiresApproval: Boolean(sc.requires_approval),
          triggerDepth: task.triggerDepth + 1,
        });
      } catch (err) {
        this.store.notify('error', `排程 #${sc.id}「${sc.title}」無法建立接續任務`, err.message);
      }
    }
  }
}
