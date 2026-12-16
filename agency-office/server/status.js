// 依真實執行紀錄計算每位員工狀態與公司總覽。
// 沒有紀錄就是「待命」，紀錄斷掉就是「狀態未知」，絕不虛構「工作中」。
import { builtInAgent } from './registry.js';

export const AGENT_STATUS = {
  working: { label: '執行中', order: 0 },
  meeting: { label: '開會中', order: 1 },
  waiting_approval: { label: '等待批准', order: 2 },
  waiting: { label: '等待其他代理', order: 3 },
  retrying: { label: '等待重試', order: 4 },
  budget: { label: '預算用完暫停', order: 5 },
  queued: { label: '排隊中', order: 6 },
  paused: { label: '任務已暫停', order: 7 },
  offline: { label: '未啟動', order: 7 },
  unknown: { label: '狀態未知', order: 8 },
  error: { label: '異常', order: 9 },
  done: { label: '今日已交付', order: 10 },
  idle: { label: '待命', order: 11 },
};

// 由真實的工具呼叫判斷細分活動
export function activityOf(tool) {
  if (!tool) return { id: 'thinking', label: '執行中（尚無工具紀錄）' };
  if (['WebSearch', 'WebFetch', 'Read', 'Glob', 'Grep', 'LS'].includes(tool)) return { id: 'searching', label: '搜尋資料中' };
  if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(tool)) return { id: 'coding', label: '撰寫中' };
  if (tool === 'Bash') return { id: 'coding', label: '執行指令中' };
  if (tool === 'Agent' || tool === 'Task') return { id: 'delegating', label: '交辦其他代理中' };
  return { id: 'thinking', label: `使用 ${tool} 中` };
}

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

/**
 * @param {object[]} registryAgents
 * @param {object[]} runs  對話紀錄中的派工
 * @param {{tasks?: object[], dispatchable?: boolean, budgetBlocked?: boolean}} opts  tasks：任務系統的任務；dispatchable：執行器能否派工；budgetBlocked：今日預算已不夠派新任務
 */
export function buildOffice(registryAgents, runs, { now = Date.now(), timeZone = 'Asia/Taipei', tasks = [], dispatchable = true, budgetBlocked = false } = {}) {
  const today = taipeiDay(new Date(now), timeZone);
  const byId = new Map(registryAgents.map((a) => [a.id, { ...a, runs: [] }]));

  for (const r of runs) {
    if (!byId.has(r.agentType)) byId.set(r.agentType, { ...builtInAgent(r.agentType), runs: [] });
    byId.get(r.agentType).runs.push(r);
  }
  const tasksBy = new Map();
  for (const t of tasks) {
    if (!byId.has(t.agentId)) byId.set(t.agentId, { ...builtInAgent(t.agentId), runs: [] });
    if (!tasksBy.has(t.agentId)) tasksBy.set(t.agentId, []);
    tasksBy.get(t.agentId).push(t);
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

    const myTasks = tasksBy.get(a.id) || [];
    const tRunning = myTasks.filter((t) => t.status === 'running');
    const tFinished = myTasks.filter((t) => ['review', 'accepted', 'failed'].includes(t.status) && t.finishedAt)
      .sort((x, y) => String(y.finishedAt).localeCompare(String(x.finishedAt)));
    // 最近一次結案：對話派工與任務系統取比較新的那一筆
    const lastRunEnd = latestFinished ? (latestFinished.endedAt || latestFinished.startedAt) : null;
    const lastTask = tFinished[0] || null;
    const useTask = lastTask && (!lastRunEnd || String(lastTask.finishedAt) > String(lastRunEnd));
    const lastOk = useTask ? lastTask.status !== 'failed' : latestFinished ? latestFinished.status === 'completed' : null;
    const lastEnd = useTask ? lastTask.finishedAt : lastRunEnd;

    let status = 'idle';
    // 會議進行中（自己還有尚未完成的會議任務）就待在會議室，避免階段之間來回走動
    const meetingOpen = myTasks.some((t) => t.meetingId && ['queued', 'blocked', 'running'].includes(t.status));
    if (tRunning.some((t) => t.meetingId)) status = 'meeting';
    else if (active.length || tRunning.length) status = 'working';
    else if (meetingOpen) status = 'meeting';
    else if (myTasks.some((t) => t.status === 'pending_approval')) status = 'waiting_approval';
    else if (myTasks.some((t) => t.status === 'blocked')) status = 'waiting';
    else if (!dispatchable && myTasks.some((t) => t.status === 'queued')) status = 'offline';
    else if (myTasks.some((t) => t.status === 'queued')) {
      // 有排隊中的任務就不是「待命」：分清楚是等重試、被預算卡住，還是單純排隊
      const queuedT = myTasks.filter((t) => t.status === 'queued');
      const ready = queuedT.filter((t) => !t.notBefore || Date.parse(t.notBefore) <= now);
      if (!ready.length) status = 'retrying';
      else if (budgetBlocked) status = 'budget';
      else status = 'queued';
    }
    else if (myTasks.some((t) => t.status === 'paused')) status = 'paused';
    else if (unknown.length) status = 'unknown';
    else if (lastOk === false) status = 'error';
    else if (lastOk === true && taipeiDay(lastEnd, timeZone) === today) status = 'done';

    // 細分活動：取最近有工具紀錄的執行中工作
    let activity = null;
    if (status === 'working' || status === 'meeting') {
      const cands = [...tRunning.map((t) => ({ tool: t.currentTool, at: t.currentToolAt || t.startedAt })), ...active.map((r) => ({ tool: r.currentTool, at: r.currentToolAt || r.startedAt }))];
      cands.sort((x, y) => String(y.at || '').localeCompare(String(x.at || '')));
      const best = cands.find((c) => c.tool) || cands[0];
      if (best) activity = { ...activityOf(best.tool), tool: best.tool || null, at: best.at || null };
    }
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
      activity,
      currentTasks: [...active, ...unknown].map(pickRun),
      openTasks: myTasks.filter((t) => ['running', 'queued', 'blocked', 'pending_approval', 'paused'].includes(t.status))
        .map((t) => ({ id: t.id, title: t.title, status: t.status, statusLabel: t.statusLabel, meetingId: t.meetingId, startedAt: t.startedAt })),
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
      taskStats: {
        total: myTasks.length,
        delivered: myTasks.filter((t) => t.status === 'review' || t.status === 'accepted').length,
        failed: myTasks.filter((t) => t.status === 'failed').length,
        costUsd: myTasks.some((t) => Number.isFinite(t.costUsd)) ? myTasks.reduce((s2, t) => s2 + (t.costUsd || 0), 0) : null,
      },
      everAssigned: a.runs.length > 0 || myTasks.length > 0,
    });
  }

  agents.sort((x, y) => AGENT_STATUS[x.status].order - AGENT_STATUS[y.status].order || x.name.localeCompare(y.name));
  return { agents, summary: summarize(agents, runs, today, timeZone, tasks, now), today };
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
    currentTool: r.currentTool || null,
    totalTokens: r.totalTokens,
    durationMs: r.durationMs,
    evidence: r.evidence,
  };
}

