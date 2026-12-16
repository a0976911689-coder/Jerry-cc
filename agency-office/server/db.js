// 持久化工作紀錄（SQLite，使用 Node 內建 node:sqlite，不需安裝套件）。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  tool_use_id TEXT PRIMARY KEY,
  agent_type TEXT NOT NULL,
  agent_id TEXT,
  description TEXT,
  project TEXT,
  session_id TEXT,
  spawned_by TEXT,
  started_at TEXT,
  ended_at TEXT,
  status TEXT NOT NULL,
  total_tokens INTEGER,
  duration_ms INTEGER,
  tool_use_count INTEGER,
  model TEXT,
  evidence TEXT,
  first_seen_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS runs_agent ON runs(agent_type);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  tool_use_id TEXT NOT NULL,
  agent_type TEXT NOT NULL,
  from_status TEXT,
  to_status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS scans (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  agents INTEGER NOT NULL,
  runs INTEGER NOT NULL,
  transcripts INTEGER NOT NULL,
  problems INTEGER NOT NULL,
  duration_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  acceptance TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL,
  status TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 2,
  source TEXT NOT NULL DEFAULT 'boss',
  meeting_id INTEGER,
  meeting_phase INTEGER,
  schedule_id INTEGER,
  requires_approval INTEGER NOT NULL DEFAULT 0,
  approved_at TEXT,
  due_at TEXT,
  not_before TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 2,
  rework_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  result_text TEXT,
  cost_usd REAL,
  tokens INTEGER,
  session_id TEXT,
  workspace TEXT,
  review_status TEXT,
  review_note TEXT,
  reviewed_at TEXT,
  status_before_pause TEXT
);
CREATE INDEX IF NOT EXISTS tasks_status ON tasks(status);
CREATE INDEX IF NOT EXISTS tasks_agent ON tasks(agent_id);
CREATE TABLE IF NOT EXISTS task_deps (
  task_id INTEGER NOT NULL,
  depends_on INTEGER NOT NULL,
  PRIMARY KEY (task_id, depends_on)
);
CREATE TABLE IF NOT EXISTS task_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  at TEXT NOT NULL,
  type TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS task_events_task ON task_events(task_id);
