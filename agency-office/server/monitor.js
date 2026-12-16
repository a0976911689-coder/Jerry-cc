// 公司營運核心：整合名冊、對話紀錄、任務、會議、排程，產生即時快照並通知前端。
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { loadRegistry, listDepartments, BUILT_IN_AGENTS } from './registry.js';
import { scanRuns } from './transcripts.js';
import { buildOffice } from './status.js';
import { openDb, upsertRuns, recordScan, recentEvents, getSettings } from './db.js';
import { TaskStore } from './tasks.js';
import { Scheduler } from './scheduler.js';
import { MeetingService } from './meetings.js';
import { CeoPlanner } from './ceo.js';
import { HookTracker } from './hooks.js';

export class Monitor extends EventEmitter {
  /**
   * @param {object} config
   * @param {{now?: () => number, executor?: object|null, startScheduler?: boolean}} opts
   */
  constructor(config, { now = () => Date.now(), executor = null } = {}) {
    super();
    this.config = config;
    this.now = now;
    this.db = openDb(config.dbPath);
    this.snapshot = null;
    this.timer = null;
    this.parseCache = new Map();
    this.runSig = new Map();
    this.lastScanLogMs = 0;
    this.lastRuns = [];
    this.registry = loadRegistry(config.agentsDir);

    this.store = new TaskStore(this.db, {
      now, workspacesDir: config.workspacesDir || path.join(path.dirname(config.dbPath), 'workspaces'),
      agentExists: (id) => this.agentExists(id),
    });
    this.scheduler = new Scheduler({ db: this.db, store: this.store, executor, now, tickMs: config.tickMs || 3000 });
    // Claude Code Hooks 即時事件（工作階段、子代理開始/結束、工具使用）
    this.hooks = new HookTracker(this.db, {
      now, staleAfterMs: config.staleAfterMs || 15 * 60 * 1000,
      taskForSession: (sid) => { const r = this.db.prepare('SELECT id FROM tasks WHERE session_id = ?').get(sid); return r ? r.id : null; },
    });
    const ids = new Set(this.registry.agents.map((a) => a.id));
    this.meetings = new MeetingService({
      db: this.db, store: this.store, now, agentExists: (id) => this.agentExists(id),
      defaultDirector: ['Software Architect', 'Agents Orchestrator'].find((n) => ids.has(n)) || null,
    });

    // 執行長派工：派工任務交付後依 plan.json 建立下一批任務
    this.ceo = new CeoPlanner({ db: this.db, store: this.store, now, agentExists: (id) => this.agentExists(id) });

    this.pendingRebuild = null;
    this.store.onChange((kind, payload) => {
      if (this.closed) return;
      if (kind === 'notification') this.emit('notification', payload);
      if (this.pendingRebuild) return;
      this.pendingRebuild = setTimeout(() => { this.pendingRebuild = null; if (!this.closed) this.rebuild(); }, 200);
      this.pendingRebuild.unref?.();
    });
  }

  agentExists(id) {
    return this.registry.agents.some((a) => a.id === id) || Object.prototype.hasOwnProperty.call(BUILT_IN_AGENTS, id);
  }

  /** 完整掃描（含對話紀錄），定時執行 */
  scan() {
    const t0 = Date.now();
    const nowMs = this.now();
    this.registry = loadRegistry(this.config.agentsDir);
    const { runs, fileErrors, transcriptCount } = scanRuns(this.config.projectsDir, { now: nowMs, staleAfterMs: this.config.staleAfterMs, cache: this.parseCache });
    const nowIso = new Date(nowMs).toISOString();
    const changed = runs.filter((r) => {
      const sig = JSON.stringify([r.status, r.endedAt, r.agentId, r.totalTokens, r.durationMs, r.evidence]);
      if (this.runSig.get(r.toolUseId) === sig) return false;
      this.runSig.set(r.toolUseId, sig);
      return true;
    });
    const events = changed.length ? upsertRuns(this.db, changed, nowIso) : [];
    this.lastRuns = runs;
    this.fileErrors = fileErrors;
    this.transcriptCount = transcriptCount;
    const snap = this.rebuild({ events, scanMs: Date.now() - t0 });
    if (events.length || nowMs - this.lastScanLogMs >= 10 * 60 * 1000) {
      recordScan(this.db, { at: nowIso, agents: snap.agents.length, runs: runs.length, transcripts: transcriptCount, problems: snap.problems.length, durationMs: Date.now() - t0 });
      this.lastScanLogMs = nowMs;
    }
    return snap;
  }

