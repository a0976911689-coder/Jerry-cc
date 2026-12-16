// 前端主程式：接收即時快照，更新 3D 辦公室與管理面板，處理老闆的所有操作。
import { api, connectStream } from './api.js';
import {
  esc, fmtNum, fmtUsd, fmtPct, fmtTime, fmtDur, fmtSize, badge, AGENT_STATUS_CLASS, TASK_STATUS_CLASS, RUN_STATUS_CLASS, PRIORITY_LABEL,
} from './format.js';

const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const state = { snap: null, tab: 'overview', drawerId: null, office: null, perfPeriod: 'week', settingsLoaded: false };

const RUN_LABEL = { running: '執行中', completed: '已完成', failed: '失敗', interrupted: '已中斷', unknown: '狀態未知' };
const AGENT_STATUS_LABEL = {
  working: '執行中', meeting: '開會中', waiting_approval: '等待批准', waiting: '等待其他代理', retrying: '等待重試', budget: '預算用完暫停', queued: '排隊中', paused: '任務已暫停', offline: '未啟動',
  unknown: '狀態未知', error: '異常', done: '今日已交付', idle: '待命',
};

// ---------------- 小工具 ----------------
function toast(msg, kind = 'info') {
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.textContent = msg;
  $('#toasts').appendChild(el);
  setTimeout(() => el.remove(), 4500);
}

async function act(fn, okMsg) {
  try {
    const r = await fn();
    if (okMsg) toast(okMsg, 'ok');
    return r;
  } catch (err) {
    toast(err.message || String(err), 'error');
    return null;
  }
}

function openModal(title, html) {
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = html;
  const d = $('#modal');
  if (!d.open) d.showModal();
  return $('#modalBody');
}
$('#modalClose').addEventListener('click', () => $('#modal').close());

function formData(form) {
  const o = {};
  for (const [k, v] of new FormData(form).entries()) o[k] = typeof v === 'string' ? v.trim() : v;
  return o;
}

const agentName = (id) => {
  const a = state.snap && state.snap.agents.find((x) => x.id === id);
  return a ? a.name : id;
};

// ---------------- 頂部指標 ----------------
function renderKpis() {
  const s = state.snap.summary;
  const sys = state.snap.system;
  const b = sys.budget;
  const items = [
    ['執行中', s.working, 's-working'],
    ['開會中', s.meeting, 's-meeting'],
    ['等你決定', s.bossDecisions, 's-approval'],
    ['今日交付', s.deliveredToday, 's-done'],
    ['延遲', s.delayedTasks, s.delayedTasks ? 's-error' : ''],
    ['異常', s.error, s.error ? 's-error' : ''],
    ['今日花費', `${fmtUsd(b.spentTodayUsd)} / ${fmtUsd(b.dailyBudgetUsd)}`, ''],
  ];
  $('#kpis').innerHTML = items.map(([k, v, c]) => `<div class="kpi ${c}"><span>${esc(k)}</span><b>${esc(typeof v === 'number' ? fmtNum(v) : v)}</b></div>`).join('');
  const stop = $('#btnStop');
  stop.textContent = sys.emergencyStop ? '解除緊急停止' : '緊急停止';
  stop.setAttribute('aria-pressed', String(sys.emergencyStop));
  stop.classList.toggle('active', sys.emergencyStop);
  const n = s.unreadNotifications || 0;
  $('#notifCount').hidden = !n;
  $('#notifCount').textContent = n > 99 ? '99+' : String(n);
  $('#sub').textContent = `${s.totalAgents} 位員工｜${sys.executor ? (sys.dispatchable ? '可派工' : sys.emergencyStop ? '緊急停止中' : !sys.executorAvailable ? '執行器無法使用' : '執行器已關閉') : '未設定執行器'}｜${fmtTime(state.snap.generatedAt)} 更新`;
}

function renderLegend() {
  const s = state.snap.summary;
  const counts = { working: s.working, meeting: s.meeting, waiting_approval: s.waitingApproval, waiting: s.waiting, retrying: s.retrying, budget: s.budgetBlocked, queued: s.queued, paused: s.paused, offline: s.offline, unknown: s.unknown, error: s.error, done: s.doneToday, idle: s.idle };
  $('#legend').innerHTML = Object.entries(AGENT_STATUS_LABEL).map(([k, label]) => `<span class="lg"><i class="${AGENT_STATUS_CLASS[k]}"></i>${esc(label)} ${fmtNum(counts[k])}</span>`).join('');
}

// ---------------- 總覽 ----------------
function renderOverview() {
  const { summary: s, system: sys, problems, events } = state.snap;
  const b = sys.budget;
  const tiles = [
    ['員工總數', s.totalAgents, `已註冊 ${s.registeredAgents}`],
    ['執行中任務', s.inProgress, '任務系統＋對話派工'],
    ['排隊中', s.queuedTasks, '含等待其他任務'],
    ['延遲任務', s.delayedTasks, '超過截止時間未完成'],
    ['今日完成', s.completedToday, '有真實紀錄'],
    ['今日失敗', s.failedToday, ''],
    ['等你批准／驗收', s.bossDecisions, ''],
    ['專案完成率', s.projectCompletion === null ? '尚無任務' : `${s.projectCompletion}%`, '已交付 ÷ 未取消任務'],
    ['今日 Token', s.tokensToday, '只計有紀錄者'],
    ['今日花費', s.costToday === null ? '尚無花費紀錄' : fmtUsd(s.costToday), '只計執行器回傳的實際金額'],
    ['從未派工', s.neverAssigned, '沒有任務不代表表現差'],
    ['狀態未知的紀錄', s.unknownRuns, '紀錄中斷，不假裝在工作'],
  ];
  const pct = b.dailyBudgetUsd ? Math.min(100, Math.round(((b.spentTodayUsd + b.reservedUsd) / b.dailyBudgetUsd) * 100)) : 0;
  $('#p-overview').innerHTML = `
    <div class="tiles">${tiles.map(([k, v, n]) => `<div class="tile"><span>${esc(k)}</span><b>${esc(typeof v === 'number' ? fmtNum(v) : v ?? '—')}</b>${n ? `<small>${esc(n)}</small>` : ''}</div>`).join('')}</div>
    <h3>系統狀態</h3>
    <div class="sysbox">
      <div>執行器：<b>${esc(sys.executor || '未設定')}</b> ${sys.executor ? (sys.executorAvailable ? badge('s-done', '可用') : badge('s-error', '找不到 claude 命令')) : ''}
        ${sys.executorEnabled ? '' : badge('s-offline', '已在設定中關閉')} ${sys.emergencyStop ? badge('s-error', '緊急停止中') : ''}</div>
      <div>同時執行上限 ${fmtNum(sys.concurrency)}，目前執行 ${fmtNum(sys.runningNow)}</div>
      <div class="budget"><div class="bar"><i style="width:${pct}%"></i></div>
        今日已花 ${fmtUsd(b.spentTodayUsd)}＋執行中預留 ${fmtUsd(b.reservedUsd)}／上限 ${fmtUsd(b.dailyBudgetUsd)}（單一任務上限 ${fmtUsd(b.taskBudgetUsd)}）</div>
    </div>
    ${problems.length ? `<h3>資料問題（${problems.length}）</h3><ul class="plain">${problems.slice(0, 10).map((p) => `<li>${esc(p.file)}：${esc(p.reason)}</li>`).join('')}</ul>` : ''}
    <h3>最近狀態變化（系統偵測時間）</h3>
    ${events.length ? `<ul class="plain events">${events.slice(0, 15).map((e) => {
    const run = state.snap.runs.find((r) => r.toolUseId === e.toolUseId);
    return `<li><time>${esc(fmtTime(e.at))}</time> ${esc(agentName(e.agentType))}${run ? `：${esc(run.description)}` : ''} ${badge(RUN_STATUS_CLASS[e.to] || '', RUN_LABEL[e.to] || e.to)}</li>`;
  }).join('')}</ul>` : '<p class="empty">尚無紀錄</p>'}
  `;
}

