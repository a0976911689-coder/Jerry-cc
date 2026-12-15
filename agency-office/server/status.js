// 依真實執行紀錄計算每位員工狀態與公司總覽。
// 沒有紀錄就是「待命」，紀錄斷掉就是「狀態未知」，絕不虛構「工作中」。
import { builtInAgent } from './registry.js';

export const AGENT_STATUS = {
  working: { label: '執行中', order: 0 },
  unknown: { label: '狀態未知', order: 1 },
  error: { label: '異常', order: 2 },
  done: { label: '今日已交付', order: 3 },
  idle: { label: '待命', order: 4 },
};

export const RUN_STATUS_LABEL = {
  running: '執行中',
  completed: '已完成',
  failed: '失敗',
  interrupted: '已中斷',
  unknown: '狀態未知',
};

/** 以台灣時區取得 YYYY-MM-DD */
export function taipeiDay(input, timeZone = 'Asia/Taipei') {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) return null;
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}

export function buildOffice(registryAgents, runs, { now = Date.now(), timeZone = 'Asia/Taipei' } = {}) {
  const today = taipeiDay(new Date(now), timeZone);
  const byId = new Map(registryAgents.map((a) => [a.id, { ...a, runs: [] }]));

  for (const r of runs) {
    if (!byId.has(r.agentType)) byId.set(r.agentType, { ...builtInAgent(r.agentType), runs: [] });
    byId.get(r.agentType).runs.push(r);
  }

  const agents = [];
  for (const a of byId.values()) {
    const runsSorted = a.runs.slice().sort((x, y) => String(y.startedAt).localeCompare(String(x.startedAt)));
    const active = runsSorted.filter((r) => r.status === 'running');
    const finished = runsSorted.filter((r) => ['completed', 'failed', 'interrupted'].includes(r.status));
    const latestFinished = finished[0] || null;
    // 只有比最近一次結案還新的「未知」任務才影響目前狀態；舊的未知不會永遠卡住。
    const unknown = runsSorted.filter((r) => r.status === 'unknown' &&
      (!latestFinished || String(r.startedAt) > String(latestFinished.startedAt)));

    let status = 'idle';
    if (active.length) status = 'working';
    else if (unknown.length) status = 'unknown';
    else if (latestFinished && latestFinished.status !== 'completed') status = 'error';
    else if (latestFinished && taipeiDay(latestFinished.endedAt || latestFinished.startedAt, timeZone) === today) status = 'done';

    const completed = finished.filter((r) => r.status === 'completed');
    const tokenRuns = a.runs.filter((r) => Number.isFinite(r.totalTokens));
    agents.push({
      id: a.id,
      name: a.name,
      title: a.title || '',
      file: a.file,
      source: a.source,
      department: a.department,
      description: a.description,
      emoji: a.emoji,
      color: a.color,
      status,
      statusLabel: AGENT_STATUS[status].label,
      currentTasks: [...active, ...unknown].map(pickRun),
      lastRun: runsSorted[0] ? pickRun(runsSorted[0]) : null,
      stats: {
        totalRuns: a.runs.length,
        completed: completed.length,
        failed: finished.filter((r) => r.status === 'failed').length,
        interrupted: finished.filter((r) => r.status === 'interrupted').length,
        // Token 只加總有紀錄的 run；沒有紀錄的不補數字。
        totalTokens: tokenRuns.length ? tokenRuns.reduce((s, r) => s + r.totalTokens, 0) : null,
        tokenRunsCovered: tokenRuns.length,
      },
      everAssigned: a.runs.length > 0,
    });
  }

  agents.sort((x, y) => AGENT_STATUS[x.status].order - AGENT_STATUS[y.status].order || x.name.localeCompare(y.name));
  return { agents, summary: summarize(agents, runs, today, timeZone), today };
}

function pickRun(r) {
  return {
    toolUseId: r.toolUseId,
    description: r.description,
    status: r.status,
    statusLabel: RUN_STATUS_LABEL[r.status] || r.status,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    lastActivityAt: r.lastActivityAt,
    totalTokens: r.totalTokens,
    durationMs: r.durationMs,
    evidence: r.evidence,
  };
}

export function summarize(agents, runs, today, timeZone = 'Asia/Taipei') {
  const count = (s) => agents.filter((a) => a.status === s).length;
  const runsToday = runs.filter((r) => taipeiDay(r.startedAt, timeZone) === today);
  const finishedToday = runs.filter((r) => r.endedAt && taipeiDay(r.endedAt, timeZone) === today);
  const tokenToday = finishedToday.filter((r) => Number.isFinite(r.totalTokens));
  return {
    totalAgents: agents.length,
    registeredAgents: agents.filter((a) => a.source === 'registered').length,
    working: count('working'),
    idle: count('idle'),
    unknown: count('unknown'),
    error: count('error'),
    doneToday: count('done'),
    neverAssigned: agents.filter((a) => !a.everAssigned).length,
    // Phase 1 尚無資料來源的欄位，明確回傳 null，前端顯示「尚未串接」。
    offline: null,
    waitingApproval: null,
    runsStartedToday: runsToday.length,
    completedToday: finishedToday.filter((r) => r.status === 'completed').length,
    failedToday: finishedToday.filter((r) => r.status === 'failed' || r.status === 'interrupted').length,
    inProgress: runs.filter((r) => r.status === 'running').length,
    unknownRuns: runs.filter((r) => r.status === 'unknown').length,
    totalRuns: runs.length,
    tokensToday: tokenToday.length ? tokenToday.reduce((s, r) => s + r.totalTokens, 0) : null,
    costToday: null,
  };
}
