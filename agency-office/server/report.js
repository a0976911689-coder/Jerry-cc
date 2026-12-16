// 每日開工報告與績效。所有數字直接從任務、交付物與執行紀錄計算。
import { taipeiDay } from './status.js';
import { DELIVERED, OPEN_STATUSES } from './tasks.js';

const TZ = 'Asia/Taipei';
const DAY = 24 * 3600e3;

function brief(t) {
  return { id: t.id, title: t.title, agentId: t.agentId, status: t.status, statusLabel: t.statusLabel, dueAt: t.dueAt, finishedAt: t.finishedAt, startedAt: t.startedAt, lastError: t.lastError, costUsd: t.costUsd };
}

export function isDelayed(t, nowMs) {
  return Boolean(t.dueAt) && OPEN_STATUSES.includes(t.status) && Date.parse(t.dueAt) < nowMs;
}

/**
 * @param {{tasks: object[], deliverables: object[], runs: object[], agents: object[], meetings: object[], sinceIso: string|null, nowMs: number}} d
 */
export function buildDailyReport({ tasks, deliverables, runs, agents, meetings, sinceIso, nowMs }) {
  const today = taipeiDay(new Date(nowMs), TZ);
  const yesterday = taipeiDay(new Date(nowMs - DAY), TZ);
  const dayOf = (iso) => (iso ? taipeiDay(iso, TZ) : null);
  const delivered = (t) => DELIVERED.includes(t.status);

  const runDone = (day) => runs.filter((r) => r.status === 'completed' && dayOf(r.endedAt) === day)
    .map((r) => ({ id: r.toolUseId, title: r.description || '（無說明）', agentId: r.agentType, source: '對話派工', finishedAt: r.endedAt, evidence: r.evidence }));

  const completedYesterday = tasks.filter((t) => delivered(t) && dayOf(t.finishedAt) === yesterday).map(brief);
  const completedToday = tasks.filter((t) => delivered(t) && dayOf(t.finishedAt) === today).map(brief);
  const running = tasks.filter((t) => t.status === 'running').map(brief);
  const delayed = tasks.filter((t) => isDelayed(t, nowMs)).map(brief);
  const problems = tasks.filter((t) => t.status === 'failed' || (t.status === 'queued' && t.lastError)).map(brief);
  const needReview = tasks.filter((t) => t.status === 'review').map(brief);
  const needApproval = tasks.filter((t) => t.status === 'pending_approval').map(brief);
  const upcoming = tasks.filter((t) => ['running', 'queued', 'blocked'].includes(t.status))
    .sort((a, b) => String(a.dueAt || '9999').localeCompare(String(b.dueAt || '9999')) || a.priority - b.priority || a.id - b.id)
    .slice(0, 10).map(brief);

  const byAgent = new Map();
  for (const t of tasks.filter((x) => ['running', 'queued', 'blocked', 'pending_approval', 'paused'].includes(x.status))) {
    if (!byAgent.has(t.agentId)) byAgent.set(t.agentId, []);
    byAgent.get(t.agentId).push({ id: t.id, title: t.title, statusLabel: t.statusLabel });
  }
  const workingAgents = agents.filter((a) => a.status === 'working' || a.status === 'meeting');
  const unassigned = agents.filter((a) => !byAgent.has(a.id) && a.status !== 'working' && a.status !== 'meeting');

  const newDeliverables = sinceIso ? deliverables.filter((d) => d.createdAt > sinceIso) : [];
  const runningMeetings = meetings.filter((m) => m.status === 'running');

  const lines = [];
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', hourCycle: 'h23' }).format(new Date(nowMs)));
  const greet = hour >= 5 && hour < 11 ? '早安' : hour >= 11 && hour < 18 ? '午安' : '晚安';
  lines.push(`老闆${greet}，今天是 ${today}。`);
  // 「完成」分清楚：已交付但還沒驗收的，不算已驗收
  const split = (list) => { const acc = list.filter((t) => t.status === 'accepted').length; return `（${acc} 項已驗收、${list.length - acc} 項待驗收）`; };
  const yN = completedYesterday.length + runDone(yesterday).length;
  const tN = completedToday.length + runDone(today).length;
  lines.push(`昨天交付 ${yN} 項${completedYesterday.length ? split(completedYesterday) : ''}，今天到目前交付 ${tN} 項${completedToday.length ? split(completedToday) : ''}，正在執行 ${running.length} 項。`);
  if (needApproval.length) lines.push(`有 ${needApproval.length} 項任務等你批准才能開始。`);
  if (needReview.length) lines.push(`有 ${needReview.length} 項成果等你驗收。`);
  if (delayed.length) lines.push(`有 ${delayed.length} 項任務已經超過期限。`);
  if (problems.length) lines.push(`有 ${problems.length} 項任務遇到問題。`);
  if (runningMeetings.length) lines.push(`有 ${runningMeetings.length} 場會議進行中。`);
  if (sinceIso) lines.push(`你上次來之後，新增 ${newDeliverables.length} 個交付檔案。`);
  if (!tasks.length) lines.push('公司目前還沒有任何任務，可以從員工面板或任務中心派工。');

  return {
    generatedAt: new Date(nowMs).toISOString(), today, yesterday, sinceIso,
    briefing: lines,
    completedYesterday: [...completedYesterday, ...runDone(yesterday)],
    completedToday: [...completedToday, ...runDone(today)],
    running,
    agentAssignments: [...byAgent.entries()].map(([agentId, list]) => ({ agentId, tasks: list })),
    workingAgents: workingAgents.map((a) => ({ id: a.id, statusLabel: a.statusLabel })),
    unassignedCount: unassigned.length,
    delayed, problems,
    bossTodo: needReview,
    needApproval,
    upcoming,
    newDeliverables,
    meetings: runningMeetings.map((m) => ({ id: m.id, title: m.title, phaseLabel: m.phaseLabel })),
  };
}