// ---------------- 員工清單（也是沒有 WebGL 時的替代介面） ----------------
function fillFilters() {
  const fs = $('#fStatus');
  if (fs.options.length <= 1) for (const [k, v] of Object.entries(AGENT_STATUS_LABEL)) fs.add(new Option(v, k));
  const fd = $('#fDept');
  if (fd.options.length <= 1) for (const d of state.snap.departments) fd.add(new Option(d.name, d.id));
  const dl = $('#agentOptions');
  if (dl.options.length !== state.snap.agents.length) dl.innerHTML = state.snap.agents.map((a) => `<option value="${esc(a.id)}">${esc(a.title || a.description || '')}</option>`).join('');
}

function renderAgents() {
  const q = $('#q').value.trim().toLowerCase();
  const st = $('#fStatus').value;
  const dp = $('#fDept').value;
  const list = state.snap.agents.filter((a) => (!st || a.status === st) && (!dp || (a.department && a.department.id === dp))
    && (!q || `${a.name} ${a.title} ${a.description}`.toLowerCase().includes(q)));
  $('#agentList').innerHTML = `<p class="count">${list.length} 位</p>` + list.slice(0, 300).map((a) => `
    <button class="row-item agent" type="button" data-agent="${esc(a.id)}">
      <span class="avatar ${AGENT_STATUS_CLASS[a.status]}">${esc(a.emoji || a.name.slice(0, 1))}</span>
      <span class="grow"><b>${esc(a.name)}</b><small>${esc(a.department ? a.department.name : '')}${a.openTasks.length ? `・${a.openTasks.length} 項任務` : ''}</small></span>
      ${badge(AGENT_STATUS_CLASS[a.status], a.activity && a.status === 'working' ? `${a.statusLabel}・${a.activity.label}` : a.statusLabel)}
    </button>`).join('');
}
$('#agentList').addEventListener('click', (e) => {
  const b = e.target.closest('[data-agent]');
  if (b) openAgent(b.dataset.agent, { focus: true });
});
for (const id of ['#q', '#fStatus', '#fDept']) $(id).addEventListener('input', renderAgents);

// ---------------- 任務 ----------------
function taskActions(t) {
  const a = [];
  const btn = (act2, label, cls = '') => `<button class="btn sm ${cls}" type="button" data-task-act="${act2}" data-id="${t.id}">${label}</button>`;
  if (t.status === 'pending_approval') a.push(btn('approve', '批准', 'primary'));
  if (t.status === 'review') a.push(btn('accept', '驗收通過', 'primary'), btn('reject', '退回修改'));
  if (['queued', 'blocked', 'pending_approval', 'running'].includes(t.status)) a.push(btn('pause', '暫停'));
  if (t.status === 'paused') a.push(btn('resume', '繼續', 'primary'));
  if (['failed', 'review', 'accepted', 'cancelled'].includes(t.status)) a.push(btn('retry', '重新執行'));
  if (['queued', 'blocked', 'pending_approval', 'paused', 'failed'].includes(t.status)) a.push(btn('edit', '修改'), btn('reassign', '重新分配'));
  if (!['accepted', 'cancelled', 'running'].includes(t.status)) a.push(btn('priority', '優先順序'));
  if (!['accepted', 'cancelled'].includes(t.status)) a.push(btn('cancel', '取消', 'danger-text'));
  a.push(btn('detail', '詳情'));
  return a.join('');
}

function taskRow(t) {
  const overdue = t.dueAt && ['pending_approval', 'blocked', 'queued', 'running', 'paused'].includes(t.status) && Date.parse(t.dueAt) < Date.now();
  return `<div class="row-item task" data-task="${t.id}">
    <div class="task-head"><b>#${t.id} ${esc(t.title)}</b>${badge(TASK_STATUS_CLASS[t.status], t.statusLabel)}${overdue ? badge('s-error', '已延遲') : ''}</div>
    <small>${esc(agentName(t.agentId))}・優先 ${PRIORITY_LABEL[t.priority] || t.priority}・${esc({ boss: '老闆', meeting: '會議', schedule: '排程', system: '系統' }[t.source] || t.source)}
      ${t.dueAt ? `・截止 ${esc(fmtTime(t.dueAt))}` : ''}${t.attempts ? `・第 ${t.attempts} 次` : ''}${Number.isFinite(t.costUsd) ? `・${fmtUsd(t.costUsd)}` : ''}</small>
    ${t.lastError ? `<p class="err">${esc(t.lastError)}</p>` : ''}
    <div class="actions">${taskActions(t)}</div>
  </div>`;
}

function renderTasks() {
  const f = $('#fTask').value;
  const who = $('#fTaskAgent').value.trim().toLowerCase();
  let list = state.snap.tasks;
  if (f === 'open') list = list.filter((t) => ['pending_approval', 'blocked', 'queued', 'running', 'paused', 'review'].includes(t.status));
  else if (f) list = list.filter((t) => t.status === f);
  if (who) list = list.filter((t) => t.agentId.toLowerCase().includes(who) || agentName(t.agentId).toLowerCase().includes(who));
  $('#taskList').innerHTML = list.length ? list.map(taskRow).join('') : '<p class="empty">目前沒有符合的任務。從上方「派發新任務」或員工面板派工。</p>';
}
$('#fTask').addEventListener('input', renderTasks);
$('#fTaskAgent').addEventListener('input', renderTasks);

