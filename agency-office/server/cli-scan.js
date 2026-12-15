// 單次掃描並輸出 Phase 1 盤點結果（JSON），用來留存驗收證據。
import { loadConfig } from './config.js';
import { Monitor } from './monitor.js';

const m = new Monitor(loadConfig());
const snap = m.scan();
m.stop();
const byDept = {};
for (const a of snap.agents) byDept[a.department.name] = (byDept[a.department.name] || 0) + 1;
const out = {
  generatedAt: snap.generatedAt,
  today: snap.today,
  summary: snap.summary,
  agentsByDepartment: byDept,
  agentsWithRuns: snap.agents.filter((a) => a.everAssigned).map((a) => ({ id: a.id, source: a.source, status: a.statusLabel, runs: a.stats.totalRuns, completed: a.stats.completed, tokens: a.stats.totalTokens })),
  problems: snap.problems,
  sources: snap.sources,
};
console.log(JSON.stringify(out, null, 2));
