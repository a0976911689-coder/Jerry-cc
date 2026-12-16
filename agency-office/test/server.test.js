import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Monitor } from '../server/monitor.js';
import { createApp } from '../server/app.js';
import { countRows } from '../server/db.js';
import { tmpDir, writeAgents, writeProjects, use, NOW } from './helpers.js';

const root = tmpDir();
writeAgents(path.join(root, 'agents'));
const proj = writeProjects(path.join(root, 'projects'));
let clock = NOW;
const monitor = new Monitor({
  agentsDir: path.join(root, 'agents'), projectsDir: path.join(root, 'projects'), dbPath: path.join(root, 'office.db'),
  scanIntervalMs: 60000, staleAfterMs: 15 * 60 * 1000, timeZone: 'Asia/Taipei',
}, { now: () => clock });
monitor.scan();
const server = createApp(monitor);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;
after(() => { server.close(); monitor.stop(); });

test('API：總覽與員工詳情', async () => {
  const s = await (await fetch(base + '/api/summary')).json();
  assert.equal(s.summary.working, 1);
  const a = await (await fetch(base + '/api/agents/' + encodeURIComponent('Frontend Developer'))).json();
  assert.equal(a.status, 'error');
  assert.equal(a.runs.length, 2);
  const miss = await fetch(base + '/api/agents/nobody');
  assert.equal(miss.status, 404);
});

test('API：寫入需要 X-Agency-Request 標頭（防跨站），不支援的方法回 405', async () => {
  const r = await fetch(base + '/api/agents', { method: 'POST' });
  assert.equal(r.status, 403);
  const d = await fetch(base + '/api/agents', { method: 'DELETE' });
  assert.equal(d.status, 405);
});

test('錯誤編碼回 400、不當機；陌生 Host 回 403', async () => {
  const r = await fetch(base + '/api/agents/%E0');
  assert.equal(r.status, 400);
  const ok = await fetch(base + '/api/health');
  assert.equal(ok.status, 200, '服務仍然活著');
  const http = await import('node:http');
  const code = await new Promise((resolve) => {
    http.get({ host: '127.0.0.1', port: server.address().port, path: '/api/summary', headers: { host: 'evil.example.com' } }, (res) => { res.resume(); resolve(res.statusCode); });
  });
  assert.equal(code, 403);
});

test('靜態檔與路徑穿越防護', async () => {
  const r = await fetch(base + '/');
  assert.equal(r.status, 200);
  assert.match(await r.text(), /AI Agency Office/);
  const bad = await fetch(base + '/..%2f..%2fpackage.json');
  assert.ok([403, 404].includes(bad.status));
});

test('持久化：每次狀態變化寫一筆事件，重掃不重複', () => {
  const before = countRows(monitor.db, 'events');
  assert.equal(before, 5);
  monitor.scan();
  assert.equal(countRows(monitor.db, 'events'), 5, '狀態沒變不該新增事件');
  assert.equal(countRows(monitor.db, 'scans'), 1, '沒有變化的掃描不重複記錄');
});

test('即時同步：新任務出現時，SSE 推送新的快照', async () => {
  const ctrl = new AbortController();
  const res = await fetch(base + '/api/stream', { signal: ctrl.signal });
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const readUntil = async (pred) => {
    while (!pred(buf)) { const { value, done } = await reader.read(); if (done) break; buf += dec.decode(value); }
  };
  await readUntil((b) => b.includes('event: snapshot'));
  buf = '';
  fs.appendFileSync(path.join(proj, 's1.jsonl'), use('t9', 'Frontend Developer', '新任務', new Date(clock).toISOString()));
  monitor.scan();
  await readUntil((b) => b.includes('event: changes'));
  assert.match(buf, /"toolUseId":"t9"/);
  const snap = JSON.parse(/event: snapshot\ndata: (.*)\n/.exec(buf)[1]);
  assert.equal(snap.agents.find((a) => a.id === 'Frontend Developer').status, 'working');
  ctrl.abort();
});