CREATE TABLE IF NOT EXISTS deliverables (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  rel_path TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE (task_id, rel_path, sha256)
);
CREATE TABLE IF NOT EXISTS schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  instructions TEXT NOT NULL DEFAULT '',
  acceptance TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL,
  every_minutes INTEGER,
  at_time TEXT,
  trigger_agent_id TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  requires_approval INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT,
  last_run_at TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meetings (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  title TEXT NOT NULL,
  topic TEXT NOT NULL,
  participants TEXT NOT NULL,
  director_id TEXT NOT NULL,
  status TEXT NOT NULL,
  phase INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  finished_at TEXT,
  decision TEXT,
  plan TEXT,
  error TEXT
);
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  level TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  task_id INTEGER,
  agent_id TEXT,
  read INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS boss_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  action TEXT NOT NULL,
  agent_id TEXT,
  task_id INTEGER,
  note TEXT NOT NULL DEFAULT ''
);
-- 每一輪執行一筆：預算以這裡為準。派工時先記下預留金額，結束時改成實際花費；
-- 拿不到實際花費（被中止、伺服器重啟）就保留預留金額並標示 estimated=1。
CREATE TABLE IF NOT EXISTS task_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  reserved_usd REAL NOT NULL DEFAULT 0,
  cost_usd REAL,
  estimated INTEGER NOT NULL DEFAULT 0,
  outcome TEXT,
  pid INTEGER
);
CREATE INDEX IF NOT EXISTS task_runs_task ON task_runs(task_id);
-- 「交付後接續」排程：同一個排程對同一件來源任務只觸發一次
CREATE TABLE IF NOT EXISTS schedule_fires (
  schedule_id INTEGER NOT NULL,
  source_task_id INTEGER NOT NULL,
  at TEXT NOT NULL,
  PRIMARY KEY (schedule_id, source_task_id)
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

export const DEFAULT_SETTINGS = {
  dailyBudgetUsd: 10,     // 每天最多花多少（美元）
  taskBudgetUsd: 2,       // 單一任務上限
  concurrency: 2,         // 同時執行幾個任務
  executorEnabled: true,  // 是否允許實際呼叫子代理
  emergencyStop: false,   // 緊急停止
  autoApproveSystemTasks: false, // 系統自動產生的任務是否免批准
  taskTimeoutMin: 20,
  lastVisitAt: null,
  previousVisitAt: null,
};

export function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(dbPath);
  // 資料庫有所有任務內容與決策紀錄，只給自己讀寫
  if (dbPath !== ':memory:') { try { fs.chmodSync(path.dirname(dbPath), 0o700); fs.chmodSync(dbPath, 0o600); } catch { /* Windows 等不支援 */ } }
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 3000;');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

function migrate(db) {
  const cols = new Set(db.prepare('PRAGMA table_info(tasks)').all().map((c) => c.name));
  // 觸發鏈深度：排程接續產生的任務一層一層往下記，超過上限就不再自動接續
  if (!cols.has('trigger_depth')) db.exec('ALTER TABLE tasks ADD COLUMN trigger_depth INTEGER NOT NULL DEFAULT 0');
  // 執行長派工：plan_mode=1 的任務交付後，系統讀它的 plan.json 建立下一批任務；plan_auto=1 代表老闆已授權這批不用逐件批准
  if (!cols.has('plan_mode')) db.exec('ALTER TABLE tasks ADD COLUMN plan_mode INTEGER NOT NULL DEFAULT 0');
  if (!cols.has('plan_root')) db.exec('ALTER TABLE tasks ADD COLUMN plan_root INTEGER');
  if (!cols.has('plan_auto')) db.exec('ALTER TABLE tasks ADD COLUMN plan_auto INTEGER NOT NULL DEFAULT 0');
  const scols = new Set(db.prepare('PRAGMA table_info(schedules)').all().map((c) => c.name));
  if (!scols.has('plan_mode')) db.exec('ALTER TABLE schedules ADD COLUMN plan_mode INTEGER NOT NULL DEFAULT 0');
  db.exec('CREATE TABLE IF NOT EXISTS plan_runs (task_id INTEGER PRIMARY KEY, at TEXT NOT NULL, result TEXT NOT NULL)');
  // 舊資料：有花費但沒有執行紀錄的任務，補一筆，讓每日花費算得到
  const hasRuns = db.prepare('SELECT COUNT(*) AS n FROM task_runs').get().n;
  if (!hasRuns) {
    db.exec(`INSERT INTO task_runs (task_id, attempt, started_at, finished_at, reserved_usd, cost_usd, estimated, outcome)
      SELECT id, attempts, COALESCE(started_at, created_at), COALESCE(finished_at, updated_at), 0, cost_usd, 0, 'migrated'
      FROM tasks WHERE cost_usd IS NOT NULL`);
  }
}

export function tx(db, fn) {
  db.exec('BEGIN');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/** 寫入（或更新）runs；狀態有變化時記一筆 event。回傳新增的事件。 */
export function upsertRuns(db, runs, nowIso = new Date().toISOString()) {
  const get = db.prepare('SELECT status FROM runs WHERE tool_use_id = ?');
  const ins = db.prepare(`INSERT INTO runs (tool_use_id, agent_type, agent_id, description, project, session_id, spawned_by,
      started_at, ended_at, status, total_tokens, duration_ms, tool_use_count, model, evidence, first_seen_at, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(tool_use_id) DO UPDATE SET agent_id=excluded.agent_id, ended_at=excluded.ended_at, status=excluded.status,
      total_tokens=excluded.total_tokens, duration_ms=excluded.duration_ms, tool_use_count=excluded.tool_use_count,
      model=excluded.model, evidence=excluded.evidence, updated_at=excluded.updated_at`);
  const ev = db.prepare('INSERT INTO events (at, tool_use_id, agent_type, from_status, to_status) VALUES (?,?,?,?,?)');
  const events = [];
  tx(db, () => {
    for (const r of runs) {
      const prev = get.get(r.toolUseId);
      const n = (v) => (v === undefined ? null : v);
      ins.run(r.toolUseId, r.agentType, n(r.agentId), n(r.description), n(r.project), n(r.sessionId), n(r.spawnedBy),
        n(r.startedAt), n(r.endedAt), r.status, n(r.totalTokens), n(r.durationMs), n(r.toolUseCount), n(r.model), n(r.evidence), nowIso, nowIso);
      if (!prev || prev.status !== r.status) {
        const e = { at: nowIso, toolUseId: r.toolUseId, agentType: r.agentType, from: prev ? prev.status : null, to: r.status };
        ev.run(e.at, e.toolUseId, e.agentType, e.from, e.to);
        events.push(e);
      }
    }
  });
  return events;
}

export function recordScan(db, s) {
  db.prepare('INSERT INTO scans (at, agents, runs, transcripts, problems, duration_ms) VALUES (?,?,?,?,?,?)')
    .run(s.at, s.agents, s.runs, s.transcripts, s.problems, s.durationMs);
}

export function recentEvents(db, limit = 50) {
  return db.prepare('SELECT at, tool_use_id AS toolUseId, agent_type AS agentType, from_status AS "from", to_status AS "to" FROM events ORDER BY id DESC LIMIT ?').all(limit);
}

export function countRows(db, table) {
  if (!['runs', 'events', 'scans', 'tasks', 'task_events', 'deliverables', 'notifications', 'meetings', 'schedules', 'boss_actions', 'task_runs'].includes(table)) throw new Error('bad table');
  return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
}

export function getSettings(db) {
  const out = { ...DEFAULT_SETTINGS };
  for (const row of db.prepare('SELECT key, value FROM settings').all()) {
    try { out[row.key] = JSON.parse(row.value); } catch { /* 略過壞值 */ }
  }
  return out;
}

export function setSetting(db, key, value) {
  if (!Object.hasOwn(DEFAULT_SETTINGS, key)) throw new Error(`未知設定：${key}`);
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}
