// Claude 介接整合測試：真的啟動 MCP 連接器、Hook 轉送程式、開工檢查程式，連到測試用後端（假執行器，不花錢）。
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Monitor } from '../server/monitor.js';
import { createApp } from '../server/app.js';
import { tmpDir, writeAgents } from './helpers.js';
import { FakeExecutor } from './fake-executor.js';

const ROOT = path.resolve(import.meta.dirname, '..');
let monitor, server, base, executor;

before(async () => {
  const root = tmpDir('claude-int-');
  writeAgents(path.join(root, 'agents'));
  fs.mkdirSync(path.join(root, 'projects'), { recursive: true });
  executor = new FakeExecutor();
  executor.manual = true;
  monitor = new Monitor({
    agentsDir: path.join(root, 'agents'), projectsDir: path.join(root, 'projects'), dbPath: path.join(root, 'office.db'),
    workspacesDir: path.join(root, 'ws'), scanIntervalMs: 60000, staleAfterMs: 15 * 60 * 1000, timeZone: 'Asia/Taipei', tickMs: 100,
  }, { executor });
  monitor.start();
  server = createApp(monitor);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => { server.close(); monitor.stop(); });

const env = () => ({ ...process.env, AGENCY_URL: base, AGENCY_AUTOSTART: '0' });

function runScript(file, input) {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'integrations', 'claude', file)], { env: env() });
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('close', (code) => resolve({ code, out }));
    p.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

class McpClient {
  constructor() {
    this.p = spawn(process.execPath, [path.join(ROOT, 'integrations', 'claude', 'mcp-server.mjs')], { env: env() });
    this.buf = '';
    this.waiting = new Map();
    this.n = 0;
    this.p.stdout.on('data', (d) => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        const msg = JSON.parse(line);
        const w = this.waiting.get(msg.id);
        if (w) { this.waiting.delete(msg.id); w(msg); }
      }
    });
  }
  req(method, params) {
    const id = ++this.n;
    return new Promise((r) => { this.waiting.set(id, r); this.p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
  }
  call(name, args = {}) { return this.req('tools/call', { name, arguments: args }).then((m) => m.result); }
  close() { this.p.stdin.end(); }
}

test('MCP 連接器：握手、16 個工具、辦公室介面資源、指派任務一律先等批准', async () => {
  const c = new McpClient();
  try {
    const init = await c.req('initialize', { protocolVersion: '2025-06-18', capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } }, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.result.serverInfo.name, 'agency-office');
    const tools = (await c.req('tools/list', {})).result.tools;
    const names = tools.map((t) => t.name);
    for (const n of ['open_office', 'list_agents', 'get_agent_status', 'assign_task', 'get_task_progress', 'get_daily_briefing', 'get_deliverables', 'inspect_agent', 'request_report', 'call_meeting', 'pause_task', 'resume_task', 'approve_task', 'review_deliverable', 'get_usage_cost', 'emergency_stop']) assert.ok(names.includes(n), n);
    const open = tools.find((t) => t.name === 'open_office');
    assert.equal(open._meta.ui.resourceUri, 'ui://agency-office/office.html');
    const res = (await c.req('resources/read', { uri: 'ui://agency-office/office.html' })).result.contents[0];
    assert.equal(res.mimeType, 'text/html;profile=mcp-app');
    assert.match(res.text, /<html|<!doctype/i);

    const o = await c.call('open_office');
    assert.match(o.content[0].text, /老闆，歡迎回到公司。以下是您離開期間的工作報告。/);
    assert.match(o.content[0].text, /今日最重要的三項決策/);

    const a = await c.call('assign_task', { agent: 'Frontend Developer', title: '從 Claude 指派的首頁' });
    assert.equal(a.structuredContent.status, 'pending_approval', '從 Claude 建立的任務要先批准');
    const id = a.structuredContent.id;
    const ap = await c.call('approve_task', { task_id: id });
    assert.ok(!ap.isError, ap.content[0].text);
    // 批准後排程器派工，員工開始執行
    await new Promise((r) => setTimeout(r, 400));
    const st = await c.call('get_agent_status', { agent: 'Frontend Developer' });
    assert.match(st.content[0].text, /執行中/);
    executor.complete(id);
    await new Promise((r) => setTimeout(r, 300));
    const prog = await c.call('get_task_progress', { task_id: id });
    assert.equal(prog.structuredContent.status, 'review');
    assert.ok(prog.structuredContent.deliverables.length >= 1, '完成後可查看實際成果檔案');
    const files = await c.call('get_deliverables', { task_id: id });
    const did = files.structuredContent.deliverables[0].id;
    const content = await c.call('get_deliverables', { deliverable_id: did });
    assert.match(content.content[0].text, /測試成果/);
    const rep = await c.call('request_report', { agent: 'Frontend Developer', question: 'today' });
    assert.match(rep.content[0].text, new RegExp(`#${id}`));
    const rv = await c.call('review_deliverable', { task_id: id, verdict: 'accept' });
    assert.equal(rv.structuredContent.status, 'accepted');

    const meet = await c.call('call_meeting', { title: '測試會議', topic: '討論', participants: ['Frontend Developer', 'Content Creator'] });
    assert.equal(meet.structuredContent.needsConfirm, true, '沒有 confirm 時只回傳費用預估，不開會');
    assert.equal((await (await fetch(`${base}/api/meetings`)).json()).length, 0);

    const cost = await c.call('get_usage_cost');
    assert.match(cost.content[0].text, /今日花費/);
    const stop = await c.call('emergency_stop', { on: true });
    assert.ok(!stop.isError);
    assert.equal((await (await fetch(`${base}/api/settings`)).json()).settings.emergencyStop, true);
    await c.call('emergency_stop', { on: false });
    const bad = await c.call('get_agent_status', { agent: '不存在的人' });
    assert.equal(bad.isError, true);
  } finally { c.close(); }
});