/** 績效：只用實際任務成果；資料不足標「尚未評估」。 */
export function buildPerformance({ tasks, runs, agents, period = 'week', nowMs }) {
  const span = { day: DAY, week: 7 * DAY, month: 30 * DAY }[period];
  if (!span) throw new Error('period 只能是 day、week、month');
  const from = nowMs - span;
  const inRange = (iso) => iso && Date.parse(iso) >= from && Date.parse(iso) <= nowMs;
  const rows = [];
  for (const a of agents) {
    const mine = tasks.filter((t) => t.agentId === a.id && (inRange(t.createdAt) || inRange(t.finishedAt)));
    const myRuns = runs.filter((r) => r.agentType === a.id && inRange(r.startedAt));
    if (!mine.length && !myRuns.length) continue;
    const closed = mine.filter((t) => ['review', 'accepted', 'failed', 'cancelled'].includes(t.status));
    const done = mine.filter((t) => DELIVERED.includes(t.status));
    const withDue = done.filter((t) => t.dueAt);
    const onTime = withDue.filter((t) => Date.parse(t.finishedAt) <= Date.parse(t.dueAt));
    const reviewed = mine.filter((t) => t.reviewStatus === 'accepted' || t.reviewStatus === 'rejected' || t.reworkCount > 0);
    const accepted = mine.filter((t) => t.status === 'accepted');
    const failures = mine.filter((t) => t.status === 'failed').length + myRuns.filter((r) => r.status === 'failed' || r.status === 'interrupted').length;
    const rework = mine.reduce((s, t) => s + t.reworkCount + Math.max(0, t.attempts - 1), 0);
    const costed = done.filter((t) => Number.isFinite(t.costUsd));
    const meetingTasks = mine.filter((t) => t.meetingId);
    const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);
    rows.push({
      agentId: a.id,
      department: a.department && a.department.name,
      tasks: mine.length,
      conversationRuns: myRuns.length,
      completionRate: pct(done.length, closed.length),
      onTimeRate: pct(onTime.length, withDue.length),
      acceptanceRate: pct(accepted.length, reviewed.length || 0),
      failures,
      rework,
      costPerDeliveryUsd: costed.length ? Math.round((costed.reduce((s, t) => s + t.costUsd, 0) / costed.length) * 100) / 100 : null,
      meetingTasks: meetingTasks.length,
      meetingDelivered: meetingTasks.filter((t) => DELIVERED.includes(t.status)).length,
      runCompletionRate: pct(myRuns.filter((r) => r.status === 'completed').length, myRuns.filter((r) => r.status !== 'running').length),
    });
  }
  rows.sort((x, y) => (y.tasks + y.conversationRuns) - (x.tasks + x.conversationRuns));
  return { period, from: new Date(from).toISOString(), to: new Date(nowMs).toISOString(), rows, notEvaluated: agents.length - rows.length };
}
