import crypto from 'node:crypto';
// HTTP 伺服器：REST API + SSE 即時推送 + 靜態前端。不依賴第三方伺服器套件。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './config.js';
import { HttpError } from './tasks.js';
import { getSettings, setSetting, DEFAULT_SETTINGS } from './db.js';
import { buildDailyReport, buildPerformance } from './report.js';
import { nextDailyRun } from './scheduler.js';
import { buildWelcome, answerQuestion, QUESTIONS } from './secretary.js';

const WEB_DIR = path.join(APP_ROOT, 'web');
const VENDOR = { '/vendor/three/': path.join(APP_ROOT, 'node_modules', 'three') };
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.txt': 'text/plain; charset=utf-8', '.png': 'image/png',
};
const BODY_LIMIT = 64 * 1024;

function sendJson(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    // 先看宣告長度，太大直接拒絕；沒宣告長度的就邊收邊數
    if (Number(req.headers['content-length']) > BODY_LIMIT) { req.resume(); return reject(new HttpError(413, '資料太大')); }
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > BODY_LIMIT) { tooBig = true; if (size > BODY_LIMIT * 16) req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return reject(new HttpError(413, '資料太大'));
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(new HttpError(400, 'JSON 格式錯誤')); }
    });
    req.on('error', reject);
  });
}

function serveFile(res, file) {
  fs.readFile(file, (err, buf) => {
    if (err) return sendJson(res, 404, { error: 'not found' });
    res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    res.end(buf);
  });
}

