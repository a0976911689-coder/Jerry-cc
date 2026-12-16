#!/usr/bin/env node
// AI Agency Office 的 MCP 連接器（stdio）。給 Claude Desktop 與 Claude Code 使用。
// 所有工具都透過 HTTP 呼叫同一個 Agency Office 後端，不另建一套資料。
// open_office 附帶 MCP Apps 介面（ui://），支援的 Claude 介面會直接在對話中顯示 3D 辦公室。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { api, ensureServer, officeUrl, welcomeText, APP_ROOT, UNTRUSTED_NOTE } from './lib.mjs';

const SERVER_INFO = { name: 'agency-office', version: '2.0.0' };
const UI_URI = 'ui://agency-office/office.html';
const UI_MIME = 'text/html;profile=mcp-app';
const UI_FILE = path.join(APP_ROOT, 'dist', 'office-app.html');

// ---------- 工具定義 ----------
const S = (props, required = []) => ({ type: 'object', properties: props, required, additionalProperties: false });
const str = (description) => ({ type: 'string', description });
const num = (description) => ({ type: 'integer', description });
const RO = { readOnlyHint: true, openWorldHint: false };

const TOOLS = [
  { name: 'open_office', title: '開啟 3D 辦公室', description: '開啟 AI Agency Office 3D 虛擬辦公室，並附上最新的營運接待報告。支援 MCP Apps 的 Claude 介面會直接在對話中顯示辦公室；其他介面請用回傳的網址開啟。', inputSchema: S({}), annotations: RO, _meta: { ui: { resourceUri: UI_URI, visibility: ['model', 'app'] } } },
  { name: 'list_agents', title: '員工清單', description: '查詢公司員工（已註冊的代理角色）及其即時狀態。可依部門、狀態或關鍵字篩選。', inputSchema: S({ status: str('狀態代碼，例如 working、idle、error、waiting_approval'), department: str('部門名稱關鍵字'), query: str('姓名或說明關鍵字'), limit: num('最多回傳幾位，預設 50') }), annotations: RO },
  { name: 'get_agent_status', title: '員工即時狀態', description: '查看指定員工目前的狀態、正在使用的工具與手上的任務。', inputSchema: S({ agent: str('員工名稱，例如 Frontend Developer') }, ['agent']), annotations: RO },
  { name: 'inspect_agent', title: '查看員工', description: '查看指定員工的完整資料：說明、部門、任務歷史、執行紀錄、老闆操作紀錄、績效統計。', inputSchema: S({ agent: str('員工名稱') }, ['agent']), annotations: RO },
  { name: 'assign_task', title: '指派任務', description: '指派任務給員工。為了避免未經同意的花費，從 Claude 對話建立的任務一律先進入「等待批准」，要再用 approve_task 批准後才會開始執行（執行會產生 Claude 使用費）。', inputSchema: S({ agent: str('員工名稱'), title: str('任務標題（80 字內）'), instructions: str('詳細說明'), acceptance: str('驗收標準'), priority: num('1 高、2 中、3 低'), due_at: str('截止時間（ISO 8601）'), depends_on: { type: 'array', items: { type: 'integer' }, description: '前置任務編號' } }, ['agent', 'title']) },
  { name: 'get_task_progress', title: '任務進度', description: '查詢任務進度：狀態、執行次數、花費、最近事件、交付檔案。', inputSchema: S({ task_id: num('任務編號') }, ['task_id']), annotations: RO },
  { name: 'get_daily_briefing', title: '每日工作簡報', description: '營運秘書的接待報告：今日完成、上次登入後新成果、誰在工作、誰遇到問題、延遲、待驗收、今日成本、待辦與三項重要決策。全部來自資料庫。', inputSchema: S({}), annotations: RO },
  { name: 'get_deliverables', title: '交付成果', description: '查詢交付成果清單；給 deliverable_id 可讀取該檔案的文字內容（最多 20000 字）。', inputSchema: S({ task_id: num('只看這件任務的成果'), deliverable_id: num('讀取這個交付檔案的內容') }), annotations: RO },
  { name: 'request_report', title: '要求員工報告', description: '請員工依實際工作紀錄回答問題（不花錢，不是 AI 生成）。question：now 在做什麼、today 今天完成什麼、deliverables 成果在哪、why_not_done 為何還沒完成、problems 遇到什麼問題、needs 需要老闆做什麼、next 下一步。', inputSchema: S({ agent: str('員工名稱'), question: { type: 'string', enum: ['now', 'today', 'deliverables', 'why_not_done', 'problems', 'needs', 'next'], description: '問題代碼，預設 now' } }, ['agent']) },
  { name: 'call_meeting', title: '召開會議', description: '召開團隊會議（四階段：各自提案、互相檢討、修正、技術總監決議）。會議會立刻讓與會者執行並產生 Claude 使用費。第一次呼叫（confirm 不是 true）只回傳費用預估；老闆同意後再以 confirm=true 呼叫才會真的開會。', inputSchema: S({ title: str('會議主題（80 字內）'), topic: str('要討論的問題'), participants: { type: 'array', items: { type: 'string' }, description: '與會員工名稱（2–6 位）' }, director: str('做決議的技術總監（員工名稱）'), confirm: { type: 'boolean', description: '老闆已同意費用時才設 true' } }, ['title', 'topic', 'participants']) },
  { name: 'pause_task', title: '暫停任務', description: '暫停任務。執行中的任務會立刻中止，這一輪花費以預算上限估計入帳；繼續後會重新執行。', inputSchema: S({ task_id: num('任務編號') }, ['task_id']) },
  { name: 'resume_task', title: '繼續任務', description: '讓暫停中的任務重新排隊執行。', inputSchema: S({ task_id: num('任務編號') }, ['task_id']) },
  { name: 'approve_task', title: '批准任務', description: '批准等待批准的任務，批准後會開始執行並產生 Claude 使用費。請先讓老闆看過任務內容再批准。', inputSchema: S({ task_id: num('任務編號'), note: str('批准備註') }, ['task_id']) },
  { name: 'review_deliverable', title: '驗收成果', description: '驗收待驗收任務的成果：accept 通過，reject 退回修改（退回會重新執行並產生費用）。', inputSchema: S({ task_id: num('任務編號'), verdict: { type: 'string', enum: ['accept', 'reject'] }, note: str('驗收意見（退回時請寫要改什麼）') }, ['task_id', 'verdict']) },
  { name: 'get_usage_cost', title: '執行成本', description: '查詢實際執行成本：今日花費、執行中預留、每日上限、各任務花費（標示哪些是估計值）。只含本系統派出的任務。', inputSchema: S({}), annotations: RO },
  { name: 'office_snapshot', title: '辦公室即時狀態（介面用）', description: '3D 辦公室介面用的即時狀態資料。', inputSchema: S({}), annotations: RO, _meta: { ui: { visibility: ['app'] } } },
  { name: 'emergency_stop', title: '緊急停止', description: '緊急停止：立刻中止所有執行中的任務並停止派工（on=true）；on=false 解除。', inputSchema: S({ on: { type: 'boolean', description: 'true 啟動緊急停止，false 解除' } }, ['on']), annotations: { destructiveHint: true } },
];

