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
`;

export function openDb(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  return db;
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
  db.exec('BEGIN');
  try {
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
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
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
  if (!['runs', 'events', 'scans'].includes(table)) throw new Error('bad table');
  return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
}