async function taskAct(action, id) {
  const t = state.snap.tasks.find((x) => x.id === id) || await api.get(`/api/tasks/${id}`);
  switch (action) {
    case 'approve': {
      // 批准前把完整內容攤開：誰做、做什麼、可用工具、最多花多少。AI 產生的任務特別標示。
      const full = await api.get(`/api/tasks/${id}`);
      const ag = state.snap.agents.find((a) => a.id === full.agentId);
      const fromAi = full.source !== 'boss';
      const cap = state.snap.system.budget.taskBudgetUsd;
      const body = openModal(`批准任務 #${id}？`, `
        ${fromAi ? `<p class="err">這項任務由${esc({ meeting: '會議', schedule: '排程', system: '系統（會議決議）' }[full.source] || full.source)}自動產生，不是你親自派的。請看完內容再批准。</p>` : ''}
        <p><b>${esc(full.title)}</b></p>
        <p>負責：${esc(agentName(full.agentId))}${ag && ag.tools ? `（員工設定的工具：${esc(ag.tools)}；實際執行時只能讀寫自己的工作資料夾）` : ''}</p>
        <p>最多花費：${fmtUsd(cap)}（單一任務上限，可能重試 ${full.maxAttempts} 次）</p>
        <h3>任務內容</h3><pre class="pre">${esc(full.instructions || '（無）')}</pre>
        ${full.acceptance ? `<h3>驗收標準</h3><pre class="pre">${esc(full.acceptance)}</pre>` : ''}
        <div class="actions"><button class="btn primary" type="button" id="confirmApprove">確認批准</button></div>`);
      $('#confirmApprove', body).addEventListener('click', async () => {
        if (await act(() => api.post(`/api/tasks/${id}/approve`), `已批准任務 #${id}`)) $('#modal').close();
      });
      return null;
    }
    case 'accept': return act(() => api.post(`/api/tasks/${id}/review`, { verdict: 'accept' }), `任務 #${id} 驗收通過`);
    case 'reject': {
      const body = openModal(`退回任務 #${id}`, `<form class="form" id="rejectForm"><label>要修改的地方（員工會看到）<textarea name="note" rows="4" required></textarea></label><button class="btn primary">退回並重新執行</button></form>`);
      $('#rejectForm', body).addEventListener('submit', async (e) => {
        e.preventDefault();
        if (await act(() => api.post(`/api/tasks/${id}/review`, { verdict: 'reject', note: formData(e.target).note }), '已退回，員工會依意見修改')) $('#modal').close();
      });
      return null;
    }
    case 'pause': {
      if (t.status === 'running' && !confirm(`確定暫停任務 #${id}「${t.title}」？\n\n這件任務正在執行，會立刻中止；按「繼續」會從頭重新執行。這一輪已用的花費拿不到實際數字，會保守以本次預算上限計入（估計值）。`)) return null;
      return act(() => api.post(`/api/tasks/${id}/pause`), '已暫停');
    }
    case 'resume': return act(() => api.post(`/api/tasks/${id}/resume`), '已繼續');
    case 'retry': return act(() => api.post(`/api/tasks/${id}/retry`), '已重新排入執行');
    case 'cancel':
      if (!confirm(`確定取消任務 #${id}「${t.title}」？${t.status === 'running' ? '\n\n這件任務正在執行，會立刻中止。這一輪已用的花費拿不到實際數字，會保守以本次預算上限計入（估計值）。' : ''}`)) return null;
      return act(() => api.post(`/api/tasks/${id}/cancel`), '已取消');
    case 'priority': {
      const body = openModal(`調整優先順序 #${id}`, `<form class="form" id="prioForm"><label>優先順序<select name="priority">${[1, 2, 3].map((p) => `<option value="${p}" ${p === t.priority ? 'selected' : ''}>${PRIORITY_LABEL[p]}</option>`).join('')}</select></label><button class="btn primary">儲存</button></form>`);
      $('#prioForm', body).addEventListener('submit', async (e) => {
        e.preventDefault();
        if (await act(() => api.post(`/api/tasks/${id}/priority`, { priority: Number(formData(e.target).priority) }), '已調整')) $('#modal').close();
      });
      return null;
    }
    case 'edit': {
      const body = openModal(`修改任務 #${id}`, `<form class="form" id="editForm">
        <label>任務名稱<input name="title" value="${esc(t.title)}" required maxlength="200"></label>
        <label>任務內容<textarea name="instructions" rows="5">${esc(t.instructions)}</textarea></label>
        <label>驗收標準<textarea name="acceptance" rows="3">${esc(t.acceptance)}</textarea></label>
        <button class="btn primary">儲存</button></form>`);
      $('#editForm', body).addEventListener('submit', async (e) => {
        e.preventDefault();
        if (await act(() => api.post(`/api/tasks/${id}/edit`, formData(e.target)), '已修改')) $('#modal').close();
      });
      return null;
    }
    case 'reassign': {
      const body = openModal(`重新分配任務 #${id}`, `<form class="form" id="reaForm"><p>目前負責：${esc(agentName(t.agentId))}</p><label>改給<input name="agentId" list="agentOptions" required></label><button class="btn primary">重新分配</button></form>`);
      $('#reaForm', body).addEventListener('submit', async (e) => {
        e.preventDefault();
        if (await act(() => api.post(`/api/tasks/${id}/reassign`, formData(e.target)), '已重新分配')) $('#modal').close();
      });
      return null;
    }
    case 'detail': return showTask(id);
    default: return null;
  }
}

async function showTask(id) {
  const d = await act(() => api.get(`/api/tasks/${id}`));
  if (!d) return;
  openModal(`任務 #${d.id}：${d.title}`, `
    <p>${badge(TASK_STATUS_CLASS[d.status], d.statusLabel)} 負責：<a href="#" data-open-agent="${esc(d.agentId)}">${esc(agentName(d.agentId))}</a>・優先 ${PRIORITY_LABEL[d.priority]}・建立 ${esc(fmtTime(d.createdAt))}</p>
    <h3>任務內容</h3><pre class="pre">${esc(d.instructions || '（無）')}</pre>
    ${d.acceptance ? `<h3>驗收標準</h3><pre class="pre">${esc(d.acceptance)}</pre>` : ''}
    <h3>執行結果</h3>
    <ul class="plain">
      <li>執行次數：${d.attempts}／上限 ${d.maxAttempts}</li>
      <li>花費：${fmtUsd(d.costUsd)}（執行器回傳的實際金額）・Token：${fmtNum(d.tokens)}</li>
      <li>開始：${esc(fmtTime(d.startedAt))}・結束：${esc(fmtTime(d.finishedAt))}${d.dueAt ? `・截止：${esc(fmtTime(d.dueAt))}` : ''}</li>
      ${d.dependsOn.length ? `<li>依賴任務：${d.dependsOn.map((x) => `#${x}`).join('、')}</li>` : ''}
      ${d.lastError ? `<li class="err">最後錯誤：${esc(d.lastError)}</li>` : ''}
      ${d.reviewNote ? `<li>驗收意見：${esc(d.reviewNote)}</li>` : ''}
    </ul>
    <h3>交付物（${d.deliverables.length}）</h3>
    ${d.deliverables.length ? `<ul class="plain">${d.deliverables.map((f) => `<li><button class="btn sm" data-view-file="${f.id}" type="button">查看</button> ${esc(f.path)}・${fmtSize(f.size)}・<code title="SHA-256">${esc(f.sha256.slice(0, 12))}</code></li>`).join('')}</ul>` : '<p class="empty">沒有交付檔案</p>'}
    ${d.resultText ? `<h3>員工回報</h3><pre class="pre">${esc(d.resultText)}</pre>` : ''}
    <h3>歷程</h3><ul class="plain events">${d.events.map((e) => `<li><time>${esc(fmtTime(e.at))}</time> ${esc(e.message || e.type)}</li>`).join('')}</ul>
    <div class="actions">${taskActions(d).replace(/data-task-act="detail"[^>]*>詳情<\/button>/, '>')}</div>
  `);
}

