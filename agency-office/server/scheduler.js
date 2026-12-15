// 背景調度：任務佇列、依賴、預算、重試、中斷後恢復、排程、事件觸發、緊急停止。
// 獨立於前端：關掉網頁，只要伺服器還在跑，任務就繼續。
import fs from 'node:fs';
import path from 'node:path';
import { getSettings, setSetting } from './db.js';
import { DELIVERED } from './tasks.js';
import { taipeiDay } from './status.js';

const TZ = 'Asia/Taipei';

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
    this.running = new Map(); // taskId -> { kill, agentId, reservedUsd }
    this.timer = null;
    this.executorAvailable = executor ? executor.available() : false;
    this.lastBudgetNoticeDay = null;
  }

  iso() { return new Date(this.now()).toISOString(); }

  /** 執行中任務最近使用的工具（來自執行器串流） */
  activityOf(taskId) { const r = this.running.get(taskId); return r && r.activity ? r.activity : null; }

  /** 伺服器重啟：資料庫裡還標「執行中」的任務，程序已不在，改回排隊（或失敗）。 */
  recover() {
    const stale = this.store.list({ status: ['running'] });
    for (const t of stale) {
      if (this.running.has(t.id)) continue;
      this.chargeUnknownCost(t.id, Number(getSettings(this.db).taskBudgetUsd) || 0, '伺服器重啟時任務中斷');
      if (t.attempts >= t.maxAttempts) {
        this.store.setStatus(t.id, 'failed', { finishedAt: this.iso(), lastError: '伺服器重啟時任務中斷，且已達重試上限' });
        this.store.notify('error', `任務 #${t.id} 失敗`, '伺服器重啟時中斷，已達重試上限', { taskId: t.id, agentId: t.agentId });
      } else {
        this.store.setStatus(t.id, 'queued', { notBefore: null, lastError: '伺服器重啟時任務中斷，已重新排入' });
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

  spentToday() {
    const today = taipeiDay(new Date(this.now()), TZ);
    // 重試中的任務 finished_at 是空的，但已經花了錢，所以改用最後更新時間
    const rows = this.db.prepare('SELECT COALESCE(finished_at, updated_at) AS at, cost_usd FROM tasks WHERE cost_usd IS NOT NULL').all();
    return rows.filter((r) => r.at && taipeiDay(r.at, TZ) === today).reduce((s, r) => s + r.cost_usd, 0);
  }

  budgetState() {
    const s = getSettings(this.db);
    const spent = this.spentToday();
    const reserved = [...this.running.values()].reduce((x, r) => x + r.reservedUsd, 0);
    return { dailyBudgetUsd: s.dailyBudgetUsd, taskBudgetUsd: s.taskBudgetUsd, spentTodayUsd: spent, reservedUsd: reserved, remainingUsd: Math.max(0, s.dailyBudgetUsd - spent - reserved) };
  }

  async tick() {
    if (this.stopped) return;
    const s = getSettings(this.db);
    this.runSchedules(s);
    if (s.emergencyStop) return;
    if (!s.executorEnabled || !this.executorAvailable) return;

    const nowIso = this.iso();
    const busyAgents = new Set([...this.running.values()].map((r) => r.agentId));
    const queued = this.db.prepare(`SELECT id FROM tasks WHERE status = 'queued' AND (not_before IS NULL OR not_before <= ?)
      ORDER BY priority ASC, id ASC`).all(nowIso).map((r) => this.store.get(r.id));
    for (const t of queued) {
      if (this.running.size >= Math.max(1, Number(s.concurrency) || 1)) break;
      if (busyAgents.has(t.agentId)) continue; // 一位員工一次做一件事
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
      this.startTask(t, taskBudget, s);
    }
  }

  startTask(t, budgetUsd, s) {
    const workspace = this.store.workspaceFor(t.id);
    fs.mkdirSync(workspace, { recursive: true });
    const deps = this.store.deps(t.id).map((d) => this.store.get(d)).filter(Boolean);
    const depsContext = deps.map((d) => ({ id: d.id, title: d.title, agentId: d.agentId, workspace: this.store.workspaceFor(d.id) }));
    const attempts = t.attempts + 1;
    this.store.setStatus(t.id, 'running', { startedAt: this.iso(), attempts, workspace, lastError: null });
    this.store.log(t.id, 'dispatch', `第 ${attempts} 次執行，預算上限 US$${budgetUsd.toFixed(2)}，執行器 ${this.executor.name}`);
    const handle = this.executor.run(this.store.get(t.id), {
      workspace, budgetUsd, timeoutMs: (Number(s.taskTimeoutMin) || 20) * 60000,
      addDirs: depsContext.map((d) => d.workspace).filter((d) => fs.existsSync(d)), depsContext,
      onActivity: (tool) => {
        const r = this.running.get(t.id);
        if (!r || this.stopped) return;
        r.activity = { tool, at: this.iso() };
        this.store.changed('activity', { taskId: t.id, tool });
      },
    });
    this.running.set(t.id, { kill: handle.kill, agentId: t.agentId, reservedUsd: budgetUsd });
    return handle.done.then((r) => this.finishTask(t.id, r)).catch((e) => this.finishTask(t.id, { ok: false, error: String(e && e.message) }));
  }

  // 執行被中斷（逾時、緊急停止、伺服器重啟）時，執行器拿不到實際花費。
  // 為了不讓預算少算，保守地把這次的預算上限當成已花費，並在紀錄寫明是估計值。
  chargeUnknownCost(id, reservedUsd, why) {
    const t = this.store.get(id);
    if (!t || !(reservedUsd > 0)) return;
    this.db.prepare('UPDATE tasks SET cost_usd = COALESCE(cost_usd, 0) + ?, updated_at = ? WHERE id = ?').run(reservedUsd, this.iso(), id);
    this.store.log(id, 'cost_estimate', `${why}，實際花費無法取得；保守以本次預算上限 US$${reservedUsd.toFixed(2)} 計入（估計值）`);
  }

  finishTask(id, r) {
    if (this.stopped) return; // 伺服器關閉中，交給下次啟動的 recover() 處理
    const reservedUsd = this.running.get(id)?.reservedUsd || 0;
    this.running.delete(id);
    const t = this.store.get(id);
    if (!t || t.status !== 'running') return; // 已被緊急停止等改變
    if (r.costUsd == null && r.ranExecutor !== false) {
      this.chargeUnknownCost(id, reservedUsd, r.killed ? '任務被中止' : '執行器沒有回報花費');
      r = { ...r, costUsd: null };
      Object.assign(t, this.store.get(id));
    }
    const finishedAt = this.iso();
    const workspace = this.store.workspaceFor(id);
    if (r.resultText) {
      fs.mkdirSync(workspace, { recursive: true });
      fs.writeFileSync(path.join(workspace, '員工回報.md'), `# 任務 #${id} 員工回報\n\n${r.resultText}\n`);
    }
    const deliverables = this.store.collectDeliverables(id);
    const realFiles = deliverables.filter((d) => d.path !== '員工回報.md');
    const base = { finishedAt, costUsd: (t.costUsd || 0) + (r.costUsd || 0) || r.costUsd, tokens: (t.tokens || 0) + (r.tokens || 0) || r.tokens, sessionId: r.sessionId, resultText: r.resultText || t.resultText };

    if (r.ok && realFiles.length) {
      this.store.setStatus(id, 'review', { ...base, lastError: null, reviewStatus: 'pending' });
      this.store.notify('info', `任務 #${id} 已交付，等待驗收`, `${t.agentId}：${t.title}（${realFiles.length} 個檔案）`, { taskId: id, agentId: t.agentId });
      this.fireEventTriggers(this.store.get(id));
      return;
    }
    const error = r.ok ? '執行結束，但工作資料夾裡沒有任何成果檔案，不算完成' : r.error || '執行失敗';
    if (t.attempts < t.maxAttempts && !r.killed) {
      const notBefore = new Date(this.now() + 60000 * t.attempts).toISOString();
      this.store.setStatus(id, 'queued', { ...base, finishedAt: null, lastError: error, notBefore });
      this.store.notify('warning', `任務 #${id} 第 ${t.attempts} 次失敗，稍後重試`, error, { taskId: id, agentId: t.agentId });
    } else {
      this.store.setStatus(id, 'failed', { ...base, lastError: error });
      this.store.notify('error', `任務 #${id} 失敗`, `${t.agentId}：${error}`, { taskId: id, agentId: t.agentId });
    }
  }

  emergencyStop(on) {
    setSetting(this.db, 'emergencyStop', Boolean(on));
    if (on) {
      for (const [id, r] of this.running) {
        r.kill('緊急停止');
        this.running.delete(id);
        this.chargeUnknownCost(id, r.reservedUsd, '緊急停止中止執行');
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
      this.store.create({ title: sc.title, instructions: sc.instructions, acceptance: sc.acceptance, agentId: sc.agent_id, source: 'schedule', scheduleId: sc.id, requiresApproval: Boolean(sc.requires_approval) });
    }
  }

  fireEventTriggers(task) {
    if (!task || !DELIVERED.includes(task.status)) return;
    const rows = this.db.prepare("SELECT * FROM schedules WHERE enabled = 1 AND kind = 'on_delivered' AND trigger_agent_id = ?").all(task.agentId);
    for (const sc of rows) {
      if (task.scheduleId === sc.id) continue; // 不自己觸發自己
      this.store.create({
        title: `${sc.title}（接續任務 #${task.id}）`, instructions: `${sc.instructions}\n\n請參考任務 #${task.id}「${task.title}」的成果。`,
        acceptance: sc.acceptance, agentId: sc.agent_id, source: 'schedule', scheduleId: sc.id, dependsOn: [task.id], requiresApproval: Boolean(sc.requires_approval),
      });
    }
  }
}
