// MCP Apps 介面：在 Claude 對話中直接顯示同一個 3D 辦公室（重用 web/js/office3d.js）。
// 沙箱裡不能直接連後端，所以資料一律透過 Claude（宿主）轉呼叫 MCP 工具取得。
import { Office3D, webglAvailable } from '../js/office3d.js';

const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- 和宿主溝通（JSON-RPC over postMessage）----------
let nextId = 1;
const pending = new Map();
const handlers = {};
function request(method, params = {}, timeoutMs = 20000) {
  const id = nextId++;
  window.parent.postMessage({ jsonrpc: '2.0', id, method, params }, '*');
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} 逾時`)); }, timeoutMs);
    pending.set(id, { resolve: (v) => { clearTimeout(timer); resolve(v); }, reject: (e) => { clearTimeout(timer); reject(e); } });
  });
}
const notify = (method, params = {}) => window.parent.postMessage({ jsonrpc: '2.0', method, params }, '*');
window.addEventListener('message', (ev) => {
  if (ev.source !== window.parent) return;
  const m = ev.data;
  if (!m || m.jsonrpc !== '2.0') return;
  if (m.id !== undefined && pending.has(m.id) && !m.method) {
    const p = pending.get(m.id); pending.delete(m.id);
    if (m.error) p.reject(new Error(m.error.message || '錯誤')); else p.resolve(m.result);
    return;
  }
  if (m.method && handlers[m.method]) {
    const out = handlers[m.method](m.params || {});
    if (m.id !== undefined) window.parent.postMessage({ jsonrpc: '2.0', id: m.id, result: out || {} }, '*');
  } else if (m.method && m.id !== undefined) {
    window.parent.postMessage({ jsonrpc: '2.0', id: m.id, result: {} }, '*');
  }
});
async function callTool(name, args = {}) {
  const r = await request('tools/call', { name, arguments: args });
  if (r && r.isError) throw new Error((r.content && r.content[0] && r.content[0].text) || '工具執行失敗');
  return r;
}

// ---------- 畫面 ----------
let office = null;
let officeUrl = null;
const state = { lastSnap: null };

function showWelcome(w) {
  if (!w) return;
  const s = w.sections;
  const li = (arr, fn) => (arr && arr.length ? `<ul>${arr.slice(0, 6).map((x) => `<li>${fn(x)}</li>`).join('')}${arr.length > 6 ? `<li>…還有 ${arr.length - 6} 項</li>` : ''}</ul>` : '<p class="muted">無</p>');
  const cost = typeof s.costToday === 'string' ? s.costToday : `US$${s.costToday.spentUsd}（預留 US$${s.costToday.reservedUsd}／上限 US$${s.costToday.dailyBudgetUsd}）`;
  $('#welcome').innerHTML = `
    <h2>${esc(w.greeting)}</h2>
    <div class="grid">
      <section><h3>今日已完成</h3>${li(s.completedToday, (t) => `${esc(t.title)}・${esc(t.agentId)}`)}</section>
      <section><h3>上次登入後新成果</h3>${s.newDeliverables === null ? '<p class="muted">第一次登入</p>' : li(s.newDeliverables, (d) => `${esc(d.path)}（#${d.taskId}）`)}</section>
      <section><h3>正在工作</h3>${li(s.workingAgents, (a) => `${esc(a.id)}・${esc(a.activity || a.statusLabel)}`)}</section>
      <section><h3>遇到問題</h3>${li(s.troubledAgents, (a) => `${esc(a.id)}・${esc(a.statusLabel)}`)}</section>
      <section><h3>延遲</h3>${li(s.delayed, (t) => `#${t.id} ${esc(t.title)}`)}</section>
      <section><h3>待驗收</h3>${li(s.awaitingReview, (t) => `#${t.id} ${esc(t.title)}`)}</section>
      <section><h3>今日成本</h3><p>${esc(cost)}</p><p class="muted">待命 ${s.idleAgents.count} 位（沒有任務不代表表現差）</p></section>
      <section class="wide"><h3>今日最重要的三項決策</h3>${s.topDecisions.length ? `<ol>${s.topDecisions.map((d) => `<li>${esc(d.text)}</li>`).join('')}</ol>` : '<p class="muted">目前沒有需要決定的事</p>'}</section>
    </div>`;
}

function showAgent(id) {
  const a = state.lastSnap && state.lastSnap.agents.find((x) => x.id === id);
  if (!a) return;
  const qs = [['now', '在做什麼？'], ['today', '今天完成了什麼？'], ['deliverables', '成果在哪裡？'], ['why_not_done', '為什麼還沒完成？'], ['problems', '遇到什麼問題？'], ['needs', '需要我做什麼？'], ['next', '下一步？']];
  $('#agent').hidden = false;
  $('#agent').innerHTML = `<button class="x" id="closeAgent" aria-label="關閉">×</button>
    <h3>${esc(a.emoji || '')} ${esc(a.id)}</h3>
    <p>${esc(a.statusLabel)}${a.activity ? `・${esc(a.activity.label)}` : ''}</p>
    <p class="muted">${esc((a.description || '').slice(0, 120))}</p>
    <div class="qs">${qs.map(([k, l]) => `<button data-q="${k}">${l}</button>`).join('')}</div>
    <div id="answer" class="answer"></div>`;
  $('#closeAgent').onclick = () => { $('#agent').hidden = true; if (office) office.select(null); };
  for (const b of document.querySelectorAll('[data-q]')) {
    b.onclick = async () => {
      $('#answer').textContent = '查詢紀錄中…';
      try {
        const r = await callTool('request_report', { agent: id, question: b.dataset.q });
        const d = r.structuredContent;
        $('#answer').innerHTML = `<b>${esc(d.questionText)}</b><ul>${d.answer.map((l) => `<li>${esc(l)}</li>`).join('')}</ul><p class="muted">${esc(d.basedOn)}</p>`;
      } catch (e) { $('#answer').textContent = `查詢失敗：${e.message}`; }
    };
  }
}

async function refresh() {
  try {
    const r = await callTool('office_snapshot');
    const snap = r.structuredContent;
    state.lastSnap = snap;
    officeUrl = snap.url || officeUrl;
    const s = snap.summary;
    $('#stats').textContent = `${s.totalAgents} 位員工｜執行中 ${s.working}｜開會 ${s.meeting}｜等批准 ${s.waitingApproval}｜異常 ${s.error}${snap.system.emergencyStop ? '｜緊急停止中' : ''}`;
    if (office) office.setData(snap);
    else renderList(snap);
    $('#status').textContent = `更新於 ${new Date(snap.generatedAt).toLocaleTimeString('zh-TW', { hour12: false })}`;
  } catch (e) {
    $('#status').textContent = `無法取得資料：${e.message}`;
  }
}

// 沒有 WebGL 時的備用畫面：一樣是真實資料，只是沒有 3D
function renderList(snap) {
  const busy = snap.agents.filter((a) => !['idle', 'done'].includes(a.status));
  $('#stage').innerHTML = `<div class="fallback"><p>這個環境不支援 3D 繪圖，改用清單顯示。</p><ul>${busy.slice(0, 40).map((a) => `<li><button data-agent="${esc(a.id)}">${esc(a.id)}</button>・${esc(a.statusLabel)}${a.activity ? `・${esc(a.activity.label)}` : ''}</li>`).join('')}</ul><p class="muted">其餘 ${snap.agents.length - busy.length} 位待命</p></div>`;
  for (const b of document.querySelectorAll('[data-agent]')) b.onclick = () => showAgent(b.dataset.agent);
}

function sizeChanged() {
  notify('ui/notifications/size-changed', { width: document.documentElement.scrollWidth, height: document.documentElement.scrollHeight });
}

handlers['ui/notifications/tool-result'] = (p) => {
  const sc = p.structuredContent || {};
  if (sc.url) officeUrl = sc.url;
  if (sc.welcome) showWelcome(sc.welcome);
};
handlers['ui/notifications/host-context-changed'] = (p) => { if (p.theme) document.documentElement.dataset.theme = p.theme; };
handlers['ui/resource-teardown'] = () => { clearInterval(state.timer); return {}; };

async function main() {
  if (webglAvailable()) {
    office = new Office3D($('#stage'), {
      onPick: (id) => { if (id) { office.select(id); showAgent(id); } },
      onFloorChange: (f) => { for (const b of document.querySelectorAll('[data-floor]')) b.classList.toggle('on', Number(b.dataset.floor) === f); },
    });
    window.__office = office;
  }
  for (const b of document.querySelectorAll('[data-floor]')) b.onclick = () => office && office.setFloor(Number(b.dataset.floor));
  $('#openFull').onclick = () => officeUrl && request('ui/open-link', { url: officeUrl }).catch(() => {});
  $('#toggleWelcome').onclick = () => { $('#welcome').hidden = !$('#welcome').hidden; sizeChanged(); };
  try {
    const init = await request('ui/initialize', { protocolVersion: '2026-01-26', appInfo: { name: 'agency-office', version: '2.0.0' }, appCapabilities: { availableDisplayModes: ['inline', 'fullscreen'] } });
    if (init && init.hostContext && init.hostContext.theme) document.documentElement.dataset.theme = init.hostContext.theme;
    notify('ui/notifications/initialized', {});
  } catch (e) {
    $('#status').textContent = `無法和 Claude 建立連線：${e.message}`;
    return;
  }
  await refresh();
  // 辦公室要即時：每 3 秒向後端要一次最新狀態（只在畫面可見時）
  state.timer = setInterval(() => { if (!document.hidden) refresh(); }, 3000);
  if (!$('#welcome').innerHTML) {
    try { const r = await callTool('get_daily_briefing'); showWelcome(r.structuredContent); } catch { /* 簡報拿不到不影響辦公室 */ }
  }
  sizeChanged();
}
main();
