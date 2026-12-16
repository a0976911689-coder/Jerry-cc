// AI 營運秘書：老闆進公司時的接待報告，以及「問員工」的回答。
// 全部從資料庫與執行紀錄組出來，不呼叫 AI、不花錢；沒有紀錄就明講「未記錄」。
import { taipeiDay } from './status.js';
import { DELIVERED } from './tasks.js';

const TZ = 'Asia/Taipei';
export const WELCOME_LINE = '老闆，歡迎回到公司。以下是您離開期間的工作報告。';
const NOT_RECORDED = '未記錄';
// 台灣時間「12/16 13:52」，給人看的；無效時間回傳未記錄
const fmtTime = (iso) => { const d = new Date(iso); if (!iso || Number.isNaN(d.getTime())) return NOT_RECORDED; return d.toLocaleString('zh-TW', { timeZone: TZ, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }); };

const brief = (t) => ({ id: t.id, title: t.title, agentId: t.agentId, statusLabel: t.statusLabel, dueAt: t.dueAt, lastError: t.lastError });

/**
 * 接待報告。report 是 buildDailyReport 的結果，agents 是快照的員工清單，budget 是排程器的預算狀態。
 */
export function buildWelcome({ report, agents, tasks, budget, nowMs }) {
  const today = taipeiDay(new Date(nowMs), TZ);
  const working = agents.filter((a) => a.status === 'working' || a.status === 'meeting');
  const troubled = agents.filter((a) => a.status === 'error' || a.status === 'unknown');
  // 「待命」只算真的沒事的人；沒被派工不代表偷懶
  const idle = agents.filter((a) => a.status === 'idle' || a.status === 'done');
  const reviewWaiting = tasks.filter((t) => t.status === 'review');
  const approvalWaiting = tasks.filter((t) => t.status === 'pending_approval');
  const failed = tasks.filter((t) => t.status === 'failed');

  const todo = [];
  for (const t of approvalWaiting) todo.push({ kind: 'approve', taskId: t.id, text: `批准或取消任務 #${t.id}「${t.title}」（${t.agentId}）` });
  for (const t of reviewWaiting) todo.push({ kind: 'review', taskId: t.id, text: `驗收任務 #${t.id}「${t.title}」的成果（${t.agentId}）` });
  for (const t of failed) todo.push({ kind: 'failed', taskId: t.id, text: `處理失敗的任務 #${t.id}「${t.title}」：重新執行、轉派或取消` });
  for (const t of report.delayed) if (!todo.some((x) => x.taskId === t.id)) todo.push({ kind: 'delayed', taskId: t.id, text: `任務 #${t.id}「${t.title}」已超過期限，決定是否延期或調整` });

  // 最重要的三項決策：依急迫程度排序（失敗 > 延遲 > 等批准 > 等驗收），同類依優先順序與編號
  const rank = { failed: 0, delayed: 1, approve: 2, review: 3 };
  const prio = (id) => (tasks.find((t) => t.id === id) || {}).priority || 2;
  const decisions = todo.slice().sort((a, b) => rank[a.kind] - rank[b.kind] || prio(a.taskId) - prio(b.taskId) || a.taskId - b.taskId).slice(0, 3);
  const budgetWarn = budget && budget.dailyBudgetUsd > 0 && budget.remainingUsd < budget.dailyBudgetUsd * 0.2;
  if (budgetWarn && decisions.length < 3) decisions.push({ kind: 'budget', taskId: null, text: `今日預算只剩 US$${budget.remainingUsd.toFixed(2)}（上限 US$${budget.dailyBudgetUsd}），決定是否暫緩派工（要調高預算需要您親自設定）` });

  return {
    greeting: WELCOME_LINE,
    today,
    since: report.sinceIso,
    sections: {
      completedToday: report.completedToday,
      newDeliverables: report.sinceIso ? report.newDeliverables : null, // null = 第一次來，沒有比較基準
      workingAgents: working.map((a) => ({ id: a.id, statusLabel: a.statusLabel, activity: a.activity ? a.activity.label : null })),
      idleAgents: { count: idle.length, note: '沒有任務的員工標為待命，不代表表現差' },
      troubledAgents: troubled.map((a) => ({ id: a.id, statusLabel: a.statusLabel })),
      delayed: report.delayed,
      awaitingReview: reviewWaiting.map(brief),
      costToday: budget
        ? { spentUsd: Math.round(budget.spentTodayUsd * 100) / 100, reservedUsd: Math.round(budget.reservedUsd * 100) / 100, dailyBudgetUsd: budget.dailyBudgetUsd, note: '只含本系統派出的任務；在 Claude 對話中直接叫子代理的花費未記錄' }
        : NOT_RECORDED,
      bossTodo: todo,
      topDecisions: decisions,
    },
    empty: !tasks.length && !report.completedToday.length ? '公司目前沒有任何任務紀錄。' : null,
  };
}

/** 員工可以回答的問題 */
export const QUESTIONS = {
  now: '你現在在做什麼？',
  today: '你今天完成了什麼？',
  deliverables: '你的交付成果在哪裡？',
  why_not_done: '為什麼這項工作還沒完成？',
  problems: '你遇到了什麼問題？',
  needs: '你需要我做什麼？',
  next: '下一步要做什麼？',
};

/**
 * 員工依實際紀錄回答老闆。agent 是快照裡的員工，tasks 是他的任務，runs 是對話派工紀錄，deliverablesOf(taskId) 取交付物。
 */