// ---------- 工具實作 ----------
const enc = encodeURIComponent;
const compactAgent = (a) => ({ id: a.id, title: a.title || undefined, department: a.department && a.department.name, status: a.status, statusLabel: a.statusLabel, activity: a.activity ? a.activity.label : null, openTasks: (a.openTasks || []).map((t) => `#${t.id} ${t.title}（${t.statusLabel}）`) });
const lines = (arr) => arr.filter(Boolean).join('\n');

const handlers = {
  async open_office() {
    const [report, snapshot] = await Promise.all([api('GET', '/api/report'), api('GET', '/api/snapshot')]);
    return { text: `${welcomeText(report, snapshot)}\n\n（若這個 Claude 介面沒有顯示 3D 辦公室，請用瀏覽器開啟上面的網址。）`, structured: { url: officeUrl(), welcome: report.welcome, summary: snapshot.summary } };
  },
  async list_agents({ status, department, query, limit = 50 }) {
    let list = await api('GET', '/api/agents');
    if (status) list = list.filter((a) => a.status === status);
    if (department) list = list.filter((a) => a.department && String(a.department.name).includes(department));
    if (query) { const q = query.toLowerCase(); list = list.filter((a) => a.id.toLowerCase().includes(q) || String(a.description || '').toLowerCase().includes(q)); }
    const total = list.length;
    list = list.slice(0, Math.max(1, Math.min(300, limit)));
    return { text: `共 ${total} 位符合${total > list.length ? `，列出前 ${list.length} 位` : ''}：\n${list.map((a) => `- ${a.id}｜${a.statusLabel}${a.activity ? `・${a.activity.label}` : ''}${a.department ? `｜${a.department.name}` : ''}`).join('\n')}`, structured: { total, agents: list.map(compactAgent) } };
  },
  async get_agent_status({ agent }) {
    const a = await api('GET', `/api/agents/${enc(agent)}`);
    const c = compactAgent(a);
    return { text: lines([`${a.id}：${a.statusLabel}${a.activity ? `・${a.activity.label}${a.activity.tool ? `（工具 ${a.activity.tool}）` : ''}` : ''}`, c.openTasks.length ? `手上任務：${c.openTasks.join('；')}` : '手上沒有任務（待命，不代表表現差）']), structured: c };
  },
  async inspect_agent({ agent }) {
    const a = await api('GET', `/api/agents/${enc(agent)}`);
    const data = { ...compactAgent(a), description: a.description, file: a.file, source: a.source, stats: a.stats, taskStats: a.taskStats, tasks: a.tasks.slice(0, 20).map((t) => ({ id: t.id, title: t.title, status: t.statusLabel, costUsd: t.costUsd, finishedAt: t.finishedAt })), recentRuns: a.runs.slice(0, 10).map((r) => ({ description: r.description, status: r.statusLabel || r.status, startedAt: r.startedAt })), bossActions: a.bossActions.slice(0, 10) };
    return { text: lines([`${a.id}（${a.source === 'registered' ? '已註冊角色' : '內建角色'}）｜${a.statusLabel}`, a.description, `任務 ${a.taskStats.total} 件、已交付 ${a.taskStats.delivered}、失敗 ${a.taskStats.failed}；對話派工 ${a.stats.totalRuns} 次`]), structured: data };
  },
  async assign_task({ agent, title, instructions, acceptance, priority, due_at: dueAt, depends_on: dependsOn }) {
    const t = await api('POST', '/api/tasks', { agentId: agent, title, instructions, acceptance, priority, dueAt, dependsOn, requiresApproval: true });
    return { text: `已建立任務 #${t.id}「${t.title}」給 ${t.agentId}，狀態：${t.statusLabel}。要開始執行請批准（approve_task），執行會產生 Claude 使用費。`, structured: t };
  },
  async get_task_progress({ task_id: id }) {
    const t = await api('GET', `/api/tasks/${id}`);
    return { text: lines([`#${t.id}「${t.title}」｜${t.agentId}｜${t.statusLabel}`, `執行 ${t.attempts} 次，花費 ${t.costUsd != null ? `US$${t.costUsd}` : '未記錄'}`, t.lastError && `最近錯誤：${t.lastError}`, t.deliverables.length ? `交付檔案：${t.deliverables.map((d) => d.path).join('、')}` : '尚無交付檔案', `最近事件：\n${t.events.slice(-8).map((e) => `  ${e.at} ${e.message || e.type}`).join('\n')}`]), structured: { ...t, events: t.events.slice(-20) } };
  },
  async get_daily_briefing() {
    const [report, snapshot] = await Promise.all([api('GET', '/api/report'), api('GET', '/api/snapshot')]);
    return { text: welcomeText(report, snapshot), structured: report.welcome };
  },
  async get_deliverables({ task_id: taskId, deliverable_id: did }) {
    if (did) {
      const res = await fetch(`${new URL('/api/deliverables/' + Number(did) + '/file', officeUrl()).href}`, { headers: process.env.AGENCY_TOKEN ? { 'x-agency-token': process.env.AGENCY_TOKEN } : {} });
      if (!res.ok) throw new Error(`讀取失敗（HTTP ${res.status}）`);
      const text = (await res.text()).slice(0, 20000);
      return { text: `交付檔案 #${did}${res.headers.get('x-deliverable-modified') === '1' ? '（⚠ 交付後檔案被改過）' : ''}：\n\n${text}`, structured: { id: did, modified: res.headers.get('x-deliverable-modified') === '1' } };
    }
    let list = await api('GET', '/api/deliverables');
    if (taskId) list = list.filter((d) => d.taskId === taskId);
    list = list.slice(0, 50);
    return { text: list.length ? list.map((d) => `- [${d.id}] ${d.path}｜任務 #${d.taskId}${d.task ? `「${d.task.title}」${d.task.statusLabel}` : ''}｜sha256 ${d.sha256.slice(0, 12)}…`).join('\n') : '沒有交付成果紀錄', structured: { deliverables: list } };
  },
  async request_report({ agent, question = 'now' }) {
    const r = await api('POST', `/api/agents/${enc(agent)}/ask`, { question });
    return { text: `${r.agentId} 回答「${r.questionText}」：\n${r.answer.map((l) => `- ${l}`).join('\n')}\n（${r.basedOn}）`, structured: r };
  },
  async call_meeting({ title, topic, participants, director, confirm }) {
    const settings = await api('GET', '/api/settings');
    const cap = settings.settings.taskBudgetUsd;
    const runs = participants.length * 3 + 1;
    const worst = Math.round(runs * cap * 2 * 100) / 100;
    if (confirm !== true) {
      return { text: `會議預估：${participants.length} 位與會者 × 3 階段 + 技術總監決議 ≈ ${runs} 次執行；每次上限 US$${cap}，含失敗重試最壞約 US$${worst}。今日預算剩 US$${settings.budget.remainingUsd.toFixed(2)}。請先徵得老闆同意，再以 confirm=true 呼叫。`, structured: { needsConfirm: true, worstCaseUsd: worst } };
    }
    const m = await api('POST', '/api/meetings', { title, topic, participants, directorId: director });
    return { text: `已召開會議 #${m.id}「${m.title}」，與會者：${m.participants.join('、')}。辦公室裡他們會走到會議室。`, structured: m };
  },
  async pause_task({ task_id: id }) { const t = await api('POST', `/api/tasks/${id}/pause`); return { text: `任務 #${id} 已暫停（${t.statusLabel}）`, structured: t }; },
  async resume_task({ task_id: id }) { const t = await api('POST', `/api/tasks/${id}/resume`); return { text: `任務 #${id} 已繼續，目前：${t.statusLabel}`, structured: t }; },
  async approve_task({ task_id: id, note }) { const t = await api('POST', `/api/tasks/${id}/approve`, { note: note || '老闆在 Claude 對話中批准' }); return { text: `任務 #${id} 已批准，目前：${t.statusLabel}`, structured: t }; },
  async review_deliverable({ task_id: id, verdict, note }) { const t = await api('POST', `/api/tasks/${id}/review`, { verdict, note: note || '' }); return { text: `任務 #${id} ${verdict === 'accept' ? '驗收通過' : '已退回修改'}，目前：${t.statusLabel}`, structured: t }; },
  async get_usage_cost() {
    const [s, tasks] = await Promise.all([api('GET', '/api/settings'), api('GET', '/api/tasks')]);
    const b = s.budget;
    const costed = tasks.filter((t) => t.costUsd != null && t.costUsd > 0).slice(0, 30);
    return { text: lines([`今日花費 US$${b.spentTodayUsd.toFixed(2)}，執行中預留 US$${b.reservedUsd.toFixed(2)}，每日上限 US$${b.dailyBudgetUsd}，剩餘 US$${b.remainingUsd.toFixed(2)}。`, '各任務累計花費：', ...costed.map((t) => `- #${t.id} ${t.title}：US$${t.costUsd}`), '（只含本系統派出的任務；在 Claude 對話中直接叫子代理的花費不在這裡。被中止的執行以預算上限估計。）']), structured: { budget: b, tasks: costed.map((t) => ({ id: t.id, title: t.title, costUsd: t.costUsd })) } };
  },
  async office_snapshot() {
    const s = await api('GET', '/api/snapshot');
    const tasks = (s.tasks || []).slice(0, 300).map((t) => ({ id: t.id, title: t.title, agentId: t.agentId, status: t.status, statusLabel: t.statusLabel, meetingId: t.meetingId, finishedAt: t.finishedAt }));
    return { text: `員工 ${s.summary.totalAgents} 位，執行中 ${s.summary.working}`, structured: { url: officeUrl(), generatedAt: s.generatedAt, summary: s.summary, system: s.system, agents: s.agents, tasks, meetings: s.meetings } };
  },
  async emergency_stop({ on }) { await api('POST', '/api/emergency-stop', { on: on === true }); return { text: on ? '已啟動緊急停止：執行中的任務已中止，停止派工。' : '已解除緊急停止，被中止的任務維持暫停，需要時再繼續。', structured: { emergencyStop: on } }; },
};