async function viewFile(id) {
  try {
    const r = await api.text(`/api/deliverables/${id}/file`);
    const d = (await api.get('/api/deliverables')).find((x) => x.id === Number(id));
    openModal(`交付物：${d ? d.path : id}`, `
      ${r.modified ? '<p class="err">注意：這個檔案在交付後被修改過（SHA-256 指紋不符）。</p>' : '<p class="hint">檔案指紋與交付時一致。</p>'}
      ${d && d.task ? `<p>來自任務 #${d.task.id}「${esc(d.task.title)}」，負責：${esc(agentName(d.task.agentId))}</p>` : ''}
      ${r.type.startsWith('image/') ? '<p>圖片檔，請到工作資料夾查看。</p>' : `<pre class="pre file">${esc(r.text.slice(0, 200000))}</pre>`}`);
  } catch (err) { toast(err.message, 'error'); }
}

document.addEventListener('click', (e) => {
  const ta = e.target.closest('[data-task-act]');
  if (ta) { e.preventDefault(); taskAct(ta.dataset.taskAct, Number(ta.dataset.id)); return; }
  const vf = e.target.closest('[data-view-file]');
  if (vf) { e.preventDefault(); viewFile(vf.dataset.viewFile); return; }
  const oa = e.target.closest('[data-open-agent]');
  if (oa) { e.preventDefault(); if ($('#modal').open) $('#modal').close(); openAgent(oa.dataset.openAgent, { focus: true }); return; }
  const ot = e.target.closest('[data-open-task]');
  if (ot) { e.preventDefault(); showTask(Number(ot.dataset.openTask)); }
});

$('#newTask').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = formData(e.target);
  const body = { ...f, priority: Number(f.priority), dueAt: f.dueAt ? new Date(f.dueAt).toISOString() : null };
  const t = await act(() => api.post('/api/tasks', body), '已派工');
  if (t) { e.target.reset(); toast(`任務 #${t.id} 狀態：${t.statusLabel}`); }
});

// ---------------- 交付物 ----------------
async function renderDeliverables() {
  const list = await act(() => api.get('/api/deliverables'));
  if (!list) return;
  $('#delivList').innerHTML = list.length ? list.map((d) => `<div class="row-item">
    <div class="task-head"><b>${esc(d.path)}</b>${d.task ? badge(TASK_STATUS_CLASS[d.task.status], d.task.statusLabel) : ''}</div>
    <small>${d.task ? `任務 #${d.task.id}「${esc(d.task.title)}」・${esc(agentName(d.task.agentId))}・` : ''}${fmtSize(d.size)}・${esc(fmtTime(d.createdAt))}・<code title="SHA-256">${esc(d.sha256.slice(0, 12))}</code></small>
    <div class="actions"><button class="btn sm" type="button" data-view-file="${d.id}">查看內容</button>${d.task ? `<button class="btn sm" type="button" data-open-task="${d.task.id}">任務詳情</button>` : ''}</div>
  </div>`).join('') : '<p class="empty">還沒有任何交付檔案。任務完成後，員工寫出的檔案會出現在這裡（附 SHA-256 指紋）。</p>';
}

// ---------------- 會議 ----------------
function renderMeetings() {
  const list = state.snap.meetings;
  $('#meetingList').innerHTML = list.length ? list.map((m) => `<div class="row-item">
    <div class="task-head"><b>#${m.id} ${esc(m.title)}</b>${badge(m.status === 'done' ? 's-done' : m.status === 'running' ? 's-meeting' : m.status === 'failed' ? 's-error' : 's-offline', m.statusLabel)}</div>
    <small>${esc(m.phaseLabel || '')}・與會 ${m.participants.map((p) => esc(agentName(p))).join('、')}・裁決 ${esc(agentName(m.directorId))}</small>
    ${m.error ? `<p class="err">${esc(m.error)}</p>` : ''}
    <div class="actions"><button class="btn sm" type="button" data-meeting="${m.id}">會議紀錄</button>${m.status === 'running' ? `<button class="btn sm danger-text" type="button" data-meeting-cancel="${m.id}">取消會議</button>` : ''}</div>
  </div>`).join('') : '<p class="empty">還沒有會議。</p>';
}
$('#meetingList').addEventListener('click', async (e) => {
  const c = e.target.closest('[data-meeting-cancel]');
  if (c) { if (confirm('確定取消會議？尚未開始的會議任務會一起取消。')) act(() => api.post(`/api/meetings/${c.dataset.meetingCancel}/cancel`), '會議已取消'); return; }
  const b = e.target.closest('[data-meeting]');
  if (!b) return;
  const m = await act(() => api.get(`/api/meetings/${b.dataset.meeting}`));
  if (!m) return;
  const phases = [1, 2, 3].map((p) => {
    const ts = m.tasks.filter((t) => t.meetingPhase === p);
    return `<h3>${['', '第一階段：提出觀點', '第二階段：交叉檢查', '第三階段：技術總監裁決'][p]}</h3>${ts.length ? `<ul class="plain">${ts.map((t) => `<li>${esc(agentName(t.agentId))} ${badge(TASK_STATUS_CLASS[t.status], t.statusLabel)} <a href="#" data-open-task="${t.id}">任務 #${t.id}</a></li>`).join('')}</ul>` : '<p class="empty">尚未開始</p>'}`;
  }).join('');
  openModal(`會議 #${m.id}：${m.title}`, `<p><b>議題：</b>${esc(m.topic)}</p>${phases}
    <h3>第四階段：分配任務</h3>
    ${m.plan ? `<ul class="plain">${m.plan.createdTaskIds.map((id) => { const t = state.snap.tasks.find((x) => x.id === id); return `<li><a href="#" data-open-task="${id}">任務 #${id}</a> ${t ? `${esc(t.title)}（${esc(agentName(t.agentId))}）` : ''}</li>`; }).join('')}</ul>${m.plan.skipped.length ? `<p class="err">略過：${m.plan.skipped.map(esc).join('；')}</p>` : ''}` : '<p class="empty">尚未產生</p>'}
    ${m.decision ? `<h3>決策紀錄</h3><pre class="pre">${esc(m.decision)}</pre>` : ''}`);
});
$('#newMeeting').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = formData(e.target);
  const body = { ...f, participants: f.participants.split(/[,，、\n]/).map((x) => x.trim()).filter(Boolean), directorId: f.directorId || undefined };
  // 一場會議 = 每人提出觀點 + 每人交叉檢查 + 總監裁決，事先告訴老闆最多會花多少
  const runs = body.participants.length * 2 + 1;
  const cap = state.snap.system.budget.taskBudgetUsd;
  if (!confirm(`這場會議會執行 ${runs} 次員工任務。每次上限 ${fmtUsd(cap)}，失敗會重試一次，所以最壞情況約 ${fmtUsd(runs * cap * 2)}（實際通常低很多，而且受每日預算限制）。確定開會？`)) return;
  if (await act(() => api.post('/api/meetings', body), '會議已開始，與會者會走進會議室')) e.target.reset();
});