export function answerQuestion({ question, agent, tasks, runs, deliverablesOf, nowMs }) {
  if (!QUESTIONS[question]) throw new Error(`不支援的問題：${question}`);
  const today = taipeiDay(new Date(nowMs), TZ);
  const dayOf = (iso) => (iso ? taipeiDay(iso, TZ) : null);
  const label = (t) => `#${t.id}「${t.title}」`;
  const running = tasks.filter((t) => t.status === 'running');
  const runningRuns = runs.filter((r) => r.status === 'running');
  const open = tasks.filter((t) => ['running', 'queued', 'blocked', 'pending_approval', 'paused', 'failed'].includes(t.status));
  const lines = [];
  const evidence = [];

  switch (question) {
    case 'now':
      if (!running.length && !runningRuns.length) {
        lines.push(open.length ? `我現在沒有在執行，手上的任務狀態是：${open.map((t) => `${label(t)}${t.statusLabel}`).join('；')}。` : '我現在沒有任務，在座位待命。');
      }
      for (const t of running) {
        lines.push(`正在執行 ${label(t)}，第 ${t.attempts} 次，從 ${fmtTime(t.startedAt)} 開始。`);
        evidence.push({ taskId: t.id });
      }
      for (const r of runningRuns) lines.push(`在對話派工中執行「${r.description || '（無說明）'}」${r.currentTool ? `，最近使用的工具是 ${r.currentTool}` : ''}。`);
      if (agent.activity) lines.push(`系統偵測到的動作：${agent.activity.label}${agent.activity.tool ? `（工具 ${agent.activity.tool}）` : ''}。`);
      break;
    case 'today': {
      const doneT = tasks.filter((t) => DELIVERED.includes(t.status) && dayOf(t.finishedAt) === today);
      const doneR = runs.filter((r) => r.status === 'completed' && dayOf(r.endedAt) === today);
      if (!doneT.length && !doneR.length) lines.push('今天還沒有交付紀錄。');
      for (const t of doneT) { lines.push(`交付了 ${label(t)}（${t.status === 'accepted' ? '老闆已驗收' : '等老闆驗收'}）。`); evidence.push({ taskId: t.id }); }
      for (const r of doneR) lines.push(`對話派工「${r.description || '（無說明）'}」已結束（這是執行結束，不等於驗收通過）。`);
      break;
    }
    case 'deliverables': {
      const withFiles = tasks.filter((t) => DELIVERED.includes(t.status)).slice(0, 10);
      for (const t of withFiles) {
        const files = deliverablesOf(t.id);
        if (!files.length) continue;
        lines.push(`${label(t)}：${files.map((f) => f.path).join('、')}`);
        evidence.push({ taskId: t.id, files: files.map((f) => ({ id: f.id, path: f.path, sha256: f.sha256 })) });
      }
      if (!lines.length) lines.push('我目前沒有登記的交付檔案。');
      break;
    }
    case 'why_not_done':
      if (!open.length) lines.push('我目前沒有未完成的任務。');
      for (const t of open) {
        const reason = {
          running: '正在執行中',
          queued: t.notBefore && Date.parse(t.notBefore) > nowMs ? `上次失敗，等待 ${t.notBefore} 後重試` : '排隊等待派工（可能是同時執行上限、預算或我手上有別的工作）',
          blocked: '在等前置任務完成',
          pending_approval: '在等老闆批准',
          paused: '老闆暫停了',
          failed: `執行失敗：${t.lastError || NOT_RECORDED}`,
        }[t.status];
        lines.push(`${label(t)}：${reason}${t.dueAt ? `；截止 ${fmtTime(t.dueAt)}${Date.parse(t.dueAt) < nowMs ? '（已逾期）' : ''}` : ''}。`);
        evidence.push({ taskId: t.id });
      }
      break;
    case 'problems': {
      const bad = tasks.filter((t) => t.status === 'failed' || (t.lastError && ['queued', 'paused'].includes(t.status)));
      if (!bad.length && agent.status !== 'error' && agent.status !== 'unknown') lines.push('紀錄裡沒有我遇到的問題。');
      for (const t of bad) { lines.push(`${label(t)}：${t.lastError || NOT_RECORDED}`); evidence.push({ taskId: t.id }); }
      if (agent.status === 'unknown') lines.push('系統目前無法確認我的狀態（紀錄中斷），請查看執行紀錄。');
      break;
    }
    case 'needs': {
      const need = tasks.filter((t) => ['pending_approval', 'review', 'failed', 'paused'].includes(t.status));
      if (!need.length) lines.push('目前沒有需要老闆處理的事。');
      for (const t of need) {
        lines.push(`${label(t)}：${{ pending_approval: '請批准或取消', review: '請驗收成果', failed: '請決定重新執行、轉派或取消', paused: '請決定繼續或取消' }[t.status]}。`);
        evidence.push({ taskId: t.id });
      }
      break;
    }
    case 'next': {
      const queue = tasks.filter((t) => ['queued', 'blocked', 'pending_approval'].includes(t.status))
        .sort((a, b) => a.priority - b.priority || a.id - b.id);
      if (!queue.length) lines.push('排程裡沒有下一件工作，有新任務時才會開始。');
      for (const t of queue.slice(0, 5)) { lines.push(`${label(t)}（${t.statusLabel}）`); evidence.push({ taskId: t.id }); }
      break;
    }
    default:
  }
  return { agentId: agent.id, question, questionText: QUESTIONS[question], answer: lines, evidence, basedOn: '任務、交付物與執行紀錄（不是 AI 生成的回答）' };
}