export function createApp(monitor, { allowedHosts = ['localhost', '127.0.0.1', '[::1]'], token = null } = {}) {
  const same = (v) => {
    if (typeof v !== 'string' || !token) return false;
    const a = Buffer.from(v);
    const b = Buffer.from(token);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  };
  const hasToken = (req) => {
    if (same(req.headers['x-agency-token'])) return true;
    const m = /(?:^|;\s*)agency_token=([^;]+)/.exec(String(req.headers.cookie || ''));
    try { return Boolean(m) && same(decodeURIComponent(m[1])); } catch { return false; }
  };
  const allowed = new Set(allowedHosts.map((h) => h.toLowerCase()));
  const clients = new Set();
  const { store, scheduler, meetings, db } = monitor;
  const broadcast = (event, data) => {
    const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const c of clients) {
      // 連線太慢、資料積在記憶體裡的就斷線，瀏覽器會自動重連並重新取得完整資料
      if (c.writableLength > 4 * 1024 * 1024) { c.end(); clients.delete(c); continue; }
      c.write(payload);
    }
  };

  monitor.on('snapshot', (snap, events) => {
    broadcast('snapshot', snap);
    if (events && events.length) broadcast('changes', events);
  });
  monitor.on('notification', (n) => broadcast('notification', n));

  const agentOr404 = (id) => {
    const a = monitor.snapshot && monitor.snapshot.agents.find((x) => x.id === id);
    if (!a) throw new HttpError(404, `找不到員工：${id}`);
    return a;
  };

  // ---------- 路由表 ----------
  const routes = [];
  const on = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler });

  on('GET', '/api/health', () => ({ ok: true, generatedAt: monitor.snapshot && monitor.snapshot.generatedAt }));
  on('GET', '/api/snapshot', () => monitor.snapshot);
  on('GET', '/api/summary', () => ({ generatedAt: monitor.snapshot.generatedAt, today: monitor.snapshot.today, summary: monitor.snapshot.summary, system: monitor.snapshot.system }));
  on('GET', '/api/agents', () => monitor.snapshot.agents);
  on('GET', '/api/agents/:id', ({ id }) => {
    const a = agentOr404(id);
    return {
      ...a,
      runs: monitor.snapshot.runs.filter((r) => r.agentType === id),
      tasks: store.list({ agentId: id, limit: 100 }),
      bossActions: store.bossActions({ agentId: id, limit: 50 }),
    };
  });
  on('GET', '/api/runs', () => monitor.snapshot.runs);
  // Claude Code Hooks：接收工作階段、子代理、工具使用事件（只記錄，不會派工、不花錢）
  on('POST', '/api/hooks/event', (_, __, b) => {
    try { return monitor.ingestHook(b); } catch (err) { throw new HttpError(400, err.message); }
  });
  on('GET', '/api/instances', () => ({ instances: monitor.hooks.instances({ limit: 200 }), note: '這是實際執行中的代理工作實例；已註冊的代理角色請看 /api/agents' }));
  on('GET', '/api/hooks/events', (_, q) => monitor.hooks.events({ sessionId: q.get('session') || undefined, limit: 200 }));
  on('GET', '/api/events', () => monitor.snapshot.events);

  // 任務
  on('GET', '/api/tasks', (_, q) => store.list({ status: q.get('status') ? q.get('status').split(',') : undefined, agentId: q.get('agent') || undefined, limit: 500 }));
  // 只接受老闆可以填的欄位，不能從外部指定會議、排程、重試次數等內部欄位
  const pick = (b, keys) => Object.fromEntries(keys.filter((k) => Object.hasOwn(b, k)).map((k) => [k, b[k]]));
  const str = (v) => (v === undefined || v === null ? '' : typeof v === 'string' ? v : (() => { throw new HttpError(400, '文字欄位格式錯誤'); })());
  on('POST', '/api/tasks', (_, __, body) => {
    const b = pick(body, ['title', 'instructions', 'acceptance', 'agentId', 'priority', 'dueAt', 'dependsOn']);
    // 執行長派工任務：交付後依 plan.json 建立下一批任務。planAuto（下一批不用逐件批准）只有老闆在本機直接建立、且沒有要求批准時才算數
    if (body && body.planMode === true) { b.planMode = true; b.planAuto = body.planAuto === true && body.requiresApproval !== true; }
    for (const k of ['title', 'instructions', 'acceptance', 'agentId']) if (b[k] !== undefined) b[k] = str(b[k]);
    // 外部（例如 Claude 連接器）只能把任務設成「要批准」，不能跳過批准
    const requiresApproval = body && body.requiresApproval === true ? true : undefined;
    return store.create({ ...b, requiresApproval, source: 'boss' });
  });
  on('GET', '/api/tasks/:id', ({ id }) => store.detail(Number(id)));
  on('POST', '/api/tasks/:id/approve', ({ id }, _, b) => store.approve(Number(id), str(b.note)));
  on('POST', '/api/tasks/:id/cancel', ({ id }, _, b) => store.cancel(Number(id), str(b.note)));
  on('POST', '/api/tasks/:id/pause', ({ id }) => store.pause(Number(id)));
  on('POST', '/api/tasks/:id/resume', ({ id }) => store.resume(Number(id)));
  on('POST', '/api/tasks/:id/retry', ({ id }, _, b) => store.retry(Number(id), str(b.note) || undefined));
  on('POST', '/api/tasks/:id/priority', ({ id }, _, b) => store.setPriority(Number(id), b.priority));
  on('POST', '/api/tasks/:id/edit', ({ id }, _, b) => store.edit(Number(id), pick(b, ['title', 'instructions', 'acceptance', 'dueAt'])));
  on('POST', '/api/tasks/:id/reassign', ({ id }, _, b) => store.reassign(Number(id), String(b.agentId || '')));
  on('POST', '/api/tasks/:id/review', ({ id }, _, b) => store.review(Number(id), b.verdict, str(b.note)));

  // 對員工直接下指令
  on('POST', '/api/agents/:id/command', ({ id }, _, b) => {
    agentOr404(id);
    const text = String(b.text || '').trim();
    if (!text) throw new HttpError(400, '指令內容不能空白');
    store.bossAction('command', { agentId: id, note: text });
    return store.create({ title: text.slice(0, 60), instructions: text, acceptance: String(b.acceptance || ''), agentId: id, priority: b.priority, source: 'boss' });
  });
  on('POST', '/api/agents/:id/report', ({ id }) => {
    const a = agentOr404(id);
    const open = store.list({ agentId: id }).filter((t) => ['running', 'queued', 'blocked', 'paused', 'review', 'failed'].includes(t.status));
    store.bossAction('request_report', { agentId: id });
    // 回報內容來自系統紀錄，不另外花錢叫員工寫
    return {
      agentId: id, statusLabel: a.statusLabel, generatedAt: new Date(monitor.now()).toISOString(),
      openTasks: open.map((t) => ({ id: t.id, title: t.title, statusLabel: t.statusLabel, attempts: t.attempts, lastError: t.lastError, dueAt: t.dueAt })),
      recentDeliverables: open.flatMap((t) => store.deliverables(t.id)).slice(0, 20),
    };
  });
  // 問員工：依實際紀錄回答（不呼叫 AI、不花錢）
  on('GET', '/api/questions', () => QUESTIONS);
  on('POST', '/api/agents/:id/ask', ({ id }, _, b) => {
    const a = agentOr404(id);
    const question = str(b.question);
    if (!Object.hasOwn(QUESTIONS, question)) throw new HttpError(400, '不支援的問題');
    store.bossAction('ask', { agentId: id, note: QUESTIONS[question] });
    return answerQuestion({ question, agent: a, tasks: store.list({ agentId: id, limit: 200 }), runs: monitor.snapshot.runs.filter((r) => r.agentType === id), deliverablesOf: (tid) => store.deliverables(tid), nowMs: monitor.now() });
  });
  // 異常督導：逾期或失敗的任務，請員工提出原因與改善方案（會建立一件「要老闆批准」的任務，批准後才會花錢）
  on('POST', '/api/agents/:id/supervise', ({ id }, _, b) => {
    agentOr404(id);
    const taskId = Number(b.taskId);
    const t = store.get(taskId);
    if (!t || t.agentId !== id) throw new HttpError(400, '請指定這位員工的任務');
    const overdue = t.dueAt && Date.parse(t.dueAt) < monitor.now() && !['review', 'accepted', 'cancelled'].includes(t.status);
    if (t.status !== 'failed' && !overdue) throw new HttpError(409, '只有失敗或逾期的任務需要異常督導');
    store.bossAction('supervise', { agentId: id, taskId });
    return store.create({
      title: `異常督導：#${taskId} 原因與改善方案`.slice(0, 80), agentId: id, source: 'supervision', requiresApproval: true,
      instructions: `任務 #${taskId}「${t.title}」目前${t.status === 'failed' ? `執行失敗（${t.lastError || '未記錄原因'}）` : '已逾期'}。請寫一份「原因與改善方案.md」：1. 依實際情況說明原因 2. 具體改善方案 3. 需要老闆提供什麼。不要虛構沒有發生的事。`,
      acceptance: '交付「原因與改善方案.md」，原因要對得上任務紀錄',
    });
  });
  on('POST', '/api/agents/:id/warn', ({ id }, _, b) => store.warn(id, String(b.note || '')));

  // 交付物
  on('GET', '/api/deliverables', () => store.deliverables().map((d) => ({ ...d, task: (() => { const t = store.get(d.taskId); return t && { id: t.id, title: t.title, agentId: t.agentId, status: t.status, statusLabel: t.statusLabel }; })() })));

  // 會議
  on('GET', '/api/meetings', () => meetings.list());
  on('POST', '/api/meetings', (_, __, b) => meetings.create(b));
  on('GET', '/api/meetings/:id', ({ id }) => meetings.detail(Number(id)));
  on('POST', '/api/meetings/:id/cancel', ({ id }) => meetings.cancel(Number(id)));

  // 排程
  const listSchedules = () => db.prepare('SELECT * FROM schedules ORDER BY id DESC').all().map((r) => ({
    id: r.id, title: r.title, agentId: r.agent_id, instructions: r.instructions, acceptance: r.acceptance, kind: r.kind, everyMinutes: r.every_minutes,
    atTime: r.at_time, triggerAgentId: r.trigger_agent_id, enabled: Boolean(r.enabled), requiresApproval: Boolean(r.requires_approval),
    nextRunAt: r.next_run_at, lastRunAt: r.last_run_at, createdAt: r.created_at,
  }));
  on('GET', '/api/schedules', listSchedules);
  on('POST', '/api/schedules', (_, __, b) => {
    const title = String(b.title || '').trim();
    const agentId = String(b.agentId || '').trim();
    if (!title || !monitor.agentExists(agentId)) throw new HttpError(400, '請填寫排程名稱並選擇存在的員工');
    const nowMs = monitor.now();
    let next = null;
    let every = null;
    let atTime = null;
    let trigger = null;
    if (b.kind === 'interval') {
      every = Number(b.everyMinutes);
      if (!Number.isInteger(every) || every < 15 || every > 7 * 24 * 60) throw new HttpError(400, '間隔要在 15 分鐘到 7 天之間');
      next = nowMs + every * 60000;
    } else if (b.kind === 'daily') {
      atTime = String(b.atTime || '');
      next = nextDailyRun(atTime, nowMs);
      if (!next) throw new HttpError(400, '時間格式要是 HH:MM（台灣時間）');
    } else if (b.kind === 'on_delivered') {
      trigger = String(b.triggerAgentId || '');
      if (!monitor.agentExists(trigger)) throw new HttpError(400, '觸發的員工不存在');
    } else throw new HttpError(400, '排程類型只能是 interval、daily、on_delivered');
    const r = db.prepare(`INSERT INTO schedules (title, agent_id, instructions, acceptance, kind, every_minutes, at_time, trigger_agent_id, enabled, requires_approval, next_run_at, created_at)
      VALUES (?,?,?,?,?,?,?,?,1,?,?,?)`).run(title, agentId, String(b.instructions || ''), String(b.acceptance || ''), b.kind, every, atTime, trigger,
      // 排程產生的任務預設要老闆批准；只有老闆明確勾選「不用批准」才自動執行
      b.requiresApproval === false ? 0 : 1, next ? new Date(next).toISOString() : null, new Date(nowMs).toISOString());
    if (b.planMode === true) db.prepare('UPDATE schedules SET plan_mode = 1 WHERE id = ?').run(r.lastInsertRowid);
    store.bossAction('schedule', { agentId, note: `排程 #${r.lastInsertRowid}：${title}` });
    return listSchedules().find((s) => s.id === Number(r.lastInsertRowid));
  });
  on('POST', '/api/schedules/:id/toggle', ({ id }, _, b) => {
    const row = db.prepare('SELECT * FROM schedules WHERE id = ?').get(Number(id));
    if (!row) throw new HttpError(404, '找不到排程');
    const enabled = b.enabled === undefined ? !row.enabled : Boolean(b.enabled);
    let next = row.next_run_at;
    if (enabled && !row.enabled) {
      const nowMs = monitor.now();
      if (row.kind === 'interval') next = new Date(nowMs + row.every_minutes * 60000).toISOString();
      if (row.kind === 'daily') next = new Date(nextDailyRun(row.at_time, nowMs)).toISOString();
    }
    db.prepare('UPDATE schedules SET enabled = ?, next_run_at = ? WHERE id = ?').run(enabled ? 1 : 0, next, row.id);
    return listSchedules().find((s) => s.id === row.id);
  });
  on('POST', '/api/schedules/:id/delete', ({ id }) => {
    const r = db.prepare('DELETE FROM schedules WHERE id = ?').run(Number(id));
    if (!r.changes) throw new HttpError(404, '找不到排程');
    return { ok: true };
  });

  // 報告與績效
  on('GET', '/api/report', () => {
    const s = getSettings(db);
    const tasks = store.list({ limit: 5000 });
    const report = buildDailyReport({
      tasks, deliverables: store.deliverables(), runs: monitor.hooks.mergeIntoRuns(monitor.lastRuns),
      agents: monitor.snapshot.agents, meetings: meetings.list(), sinceIso: s.previousVisitAt, nowMs: monitor.now(),
    });
    // 營運秘書的接待報告（同一份資料，換成老闆進公司時看的格式）
    report.welcome = buildWelcome({ report, agents: monitor.snapshot.agents, tasks, budget: scheduler.budgetState(), nowMs: monitor.now() });
    return report;
  });
  on('POST', '/api/visit', () => {
    // 30 分鐘內重新整理頁面算同一次來訪，「上次來之後」的比較基準不會被洗掉
    const s = getSettings(db);
    const nowMs = monitor.now();
    const sameVisit = s.lastVisitAt && nowMs - Date.parse(s.lastVisitAt) < 30 * 60000;
    if (!sameVisit) setSetting(db, 'previousVisitAt', s.lastVisitAt);
    setSetting(db, 'lastVisitAt', new Date(nowMs).toISOString());
    return { previousVisitAt: sameVisit ? s.previousVisitAt : s.lastVisitAt };
  });
  on('GET', '/api/performance', (_, q) => {
    const period = q.get('period') || 'week';
    if (!['day', 'week', 'month'].includes(period)) throw new HttpError(400, 'period 只能是 day、week、month');
    return buildPerformance({ tasks: store.list({ limit: 5000 }), runs: monitor.hooks.mergeIntoRuns(monitor.lastRuns), agents: monitor.snapshot.agents, period, nowMs: monitor.now() });
  });

  // 通知
  on('GET', '/api/notifications', (_, q) => store.notifications({ unreadOnly: q.get('unread') === '1' }));
  on('POST', '/api/notifications/read', (_, __, b) => { if (!b.all && b.ids !== undefined && !Array.isArray(b.ids)) throw new HttpError(400, 'ids 必須是陣列');
    store.markRead(b.all ? 'all' : (b.ids || []).map(Number).filter(Number.isInteger)); monitor.rebuild(); return { ok: true }; });

  // 設定、預算、緊急停止
  on('GET', '/api/settings', () => ({ settings: getSettings(db), budget: scheduler.budgetState(), executorAvailable: scheduler.executorAvailable }));
  on('POST', '/api/settings', (_, __, b) => {
    const rules = Object.assign(Object.create(null), {
      dailyBudgetUsd: (v) => Number.isFinite(v) && v >= 0 && v <= 1000,
      taskBudgetUsd: (v) => Number.isFinite(v) && v >= 0.1 && v <= 100,
      concurrency: (v) => Number.isInteger(v) && v >= 1 && v <= 8,
      executorEnabled: (v) => typeof v === 'boolean',
      autoApproveSystemTasks: (v) => typeof v === 'boolean',
      taskTimeoutMin: (v) => Number.isInteger(v) && v >= 1 && v <= 180,
    });
    for (const [k, v] of Object.entries(b)) {
      if (!Object.hasOwn(rules, k)) throw new HttpError(400, `不能修改的設定：${String(k).slice(0, 40)}`);
      if (!rules[k](v)) throw new HttpError(400, `設定值不合法：${k}`);
    }
    for (const [k, v] of Object.entries(b)) setSetting(db, k, v);
    store.bossAction('settings', { note: JSON.stringify(b) });
    monitor.rebuild();
    return { settings: getSettings(db), budget: scheduler.budgetState() };
  });
  on('POST', '/api/emergency-stop', (_, __, b) => {
    scheduler.emergencyStop(b.on !== false);
    monitor.rebuild();
    return { emergencyStop: getSettings(db).emergencyStop };
  });

  const server = http.createServer(async (req, res) => {
    // 防 DNS rebinding：只接受白名單內的 Host。
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (!allowed.has(host)) return sendJson(res, 403, { error: '不允許的 Host' });
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return sendJson(res, 400, { error: '網址格式錯誤' }); }
    // 防止被其他網站用 iframe 包起來誘導點擊
    res.setHeader('x-frame-options', 'DENY');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cross-origin-opener-policy', 'same-origin');
    if (!url.pathname.startsWith('/api/deliverables/')) res.setHeader('content-security-policy', "frame-ancestors 'none'; base-uri 'none'; form-action 'self'");

    // 有設定通行碼（AGENCY_TOKEN）時，每個請求都要帶通行碼
    if (token) {
      if (req.method === 'GET' && url.searchParams.get('token') === token && !url.pathname.startsWith('/api/')) {
        res.writeHead(302, { location: '/', 'set-cookie': `agency_token=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/` });
        return res.end();
      }
      if (!hasToken(req)) return sendJson(res, 401, { error: '需要通行碼：請用終端機顯示的網址開啟' });
    }

    try {
      if (url.pathname === '/api/stream' && req.method === 'GET') {
        if (clients.size >= 20) throw new HttpError(503, '即時連線太多，請關掉多餘的分頁');
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
        res.write('retry: 3000\n\n');
        if (monitor.snapshot) res.write(`event: snapshot\ndata: ${JSON.stringify(monitor.snapshot)}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(': ping\n\n'), 20000);
        req.on('close', () => { clearInterval(ping); clients.delete(res); });
        return;
      }

      const delivMatch = /^\/api\/deliverables\/(\d+)\/file$/.exec(url.pathname);
      if (delivMatch && req.method === 'GET') {
        const f = store.readDeliverable(delivMatch[1]);
        const ext = path.extname(f.name).toLowerCase();
        // 一律以純文字或下載方式回傳，避免交付物裡的 HTML 在本站執行
        const type = ['.png'].includes(ext) ? MIME[ext] : 'text/plain; charset=utf-8';
        res.writeHead(200, {
          'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
          'content-security-policy': "default-src 'none'", 'x-deliverable-modified': f.modified ? '1' : '0',
        });
        return res.end(f.buf);
      }

      if (url.pathname.startsWith('/api/')) {
        if (req.method === 'POST') {
          // 防跨站請求：必須帶自訂標頭（瀏覽器跨站送不出來），Origin 也要是本站
          if (req.headers['x-agency-request'] !== '1') throw new HttpError(403, '缺少 X-Agency-Request 標頭');
          // 有 Origin 時必須和本站完全相同（協定、主機、埠號）
          const origin = req.headers.origin;
          if (origin) {
            let oh = '';
            try { const o = new URL(origin); oh = o.protocol === 'http:' ? o.host.toLowerCase() : ''; } catch { /* 無效 */ }
            if (oh !== String(req.headers.host || '').toLowerCase()) throw new HttpError(403, '不允許的來源');
          }
        } else if (req.method !== 'GET') throw new HttpError(405, '不支援的方法');
        if (!monitor.snapshot) throw new HttpError(503, '系統啟動中');
        for (const r of routes) {
          if (r.method !== req.method) continue;
          const m = r.re.exec(url.pathname);
          if (!m) continue;
          const params = {};
          for (const [k, v] of Object.entries(m.groups || {})) {
            try { params[k] = decodeURIComponent(v); } catch { throw new HttpError(400, '網址編碼錯誤'); }
          }
          const body = req.method === 'POST' ? await readBody(req) : {};
          if (req.method === 'POST' && (typeof body !== 'object' || body === null || Array.isArray(body))) throw new HttpError(400, '資料格式錯誤');
          const out = await r.handler(params, url.searchParams, body);
          return sendJson(res, req.method === 'POST' && /^\/api\/(tasks|meetings|schedules)$/.test(url.pathname) ? 201 : 200, out);
        }
        throw new HttpError(404, '找不到這個 API');
      }

      if (req.method !== 'GET') return sendJson(res, 405, { error: '不支援的方法' });
      for (const [prefix, dir] of Object.entries(VENDOR)) {
        if (url.pathname.startsWith(prefix)) {
          const file = path.normalize(path.join(dir, url.pathname.slice(prefix.length)));
          if (!file.startsWith(dir + path.sep)) return sendJson(res, 403, { error: 'forbidden' });
          return serveFile(res, file);
        }
      }
      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      const file = path.normalize(path.join(WEB_DIR, rel));
      if (!file.startsWith(WEB_DIR + path.sep)) return sendJson(res, 403, { error: 'forbidden' });
      return serveFile(res, file);
    } catch (err) {
      if (err instanceof HttpError) return sendJson(res, err.status, { error: err.message });
      console.error('[API 錯誤]', err);
      return sendJson(res, 500, { error: '伺服器內部錯誤' });
    }
  });

  server.on('close', () => { for (const c of clients) c.end(); clients.clear(); });
  return server;
}

export { DEFAULT_SETTINGS };