// ---------------- 排程 ----------------
async function renderSchedules() {
  const list = await act(() => api.get('/api/schedules'));
  if (!list) return;
  const kindText = (s) => (s.kind === 'daily' ? `每天 ${s.atTime}（台灣時間）` : s.kind === 'interval' ? `每 ${s.everyMinutes} 分鐘` : `${agentName(s.triggerAgentId)} 交付後接續`);
  $('#scheduleList').innerHTML = list.length ? list.map((s) => `<div class="row-item">
    <div class="task-head"><b>#${s.id} ${esc(s.title)}</b>${badge(s.enabled ? 's-done' : 's-offline', s.enabled ? '啟用中' : '已停用')}</div>
    <small>${esc(agentName(s.agentId))}・${esc(kindText(s))}${s.nextRunAt ? `・下次 ${esc(fmtTime(s.nextRunAt))}` : ''}${s.lastRunAt ? `・上次 ${esc(fmtTime(s.lastRunAt))}` : ''}・${s.requiresApproval ? '需批准' : '自動執行'}</small>
    <div class="actions"><button class="btn sm" type="button" data-sched-toggle="${s.id}">${s.enabled ? '停用' : '啟用'}</button><button class="btn sm danger-text" type="button" data-sched-del="${s.id}">刪除</button></div>
  </div>`).join('') : '<p class="empty">沒有排程。排程由後端執行，關掉瀏覽器也會照常運作（前提是伺服器開著）。</p>';
}
$('#scheduleList').addEventListener('click', async (e) => {
  const t = e.target.closest('[data-sched-toggle]');
  if (t) { await act(() => api.post(`/api/schedules/${t.dataset.schedToggle}/toggle`), '已更新'); renderSchedules(); return; }
  const d = e.target.closest('[data-sched-del]');
  if (d && confirm('確定刪除排程？已產生的任務不受影響。')) { await act(() => api.post(`/api/schedules/${d.dataset.schedDel}/delete`), '已刪除'); renderSchedules(); }
});
const schedForm = $('#newSchedule');
schedForm.kind.addEventListener('input', () => { for (const l of $$('[data-kind]', schedForm)) l.hidden = l.dataset.kind !== schedForm.kind.value; });
schedForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = formData(e.target);
  const body = { ...f, everyMinutes: Number(f.everyMinutes), requiresApproval: e.target.requiresApproval.checked };
  if (await act(() => api.post('/api/schedules', body), '排程已建立')) { e.target.reset(); renderSchedules(); }
});

// ---------------- 績效 ----------------
async function renderPerformance() {
  const p = await act(() => api.get(`/api/performance?period=${state.perfPeriod}`));
  if (!p) return;
  $('#perfBody').innerHTML = `
    <p class="hint">只依任務的實際結果計算（完成、準時、驗收、失敗、重工、每次交付成本、會議協作），不看動畫、上線時間或 Token 多寡。期間：${esc(fmtTime(p.from))} – ${esc(fmtTime(p.to))}。</p>
    <p>有資料可評估：${p.rows.length} 位；<b>尚未評估：${p.notEvaluated} 位</b>（這段期間沒有任務，不代表表現差）。</p>
    ${p.rows.length ? `<div class="tablewrap"><table class="table">
      <thead><tr><th>員工</th><th>任務</th><th>完成率</th><th>準時率</th><th>驗收通過率</th><th>失敗</th><th>重工</th><th>每次交付成本</th><th>會議協作</th><th>對話派工完成率</th></tr></thead>
      <tbody>${p.rows.map((r) => `<tr><td><a href="#" data-open-agent="${esc(r.agentId)}">${esc(agentName(r.agentId))}</a></td><td>${r.tasks}${r.conversationRuns ? `＋${r.conversationRuns} 次對話派工` : ''}</td>
        <td>${fmtPct(r.completionRate)}</td><td>${fmtPct(r.onTimeRate)}</td><td>${fmtPct(r.acceptanceRate)}</td><td>${r.failures}</td><td>${r.rework}</td>
        <td>${r.costPerDeliveryUsd === null ? '尚未評估' : fmtUsd(r.costPerDeliveryUsd)}</td><td>${r.meetingTasks ? `${r.meetingDelivered}/${r.meetingTasks}` : '—'}</td><td>${fmtPct(r.runCompletionRate)}</td></tr>`).join('')}</tbody>
    </table></div>` : '<p class="empty">這段期間沒有足夠資料，全部標為尚未評估。</p>'}`;
}
$('#perfPeriod').addEventListener('click', (e) => {
  const b = e.target.closest('[data-period]');
  if (!b) return;
  state.perfPeriod = b.dataset.period;
  for (const x of $$('#perfPeriod button')) x.classList.toggle('on', x === b);
  renderPerformance();
});