export function summarize(agents, runs, today, timeZone = 'Asia/Taipei', tasks = [], now = Date.now()) {
  const count = (s) => agents.filter((a) => a.status === s).length;
  const runsToday = runs.filter((r) => taipeiDay(r.startedAt, timeZone) === today);
  const finishedToday = runs.filter((r) => r.endedAt && taipeiDay(r.endedAt, timeZone) === today);
  const tokenToday = finishedToday.filter((r) => Number.isFinite(r.totalTokens));
  const dayOf = (iso) => (iso ? taipeiDay(iso, timeZone) : null);
  const tasksDoneToday = tasks.filter((t) => (t.status === 'review' || t.status === 'accepted') && dayOf(t.finishedAt) === today);
  const tasksCostToday = tasks.filter((t) => Number.isFinite(t.costUsd) && dayOf(t.finishedAt || t.updatedAt) === today);
  const activeTasks = tasks.filter((t) => t.status !== 'cancelled');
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
    offline: count('offline'),
    meeting: count('meeting'),
    waiting: count('waiting'),
    retrying: count('retrying'),
    budgetBlocked: count('budget'),
    queued: count('queued'),
    paused: count('paused'),
    waitingApproval: count('waiting_approval'),
    runsStartedToday: runsToday.length,
    completedToday: finishedToday.filter((r) => r.status === 'completed').length + tasksDoneToday.length,
    failedToday: finishedToday.filter((r) => r.status === 'failed' || r.status === 'interrupted').length + tasks.filter((t) => t.status === 'failed' && dayOf(t.finishedAt) === today).length,
    inProgress: runs.filter((r) => r.status === 'running').length + tasks.filter((t) => t.status === 'running').length,
    queuedTasks: tasks.filter((t) => ['queued', 'blocked'].includes(t.status)).length,
    delayedTasks: tasks.filter((t) => t.dueAt && ['pending_approval', 'blocked', 'queued', 'running', 'paused'].includes(t.status) && Date.parse(t.dueAt) < now).length,
    deliveredToday: tasksDoneToday.length,
    bossDecisions: tasks.filter((t) => t.status === 'pending_approval' || t.status === 'review').length,
    projectCompletion: activeTasks.length ? Math.round((activeTasks.filter((t) => t.status === 'review' || t.status === 'accepted').length / activeTasks.length) * 1000) / 10 : null,
    unknownRuns: runs.filter((r) => r.status === 'unknown').length,
    totalRuns: runs.length,
    tokensToday: tokenToday.length || tasksCostToday.length ? tokenToday.reduce((s, r) => s + r.totalTokens, 0) + tasksCostToday.reduce((s, t) => s + (t.tokens || 0), 0) : null,
    // 成本只有任務系統的執行器有真實金額；對話派工沒有金額紀錄，不估算。
    costToday: tasksCostToday.length ? Math.round(tasksCostToday.reduce((s, t) => s + t.costUsd, 0) * 100) / 100 : null,
  };
}