// ---------- MCP Apps 介面 ----------
function uiHtml() {
  if (fs.existsSync(UI_FILE)) return fs.readFileSync(UI_FILE, 'utf8');
  return `<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:16px"><h3>AI Agency Office</h3><p>介面檔案還沒建置，請在專案資料夾執行 <code>npm run build:app</code>。</p><p>辦公室網址：${officeUrl()}</p></body>`;
}

// ---------- JSON-RPC over stdio ----------
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
let serverReady = null;

async function handle(msg) {
  const { id, method, params = {} } = msg;
  switch (method) {
    case 'initialize':
      // 先在背景確認後端（沒開就啟動），不拖慢握手
      serverReady = ensureServer().catch((e) => ({ running: false, reason: e.message }));
      return reply(id, {
        protocolVersion: params.protocolVersion || '2025-06-18',
        capabilities: { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': {} } },
        serverInfo: SERVER_INFO,
        instructions: 'AI Agency Office：老闆的 AI 虛擬公司。所有狀態、成本、成果都來自公司資料庫，回答時不要自行推測。會花錢的動作（批准任務、召開會議、退回重做）要先得到老闆同意。',
      });
    case 'ping': return reply(id, {});
    case 'tools/list': return reply(id, { tools: TOOLS });
    case 'resources/list': return reply(id, { resources: [{ uri: UI_URI, name: 'AI Agency Office 3D 辦公室', mimeType: UI_MIME }] });
    case 'resources/read':
      if (params.uri !== UI_URI) return fail(id, -32602, `找不到資源：${params.uri}`);
      return reply(id, { contents: [{ uri: UI_URI, mimeType: UI_MIME, text: uiHtml(), _meta: { ui: { prefersBorder: false } } }] });
    case 'tools/call': {
      const h = handlers[params.name];
      if (!h) return fail(id, -32602, `沒有這個工具：${params.name}`);
      try {
        const srv = await (serverReady || (serverReady = ensureServer()));
        if (!srv.running) throw new Error(`Agency Office 後端無法連線：${srv.reason || ''}`);
        const args = { ...(params.arguments || {}) };
        // 編號一律轉成正整數，避免把 "1/../x" 之類的字串拼進網址
        for (const k of ['task_id', 'deliverable_id', 'meeting_id']) {
          if (args[k] === undefined || args[k] === null || args[k] === '') { delete args[k]; continue; }
          const n = Number(args[k]);
          if (!Number.isInteger(n) || n <= 0) throw new Error(`${k} 必須是正整數`);
          args[k] = n;
        }
        const r = await h(args);
        return reply(id, { content: [{ type: 'text', text: `${r.text}\n\n（${UNTRUSTED_NOTE}）` }], structuredContent: r.structured });
      } catch (err) {
        if (err.status === undefined && /fetch failed|ECONNREFUSED/.test(String(err.message))) serverReady = null; // 下次重試啟動
        return reply(id, { content: [{ type: 'text', text: `失敗：${err.message}` }], isError: true });
      }
    }
    default:
      if (id === undefined) return undefined; // 通知不需要回覆
      return fail(id, -32601, `不支援的方法：${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return fail(null, -32700, '格式錯誤'); }
  Promise.resolve(handle(msg)).catch((e) => msg.id !== undefined && fail(msg.id, -32603, e.message));
});
rl.on('close', () => process.exit(0));