  /** 收到 Claude Code Hooks 事件：記錄並立即更新快照 */
  ingestHook(body) {
    const r = this.hooks.ingest(body);
    // 平行子代理每秒可能有幾十個工具事件：合併成 200ms 一次重建
    if (!this.pendingRebuild && !this.closed) {
      this.pendingRebuild = setTimeout(() => { this.pendingRebuild = null; if (!this.closed) this.rebuild(); }, 200);
      this.pendingRebuild.unref?.();
    }
    return r;
  }

  /** 只重算快照（任務變動時呼叫，不重讀紀錄檔） */
  rebuild({ events = [], scanMs } = {}) {
    const nowMs = this.now();
    const settings = getSettings(this.db);
    const tasks = this.store.list({ limit: 5000 }).map((t) => {
      const a = t.status === 'running' ? this.scheduler.activityOf(t.id) : null;
      return a ? { ...t, currentTool: a.tool, currentToolAt: a.at } : t;
    });
    const dispatchable = Boolean(settings.executorEnabled && !settings.emergencyStop && this.scheduler.executorAvailable);
    const b = this.scheduler.budgetState();
    const budgetBlocked = b.remainingUsd < Math.min(0.5, Number(settings.taskBudgetUsd) || 0.5);
    const runs = this.hooks.mergeIntoRuns(this.lastRuns);
    const office = buildOffice(this.registry.agents, runs, { now: nowMs, timeZone: this.config.timeZone, tasks, dispatchable, budgetBlocked });
    const problems = [...this.registry.problems, ...(this.fileErrors || []).map((e) => ({ file: e.file, reason: `紀錄檔讀取失敗：${e.reason}` }))];
    const unread = this.db.prepare('SELECT COUNT(*) AS n FROM notifications WHERE read = 0').get().n;
    this.snapshot = {
      generatedAt: new Date(nowMs).toISOString(),
      today: office.today,
      timeZone: this.config.timeZone,
      summary: { ...office.summary, unreadNotifications: unread },
      departments: listDepartments(),
      agents: office.agents,
      runs: runs.slice().reverse().slice(0, 200),
      instances: this.hooks.instances({ limit: 100 }),
      tasks: tasks.slice(0, 300),
      meetings: this.meetings.list().slice(0, 30),
      events: recentEvents(this.db, 50),
      problems,
      system: {
        executor: this.scheduler.executor ? this.scheduler.executor.name : null,
        executorAvailable: this.scheduler.executorAvailable,
        executorUnavailableReason: this.scheduler.executor && !this.scheduler.executorAvailable ? this.scheduler.executor.unavailableReason || null : null,
        executorEnabled: settings.executorEnabled,
        emergencyStop: settings.emergencyStop,
        dispatchable,
        concurrency: settings.concurrency,
        runningNow: this.scheduler.running.size,
        budget: this.scheduler.budgetState(),
        hooksLastEventAt: this.hooks.lastEventAt(),
      },
      sources: {
        agentsDir: this.config.agentsDir,
        projectsDir: this.config.projectsDir,
        transcripts: this.transcriptCount || 0,
        scanMs: scanMs ?? (this.snapshot && this.snapshot.sources.scanMs) ?? 0,
      },
    };
    this.emit('snapshot', this.snapshot, events);
    return this.snapshot;
  }

  start({ scheduler = true } = {}) {
    this.scan();
    if (scheduler) this.scheduler.start();
    this.timer = setInterval(() => {
      try { this.scan(); } catch (err) { this.emit('scan-error', err); }
    }, this.config.scanIntervalMs);
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    if (this.pendingRebuild) clearTimeout(this.pendingRebuild);
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.scheduler.stop();
    for (const r of this.scheduler.running.values()) r.kill('伺服器關閉');
    this.db.close();
  }
}