test('Hook 轉送：子代理事件即時更新員工狀態；後端沒開也不會擋住 Claude', async () => {
  const sid = 'hook-sess';
  let r = await runScript('hook-forward.mjs', { hook_event_name: 'SubagentStart', session_id: sid, agent_id: 'x1', agent_type: 'Content Creator', cwd: '/tmp' });
  assert.equal(r.code, 0);
  assert.equal(r.out, '', 'Hook 不輸出任何東西，不影響對話');
  r = await runScript('hook-forward.mjs', { hook_event_name: 'PreToolUse', session_id: sid, agent_id: 'x1', agent_type: 'Content Creator', tool_name: 'Write', tool_input: { file_path: '/tmp/a.md', content: 'x'.repeat(100000) } });
  monitor.rebuild();
  const cc = monitor.snapshot.agents.find((a) => a.id === 'Content Creator');
  assert.equal(cc.status, 'working');
  assert.equal(cc.activity.id, 'coding');
  const inst = await (await fetch(`${base}/api/instances`)).json();
  assert.ok(inst.instances.some((i) => i.agentId === 'x1' && i.status === 'running'));
  // 格式錯誤、後端沒開：都安靜結束
  assert.equal((await runScript('hook-forward.mjs', 'not json')).code, 0);
  const p = spawn(process.execPath, [path.join(ROOT, 'integrations', 'claude', 'hook-forward.mjs')], { env: { ...process.env, AGENCY_URL: 'http://127.0.0.1:9', AGENCY_AUTOSTART: '0' } });
  p.stdin.end(JSON.stringify({ hook_event_name: 'Stop', session_id: 's' }));
  const code = await new Promise((res) => p.on('close', res));
  assert.equal(code, 0);
});

test('開工檢查（SessionStart）：輸出營運簡報與辦公室入口給 Claude', async () => {
  const r = await runScript('session-start.mjs', { hook_event_name: 'SessionStart', session_id: 'ss-1', source: 'startup', cwd: '/tmp' });
  assert.equal(r.code, 0);
  const j = JSON.parse(r.out);
  assert.equal(j.hookSpecificOutput.hookEventName, 'SessionStart');
  const ctx = j.hookSpecificOutput.additionalContext;
  assert.match(ctx, /後端：正常｜資料庫：正常/);
  assert.match(ctx, /老闆，歡迎回到公司/);
  assert.match(ctx, new RegExp(`辦公室入口：${base.replace(/[.]/g, '\\.')}`));
  const inst = await (await fetch(`${base}/api/instances`)).json();
  assert.ok(inst.instances.some((i) => i.sessionId === 'ss-1' && i.kind === 'main'), '工作階段開始被記錄');
});
