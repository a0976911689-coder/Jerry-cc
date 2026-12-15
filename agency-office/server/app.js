// HTTP 伺服器：REST API + SSE 即時推送 + 靜態前端。不依賴第三方套件。
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { APP_ROOT } from './config.js';

const WEB_DIR = path.join(APP_ROOT, 'web');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json; charset=utf-8' };

function sendJson(res, code, body) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export function createApp(monitor, { allowedHosts = ['localhost', '127.0.0.1', '[::1]'] } = {}) {
  const allowed = new Set(allowedHosts.map((h) => h.toLowerCase()));
  const clients = new Set();

  monitor.on('snapshot', (snap, events) => {
    const payload = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`;
    for (const c of clients) c.write(payload);
    if (events && events.length) {
      const evPayload = `event: changes\ndata: ${JSON.stringify(events)}\n\n`;
      for (const c of clients) c.write(evPayload);
    }
  });

  const server = http.createServer((req, res) => {
    // 防 DNS rebinding：只接受白名單內的 Host。
    const host = String(req.headers.host || '').toLowerCase().replace(/:\d+$/, '');
    if (!allowed.has(host)) return sendJson(res, 403, { error: '不允許的 Host' });
    let url;
    try { url = new URL(req.url, 'http://localhost'); } catch { return sendJson(res, 400, { error: '網址格式錯誤' }); }
    const snap = monitor.snapshot;

    if (req.method !== 'GET') return sendJson(res, 405, { error: '只支援讀取（Phase 1 為唯讀監控）' });

    if (url.pathname === '/api/health') return sendJson(res, 200, { ok: true, generatedAt: snap && snap.generatedAt });
    if (url.pathname === '/api/snapshot') return sendJson(res, 200, snap);
    if (url.pathname === '/api/summary') return sendJson(res, 200, snap && { generatedAt: snap.generatedAt, today: snap.today, summary: snap.summary });
    if (url.pathname === '/api/agents') return sendJson(res, 200, snap && snap.agents);
    if (url.pathname.startsWith('/api/agents/')) {
      let id;
      try { id = decodeURIComponent(url.pathname.slice('/api/agents/'.length)); } catch { return sendJson(res, 400, { error: '網址編碼錯誤' }); }
      const agent = snap && snap.agents.find((a) => a.id === id);
      if (!agent) return sendJson(res, 404, { error: `找不到員工：${id}` });
      const runs = snap.runs.filter((r) => r.agentType === id);
      return sendJson(res, 200, { ...agent, runs });
    }
    if (url.pathname === '/api/runs') return sendJson(res, 200, snap && snap.runs);
    if (url.pathname === '/api/events') return sendJson(res, 200, snap && snap.events);
    if (url.pathname === '/api/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write('retry: 3000\n\n');
      if (snap) res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
      clients.add(res);
      const ping = setInterval(() => res.write(': ping\n\n'), 20000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); });
      return;
    }

    // 靜態檔案
    let rel = url.pathname === '/' ? '/index.html' : url.pathname;
    const file = path.normalize(path.join(WEB_DIR, rel));
    if (!file.startsWith(WEB_DIR + path.sep)) return sendJson(res, 403, { error: 'forbidden' });
    fs.readFile(file, (err, buf) => {
      if (err) return sendJson(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
      res.end(buf);
    });
  });

  server.on('close', () => { for (const c of clients) c.end(); clients.clear(); });
  return server;
}
