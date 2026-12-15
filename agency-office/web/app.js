// 監控儀表板：所有數字都來自後端快照，前端不自行生成或補值。
const $ = (s) => document.querySelector(s);
const state = { snap: null, selected: null };
const TZ = 'Asia/Taipei';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtNum = (n) => (n === null || n === undefined ? null : Number(n).toLocaleString('zh-TW'));
const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('zh-TW', { timeZone: TZ, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '—');
const fmtDur = (ms) => {
  if (!Number.isFinite(ms)) return '—';
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} 秒` : s < 3600 ? `${Math.floor(s / 60)} 分 ${s % 60} 秒` : `${Math.floor(s / 3600)} 小時 ${Math.floor((s % 3600) / 60)} 分`;
};
const RUN_CLASS = { running: 's-working', completed: 's-done', failed: 's-error', interrupted: 's-error', unknown: 's-unknown' };
const badge = (cls, label) => `<span class="badge ${cls}">${esc(label)}</span>`;

function tile(k, v, note) {
  const val = v === null || v === undefined ? `<span class="na">${esc(note || '尚未串接')}</span>` : esc(fmtNum(v));
  return `<div class="tile"><div class="v">${val}</div><div class="k">${esc(k)}</div></div>`;
}

function renderTiles(s) {
  $('#tiles').innerHTML = [
    tile('AI 員工總數', s.totalAgents),
    tile('執行中', s.working),
    tile('待命', s.idle),
    tile('狀態未知', s.unknown),
    tile('異常', s.error),
    tile('今日完成任務', s.completedToday),
    tile('今日失敗任務', s.failedToday),
    tile('進行中任務', s.inProgress),
    tile('從未分配工作', s.neverAssigned),
    tile('今日 Token', s.tokensToday, '今日無紀錄'),
    tile('離線', s.offline),
    tile('等待批准', s.waitingApproval),
    tile('今日成本', s.costToday),
  ].join('');
}

function renderNotice(snap) {
  const msgs = [];
  if (snap.problems.length) msgs.push(`有 ${snap.problems.length} 個資料來源讀取失敗：${snap.problems.slice(0, 3).map((p) => esc(p.reason)).join('；')}`);
  if (snap.summary.unknownRuns) msgs.push(`有 ${snap.summary.unknownRuns} 筆任務超過時間沒有任何活動，已標為「狀態未知」。`);
  const n = $('#notice');
  n.hidden = !msgs.length;
  n.innerHTML = msgs.join('<br>');
}

function filtered() {
  const q = $('#q').value.trim().toLowerCase();
  const st = $('#fStatus').value;
  const dp = $('#fDept').value;
  const assigned = $('#fAssigned').checked;
  return state.snap.agents.filter((a) =>
    (!st || a.status === st) &&
    (!dp || a.department.id === dp) &&
    (!assigned || a.everAssigned) &&
    (!q || `${a.name} ${a.title} ${a.description}`.toLowerCase().includes(q)));
}

function renderDepts() {
  const agents = filtered();
  $('#count').textContent = `顯示 ${agents.length} / ${state.snap.agents.length} 位`;
  const html = state.snap.departments.map((d) => {
    const list = agents.filter((a) => a.department.id === d.id);
    if (!list.length) return '';
    const working = list.filter((a) => a.status === 'working').length;
    return `<div class="dept"><h2>${esc(d.name)} <small>${list.length} 位${working ? `・${working} 位執行中` : ''}</small></h2>
      <div class="grid">${list.map((a) => `<button class="agent" data-id="${esc(a.id)}" aria-pressed="${state.selected === a.id}">
        <span aria-hidden="true">${esc(a.emoji || '👤')}</span><span class="nm" title="${esc(a.name)}">${esc(a.name)}</span>${badge('s-' + a.status, a.statusLabel)}</button>`).join('')}</div></div>`;
  }).join('');
  $('#depts').innerHTML = html || '<p class="empty">沒有符合條件的員工。</p>';
}

function renderPanel() {
  const panel = $('#panel');
  const a = state.selected && state.snap.agents.find((x) => x.id === state.selected);
  document.querySelector('.layout').classList.toggle('with-panel', Boolean(a));
  if (!a) { panel.hidden = true; return; }
  panel.hidden = false;
  const runs = state.snap.runs.filter((r) => r.agentType === a.id).slice(0, 20);
  const src = { registered: '已註冊子代理', 'built-in': '系統內建代理', unregistered: '未註冊（只出現在紀錄中）' }[a.source];
  panel.innerHTML = `<button class="close" aria-label="關閉">×</button>
    <h3>${esc(a.emoji)} ${esc(a.name)}</h3>
    <p class="desc">${esc(a.description)}</p>
    <dl>
      <dt>目前狀態</dt><dd>${badge('s-' + a.status, a.statusLabel)}</dd>
      <dt>部門</dt><dd>${esc(a.department.name)}</dd>
      <dt>來源</dt><dd>${esc(src)}${a.file ? `<br><code>${esc(a.file)}</code>` : ''}</dd>
      <dt>執行次數</dt><dd>${a.stats.totalRuns}（完成 ${a.stats.completed}、失敗 ${a.stats.failed}、中斷 ${a.stats.interrupted}）</dd>
      <dt>Token</dt><dd>${a.stats.totalTokens === null ? '沒有紀錄' : `${fmtNum(a.stats.totalTokens)}（${a.stats.tokenRunsCovered} 次有紀錄）`}</dd>
      <dt>目前任務</dt><dd>${a.currentTasks.length ? a.currentTasks.map((t) => `${esc(t.description)} ${badge(RUN_CLASS[t.status], t.statusLabel)}<br><span class="ev">開始 ${fmtTime(t.startedAt)}・最後活動 ${fmtTime(t.lastActivityAt)}</span>`).join('<br>') : '沒有'}</dd>
    </dl>
    <h4>最近執行紀錄</h4>
    ${runs.length ? `<ul>${runs.map((r) => `<li>${badge(RUN_CLASS[r.status], labelOf(r.status))} ${esc(r.description || '（無說明）')}<br><span class="ev">${fmtTime(r.startedAt)}・${fmtDur(r.durationMs)}${r.evidence ? `<br>交付紀錄：${esc(r.evidence)}` : ''}</span></li>`).join('')}</ul>`
      : `<p class="empty">${a.everAssigned ? '紀錄超出最近 200 筆範圍。' : '尚未分配過工作（未分配不代表績效不佳）。'}</p>`}`;
  panel.querySelector('.close').onclick = () => { state.selected = null; renderDepts(); renderPanel(); };
}

const RUN_LABEL = { running: '執行中', completed: '已完成', failed: '失敗', interrupted: '已中斷', unknown: '狀態未知' };
const labelOf = (s) => RUN_LABEL[s] || s;

function renderRuns() {
  const rows = state.snap.runs.slice(0, 30);
  $('#runs tbody').innerHTML = rows.length ? rows.map((r) => `<tr>
    <td>${fmtTime(r.startedAt)}</td><td>${esc(r.agentType)}</td><td class="task">${esc(r.description || '（無說明）')}</td>
    <td>${badge(RUN_CLASS[r.status], labelOf(r.status))}</td><td>${fmtDur(r.durationMs)}</td>
    <td class="num">${r.totalTokens === null ? '—' : fmtNum(r.totalTokens)}</td></tr>`).join('')
    : '<tr><td colspan="6" class="empty">還沒有任何子代理執行紀錄。</td></tr>';
}

function renderFoot(snap) {
  $('#foot').innerHTML = `資料更新：${fmtTime(snap.generatedAt)}（台灣時間，今天 ${esc(snap.today)}）・掃描 ${snap.sources.transcripts} 個紀錄檔，耗時 ${snap.sources.scanMs} 毫秒<br>
    名冊來源：<code>${esc(snap.sources.agentsDir)}</code>・執行紀錄來源：<code>${esc(snap.sources.projectsDir)}</code>`;
}

function render() {
  const snap = state.snap;
  if (!snap) return;
  renderTiles(snap.summary);
  renderNotice(snap);
  const sel = $('#fDept');
  if (sel.options.length === 1) sel.insertAdjacentHTML('beforeend', snap.departments.map((d) => `<option value="${esc(d.id)}">${esc(d.name)}</option>`).join(''));
  renderDepts();
  renderPanel();
  renderRuns();
  renderFoot(snap);
}

$('#depts').addEventListener('click', (e) => {
  const b = e.target.closest('.agent');
  if (!b) return;
  state.selected = b.dataset.id === state.selected ? null : b.dataset.id;
  renderDepts();
  renderPanel();
});
for (const id of ['#q', '#fStatus', '#fDept', '#fAssigned']) $(id).addEventListener('input', renderDepts);

function connect() {
  const conn = $('#conn');
  const es = new EventSource('/api/stream');
  es.addEventListener('snapshot', (e) => { state.snap = JSON.parse(e.data); conn.className = 'conn live'; $('#connText').textContent = '即時同步中'; render(); });
  es.onerror = () => { conn.className = 'conn down'; $('#connText').textContent = '連線中斷，重新連線中…'; };
}
connect();