// ---------------- 通知 ----------------
async function renderNotifications() {
  const list = await act(() => api.get('/api/notifications'));
  if (!list) return;
  const cls = { error: 's-error', warning: 's-waiting', approval: 's-approval', info: 's-working' };
  $('#notifList').innerHTML = list.length ? list.map((n) => `<div class="row-item ${n.read ? 'read' : 'unread'}">
    <div class="task-head">${badge(cls[n.level] || '', { error: '錯誤', warning: '警告', approval: '需要你', info: '通知' }[n.level] || n.level)}<b>${esc(n.title)}</b></div>
    <small>${esc(fmtTime(n.at))}${n.taskId ? `・<a href="#" data-open-task="${n.taskId}">任務 #${n.taskId}</a>` : ''}${n.agentId ? `・<a href="#" data-open-agent="${esc(n.agentId)}">${esc(agentName(n.agentId))}</a>` : ''}</small>
    ${n.body ? `<p>${esc(n.body)}</p>` : ''}</div>`).join('') : '<p class="empty">沒有通知。</p>';
}
$('#readAll').addEventListener('click', async () => { await act(() => api.post('/api/notifications/read', { all: true }), '已全部標為已讀'); renderNotifications(); });

// ---------------- 設定 ----------------
async function renderSettings() {
  const r = await act(() => api.get('/api/settings'));
  if (!r) return;
  const s = r.settings;
  $('#settingsBody').innerHTML = `<form class="form" id="settingsForm">
    <h3>預算（保護你不會產生意外花費）</h3>
    <div class="row">
      <label>每日預算（US$）<input name="dailyBudgetUsd" type="number" step="0.5" min="0" max="1000" value="${s.dailyBudgetUsd}"></label>
      <label>單一任務上限（US$）<input name="taskBudgetUsd" type="number" step="0.1" min="0.1" max="100" value="${s.taskBudgetUsd}"></label>
    </div>
    <p class="hint">今日已花 ${fmtUsd(r.budget.spentTodayUsd)}，剩餘 ${fmtUsd(r.budget.remainingUsd)}。花費取自執行器回傳的實際金額。</p>
    <h3>執行</h3>
    <div class="row">
      <label>同時執行人數<input name="concurrency" type="number" min="1" max="8" value="${s.concurrency}"></label>
      <label>單一任務逾時（分鐘）<input name="taskTimeoutMin" type="number" min="1" max="180" value="${s.taskTimeoutMin}"></label>
    </div>
    <label class="chk"><input type="checkbox" name="executorEnabled" ${s.executorEnabled ? 'checked' : ''}> 允許派工給子代理（關閉後任務只排隊不執行）</label>
    <label class="chk"><input type="checkbox" name="autoApproveSystemTasks" ${s.autoApproveSystemTasks ? 'checked' : ''}> 系統與排程產生的任務不用我批准（不建議）</label>
    <p class="hint">執行器：${r.executorAvailable ? '可用' : '找不到 claude 命令，任務會停在「未啟動」'}。</p>
    <button class="btn primary">儲存設定</button>
  </form>
  <h3>環境限制（誠實揭露）</h3>
  <ul class="plain">
    <li>24 小時運作需要伺服器一直開著。雲端開發容器閒置時會被回收，正式使用請部署到常駐主機（見 docs/部署與限制.md）。</li>
    <li>每次執行是真實的子代理呼叫，會產生 API 花費；預算用完會自動停止派發並通知。</li>
    <li>人物動作是程式產生的關節動畫，不是外部骨架動畫素材。</li>
  </ul>`;
  $('#settingsForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target;
    const body = {
      dailyBudgetUsd: Number(f.dailyBudgetUsd.value), taskBudgetUsd: Number(f.taskBudgetUsd.value), concurrency: Number(f.concurrency.value),
      taskTimeoutMin: Number(f.taskTimeoutMin.value), executorEnabled: f.executorEnabled.checked, autoApproveSystemTasks: f.autoApproveSystemTasks.checked,
    };
    if (body.autoApproveSystemTasks && !s.autoApproveSystemTasks && !confirm('開啟後，排程與會議產生的任務會自動執行並產生花費。確定？')) return;
    if (await act(() => api.post('/api/settings', body), '設定已儲存')) renderSettings();
  });
}

// ---------------- 員工面板 ----------------
async function openAgent(id, { focus = false, follow = false } = {}) {
  state.drawerId = id;
  if (state.office) {
    state.office.select(id);
    // 桌面版的員工面板蓋住左側約 444px，把人物移到右邊可見區的中央
    const stageW = $('#stage').clientWidth;
    state.office.setScreenOffset(window.innerWidth > 820 && stageW > 700 ? 222 : 0);
    if (focus) state.office.focusAgent(id, { follow });
  }
  await renderDrawer();
}

async function renderDrawer() {
  const id = state.drawerId;
  const dr = $('#drawer');
  if (!id) { dr.hidden = true; return; }
  const a = await act(() => api.get(`/api/agents/${encodeURIComponent(id)}`));
  if (!a || state.drawerId !== id) return;
  dr.hidden = false;
  const open = a.tasks.filter((t) => ['pending_approval', 'blocked', 'queued', 'running', 'paused', 'review'].includes(t.status));
  const history = a.tasks.filter((t) => !open.includes(t)).slice(0, 15);
  const errors = [...a.tasks.filter((t) => t.status === 'failed' || t.lastError).map((t) => `任務 #${t.id}：${t.lastError || '失敗'}`),
    ...a.runs.filter((r) => r.status === 'failed' || r.status === 'interrupted').map((r) => `對話派工「${r.description}」${RUN_LABEL[r.status]}`)].slice(0, 8);
  dr.innerHTML = `
    <div class="drawer-head">
      <span class="avatar big ${AGENT_STATUS_CLASS[a.status]}">${esc(a.emoji || a.name.slice(0, 1))}</span>
      <div class="grow"><h2>${esc(a.name)}</h2><small>${esc(a.title || '')} ${esc(a.department ? a.department.name : '')}</small></div>
      <button class="btn ghost" type="button" id="drawerClose" aria-label="關閉">✕</button>
    </div>
    <p>${badge(AGENT_STATUS_CLASS[a.status], a.statusLabel)}${a.activity ? ` ${badge('s-working', a.activity.label)}${a.activity.tool ? `<small class="hint">（最近使用 ${esc(a.activity.tool)}）</small>` : ''}` : ''} ${a.source === 'registered' ? '' : badge('s-offline', a.source === 'built-in' ? '內建代理' : '未登記')}</p>
    <p class="desc">${esc(a.description || '')}</p>
    <div class="actions wrap">
      <button class="btn sm primary" type="button" data-agent-act="assign">派工</button>
      <button class="btn sm" type="button" data-agent-act="command">下指令</button>
      <button class="btn sm" type="button" data-agent-act="report">要求回報</button>
      <button class="btn sm" type="button" data-agent-act="meeting">邀請開會</button>
      <button class="btn sm" type="button" data-agent-act="follow">跟隨</button>
      <button class="btn sm danger-text" type="button" data-agent-act="warn">警告</button>
    </div>
    <div class="mini-tiles">
      <div><span>任務</span><b>${fmtNum(a.taskStats.total)}</b></div>
      <div><span>已交付</span><b>${fmtNum(a.taskStats.delivered)}</b></div>
      <div><span>失敗</span><b>${fmtNum(a.taskStats.failed + a.stats.failed + a.stats.interrupted)}</b></div>
      <div><span>累計花費</span><b>${a.taskStats.costUsd === null ? '—' : fmtUsd(a.taskStats.costUsd)}</b></div>
      <div><span>對話派工</span><b>${fmtNum(a.stats.totalRuns)}</b></div>
      <div><span>Token</span><b>${fmtNum(a.stats.totalTokens)}</b></div>
    </div>
    <h3>目前任務（${open.length}）</h3>
    ${open.length ? open.map(taskRow).join('') : '<p class="empty">目前沒有任務（沒有任務不代表表現差）。</p>'}
    ${a.currentTasks.length ? `<h3>對話中進行的工作</h3><ul class="plain">${a.currentTasks.map((r) => `<li>${esc(r.description)} ${badge(RUN_STATUS_CLASS[r.status], r.statusLabel)}・開始 ${esc(fmtTime(r.startedAt))}</li>`).join('')}</ul>` : ''}
    ${errors.length ? `<h3>錯誤紀錄</h3><ul class="plain err">${errors.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    <h3>歷史任務</h3>
    ${history.length ? `<ul class="plain">${history.map((t) => `<li><a href="#" data-open-task="${t.id}">#${t.id} ${esc(t.title)}</a> ${badge(TASK_STATUS_CLASS[t.status], t.statusLabel)} ${esc(fmtTime(t.finishedAt || t.updatedAt))}</li>`).join('')}</ul>` : '<p class="empty">無</p>'}
    ${a.runs.length ? `<h3>對話派工紀錄（${a.runs.length}）</h3><ul class="plain">${a.runs.slice(0, 15).map((r) => `<li>${esc(fmtTime(r.startedAt))} ${esc(r.description)} ${badge(RUN_STATUS_CLASS[r.status], RUN_LABEL[r.status] || r.status)} ${fmtDur(r.durationMs)}</li>`).join('')}</ul>` : ''}
    ${a.bossActions.length ? `<h3>老闆操作紀錄</h3><ul class="plain">${a.bossActions.slice(0, 15).map((b) => `<li>${esc(fmtTime(b.at))} ${esc({ warn: '警告', command: '指令', request_report: '要求回報', approve: '批准', accept: '驗收通過', reject: '退回', retry: '重新執行', pause: '暫停', resume: '繼續', cancel: '取消', priority: '調整優先', reassign: '重新分配', edit: '修改', schedule: '排程' }[b.action] || b.action)}${b.taskId ? ` #${b.taskId}` : ''} ${esc(b.note || '')}</li>`).join('')}</ul>` : ''}
  `;
  $('#drawerClose').addEventListener('click', closeDrawer);
}

function closeDrawer() {
  state.drawerId = null;
  $('#drawer').hidden = true;
  if (state.office) { state.office.select(null); state.office.stopFollow(); state.office.setScreenOffset(0); }
  $('#followBar').hidden = true;
}

$('#drawer').addEventListener('click', async (e) => {
  const b = e.target.closest('[data-agent-act]');
  if (!b) return;
  const id = state.drawerId;
  const name = agentName(id);
  switch (b.dataset.agentAct) {
    case 'assign': {
      const body = openModal(`派工給 ${name}`, `<form class="form" id="assignForm">
        <label>任務名稱<input name="title" required maxlength="200"></label>
        <label>任務內容<textarea name="instructions" rows="4"></textarea></label>
        <label>驗收標準<textarea name="acceptance" rows="2"></textarea></label>
        <div class="row"><label>優先順序<select name="priority"><option value="1">高</option><option value="2" selected>中</option><option value="3">低</option></select></label>
        <label>截止時間<input name="dueAt" type="datetime-local"></label></div>
        <p class="hint">會真的呼叫子代理執行並產生花費（受預算保護）。</p>
        <button class="btn primary">派工</button></form>`);
      $('#assignForm', body).addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const f = formData(ev.target);
        if (await act(() => api.post('/api/tasks', { ...f, agentId: id, priority: Number(f.priority), dueAt: f.dueAt ? new Date(f.dueAt).toISOString() : null }), '已派工')) { $('#modal').close(); renderDrawer(); }
      });
      break;
    }
    case 'command': {
      const body = openModal(`對 ${name} 下指令`, `<form class="form" id="cmdForm"><label>指令（會變成一項任務交給這位員工）<textarea name="text" rows="4" required></textarea></label><button class="btn primary">送出</button></form>`);
      $('#cmdForm', body).addEventListener('submit', async (ev) => {
        ev.preventDefault();
        if (await act(() => api.post(`/api/agents/${encodeURIComponent(id)}/command`, formData(ev.target)), '指令已送出')) { $('#modal').close(); renderDrawer(); }
      });
      break;
    }
    case 'report': {
      const r = await act(() => api.post(`/api/agents/${encodeURIComponent(id)}/report`));
      if (!r) return;
      // 回報要求成功：3D 辦公室裡員工走到 CEO 室報告進度（開會中的人不會被叫出會議室）
      if (state.office) state.office.summon(id, '被老闆召見：報告進度');
      openModal(`${name} 的工作回報`, `<p class="hint">回報內容直接取自系統紀錄（不另外花錢請員工寫），產生於 ${esc(fmtTime(r.generatedAt))}。</p>
        <p>目前狀態：<b>${esc(r.statusLabel)}</b></p>
        <h3>未結案任務（${r.openTasks.length}）</h3>
        ${r.openTasks.length ? `<ul class="plain">${r.openTasks.map((t) => `<li><a href="#" data-open-task="${t.id}">#${t.id} ${esc(t.title)}</a>：${esc(t.statusLabel)}・已執行 ${t.attempts} 次${t.lastError ? `<br><span class="err">${esc(t.lastError)}</span>` : ''}</li>`).join('')}</ul>` : '<p class="empty">沒有未結案任務。</p>'}
        <h3>相關交付檔案</h3>
        ${r.recentDeliverables.length ? `<ul class="plain">${r.recentDeliverables.map((d) => `<li><button class="btn sm" type="button" data-view-file="${d.id}">查看</button> ${esc(d.path)}</li>`).join('')}</ul>` : '<p class="empty">無</p>'}`);
      break;
    }
    case 'meeting':
      switchTab('meetings');
      $('[data-panel="meetings"] details').open = true;
      $('#newMeeting').participants.value = [$('#newMeeting').participants.value, id].filter(Boolean).join(', ');
      toast(`已把 ${name} 加入與會名單，請補上其他人`);
      break;
    case 'follow':
      if (state.office) { state.office.focusAgent(id, { follow: true }); $('#followBar').hidden = false; $('#followText').textContent = `跟隨 ${name}`; }
      break;
    case 'warn': {
      const body = openModal(`警告 ${name}`, `<form class="form" id="warnForm"><label>要提醒的事<textarea name="note" rows="3" required maxlength="300"></textarea></label><p class="hint">警告會記錄在員工的操作紀錄，老闆會走過去當面訓話。</p><button class="btn danger">發出警告</button></form>`);
      $('#warnForm', body).addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const note = formData(ev.target).note;
        if (await act(() => api.post(`/api/agents/${encodeURIComponent(id)}/warn`, { note }), '已發出警告')) {
          $('#modal').close();
          if (state.office) { state.office.scold(id, note); state.office.focusAgent(id); }
          renderDrawer();
        }
      });
      break;
    }
    default:
  }
});
$('#stopFollow').addEventListener('click', () => { if (state.office) state.office.stopFollow(); $('#followBar').hidden = true; });

// ---------------- 每日簡報 ----------------
async function showDailyReport({ markVisit = false } = {}) {
  const r = await act(() => api.get('/api/report'));
  if (!r) return;
  const sec = (title, list, fn, empty = '無') => `<h3>${esc(title)}（${list.length}）</h3>${list.length ? `<ul class="plain">${list.slice(0, 12).map(fn).join('')}</ul>${list.length > 12 ? `<p class="hint">還有 ${list.length - 12} 項</p>` : ''}` : `<p class="empty">${esc(empty)}</p>`}`;
  const tl = (t) => `<li>${typeof t.id === 'number' ? `<a href="#" data-open-task="${t.id}">#${t.id} ${esc(t.title)}</a>` : esc(t.title)}・${esc(agentName(t.agentId))}${t.statusLabel ? `・${esc(t.statusLabel)}` : ''}${t.source ? `・${esc(t.source)}` : ''}${t.dueAt ? `・截止 ${esc(fmtTime(t.dueAt))}` : ''}${t.lastError ? `<br><span class="err">${esc(t.lastError)}</span>` : ''}</li>`;
  openModal(`每日簡報｜${r.today}`, `
    <div class="briefing">${r.briefing.map((l) => `<p>${esc(l)}</p>`).join('')}</div>
    ${r.sinceIso ? sec(`你上次來（${fmtTime(r.sinceIso)}）之後的新交付`, r.newDeliverables, (d) => `<li><button class="btn sm" type="button" data-view-file="${d.id}">查看</button> ${esc(d.path)}（任務 #${d.taskId}）</li>`) : '<p class="hint">這是第一次登入，之後會列出「上次登入後的新成果」。</p>'}
    ${sec('1. 昨天交付（狀態欄標示是否已驗收）', r.completedYesterday, tl)}
    ${sec('2. 今天已交付（狀態欄標示是否已驗收）', r.completedToday, tl)}
    ${sec('3. 正在執行', r.running, tl)}
    <h3>4. 誰在做什麼（${r.agentAssignments.length} 位有任務；${r.unassignedCount} 位目前沒有任務，不代表表現差）</h3>
    ${r.agentAssignments.length ? `<ul class="plain">${r.agentAssignments.slice(0, 15).map((a) => `<li><a href="#" data-open-agent="${esc(a.agentId)}">${esc(agentName(a.agentId))}</a>：${a.tasks.map((t) => `${esc(t.title)}（${esc(t.statusLabel)}）`).join('、')}</li>`).join('')}</ul>` : '<p class="empty">目前沒有人有任務</p>'}
    ${sec('5. 延遲中', r.delayed, tl)}
    ${sec('6. 遇到問題', r.problems, tl)}
    ${sec('7. 等你驗收', r.bossTodo, tl)}
    ${sec('8. 等你批准', r.needApproval, tl)}
    ${sec('9. 接下來要做', r.upcoming, tl)}
    ${sec('10. 進行中的會議', r.meetings, (m) => `<li>#${m.id} ${esc(m.title)}・${esc(m.phaseLabel)}</li>`)}
    <p class="hint">每一項都來自任務與執行紀錄，沒有紀錄的不列入。</p>`);
  if (markVisit) await act(() => api.post('/api/visit'));
}
$('#btnReport').addEventListener('click', () => showDailyReport());

// ---------------- 分頁 ----------------
function switchTab(tab) {
  state.tab = tab;
  for (const b of $$('#tabs [role="tab"]')) b.setAttribute('aria-selected', String(b.dataset.tab === tab));
  for (const p of $$('[role="tabpanel"]')) p.hidden = p.dataset.panel !== tab;
  renderTab(true);
}
$('#tabs').addEventListener('click', (e) => { const b = e.target.closest('[data-tab]'); if (b) switchTab(b.dataset.tab); });
$('#btnNotif').addEventListener('click', () => switchTab('notifications'));

let slowTimer = null;
function renderTab(force = false) {
  if (!state.snap) return;
  const t = state.tab;
  if (t === 'overview') renderOverview();
  else if (t === 'agents') renderAgents();
  else if (t === 'tasks') renderTasks();
  else if (t === 'meetings') renderMeetings();
  else if (force || !slowTimer) {
    // 需要另外查詢的分頁：最多每 5 秒更新一次
    if (t === 'deliverables') renderDeliverables();
    else if (t === 'schedules') renderSchedules();
    else if (t === 'performance') renderPerformance();
    else if (t === 'notifications') renderNotifications();
    else if (t === 'settings' && force) renderSettings();
    clearTimeout(slowTimer);
    slowTimer = setTimeout(() => { slowTimer = null; }, 5000);
  }
}

// ---------------- 樓層與視角 ----------------
$('#floors').addEventListener('click', (e) => {
  const b = e.target.closest('[data-floor]');
  if (!b || !state.office) return;
  state.office.setFloor(Number(b.dataset.floor));
});
$('#rotL').addEventListener('click', () => state.office && state.office.rotate(-45));
$('#rotR').addEventListener('click', () => state.office && state.office.rotate(45));
$('#zoomIn').addEventListener('click', () => state.office && state.office.zoomBy(1.25));
$('#zoomOut').addEventListener('click', () => state.office && state.office.zoomBy(0.8));
$('#resetView').addEventListener('click', () => state.office && state.office.resetView());
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !$('#modal').open && state.drawerId) closeDrawer();
});

// ---------------- 緊急停止 ----------------
$('#btnStop').addEventListener('click', async () => {
  const on = !state.snap.system.emergencyStop;
  if (on && !confirm('緊急停止會立刻中止所有執行中的任務，並停止派發新任務。確定？')) return;
  await act(() => api.post('/api/emergency-stop', { on }), on ? '已緊急停止' : '已解除緊急停止');
});

// ---------------- 啟動 ----------------
let drawerTimer = null;
function onSnapshot(snap) {
  const first = !state.snap;
  state.snap = snap;
  fillFilters();
  renderKpis();
  renderLegend();
  renderTab();
  if (state.office) state.office.setData(snap);
  if (state.drawerId && !drawerTimer) drawerTimer = setTimeout(() => { drawerTimer = null; renderDrawer(); }, 1500);
  if (first) showDailyReport({ markVisit: true });
}

function setConn(s) {
  const el = $('#conn');
  el.dataset.state = s;
  $('#connText').textContent = { live: '即時連線中', retry: '重新連線中…', closed: '連線中斷' }[s] || s;
}

async function boot() {
  try {
    const { Office3D, webglAvailable } = await import('./office3d.js');
    if (webglAvailable()) {
      state.office = new Office3D($('#stage'), {
        onPick: (id) => openAgent(id),
        onPickShowcase: (taskId) => showTask(taskId),
        onFloorChange: (f) => { for (const x of $$('#floors button')) x.classList.toggle('on', Number(x.dataset.floor) === f); },
      });
      window.__office = state.office; // 給自動化測試截圖與檢查用
    } else {
      $('#nogl').hidden = false;
      switchTab('agents');
    }
  } catch (err) {
    console.error(err);
    $('#nogl').hidden = false;
    $('#nogl').textContent = `3D 辦公室載入失敗：${err.message}。請改用右側「員工」清單。`;
  }
  connectStream({
    onSnapshot,
    onNotification: (n) => toast(n.title, n.level === 'error' ? 'error' : n.level === 'approval' ? 'warn' : 'info'),
    onState: setConn,
  });
}
boot();
