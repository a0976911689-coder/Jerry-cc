// 狀態監控：定時掃描名冊與執行紀錄，寫入資料庫，並通知訂閱者。
import { EventEmitter } from 'node:events';
import { loadRegistry, listDepartments } from './registry.js';
import { scanRuns } from './transcripts.js';
import { buildOffice } from './status.js';
import { openDb, upsertRuns, recordScan, recentEvents } from './db.js';

export class Monitor extends EventEmitter {
  constructor(config, { now = () => Date.now() } = {}) {
    super();
    this.config = config;
    this.now = now;
    this.db = openDb(config.dbPath);
    this.snapshot = null;
    this.timer = null;
    this.parseCache = new Map();   // 紀錄檔解析快取（只讀新增內容）
    this.runSig = new Map();       // 每筆 run 上次寫入的內容，沒變就不重寫
    this.lastScanLogMs = 0;
  }

  scan() {
    const t0 = Date.now();
    const nowMs = this.now();
    const registry = loadRegistry(this.config.agentsDir);
    const { runs, fileErrors, transcriptCount } = scanRuns(this.config.projectsDir, { now: nowMs, staleAfterMs: this.config.staleAfterMs, cache: this.parseCache });
    const nowIso = new Date(nowMs).toISOString();
    const changed = runs.filter((r) => {
      const sig = JSON.stringify([r.status, r.endedAt, r.agentId, r.totalTokens, r.durationMs, r.evidence]);
      if (this.runSig.get(r.toolUseId) === sig) return false;
      this.runSig.set(r.toolUseId, sig);
      return true;
    });
    const events = changed.length ? upsertRuns(this.db, changed, nowIso) : [];
    const office = buildOffice(registry.agents, runs, { now: nowMs, timeZone: this.config.timeZone });
    const problems = [...registry.problems, ...fileErrors.map((e) => ({ file: e.file, reason: `紀錄檔讀取失敗：${e.reason}` }))];
    const durationMs = Date.now() - t0;
    // 掃描紀錄：有變化才記，沒變化最多 10 分鐘記一次，避免資料表無限膨脹。
    if (events.length || nowMs - this.lastScanLogMs >= 10 * 60 * 1000) {
      recordScan(this.db, { at: nowIso, agents: office.agents.length, runs: runs.length, transcripts: transcriptCount, problems: problems.length, durationMs });
      this.lastScanLogMs = nowMs;
    }

    this.snapshot = {
      generatedAt: nowIso,
      today: office.today,
      timeZone: this.config.timeZone,
      summary: office.summary,
      departments: listDepartments(),
      agents: office.agents,
      runs: runs.slice().reverse().slice(0, 200),
      events: recentEvents(this.db, 50),
      problems,
      sources: {
        agentsDir: this.config.agentsDir,
        projectsDir: this.config.projectsDir,
        transcripts: transcriptCount,
        scanMs: durationMs,
      },
    };
    this.emit('snapshot', this.snapshot, events);
    return this.snapshot;
  }

  start() {
    this.scan();
    this.timer = setInterval(() => {
      try { this.scan(); } catch (err) { this.emit('scan-error', err); }
    }, this.config.scanIntervalMs);
    this.timer.unref?.();
    return this;
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.db.close();
  }
}
