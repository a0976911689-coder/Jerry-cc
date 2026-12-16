// 任務、調度、預算、緊急停止、會議、排程、報告、績效：全部用假執行器測，不花任何錢。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Monitor } from '../server/monitor.js';
import { createApp } from '../server/app.js';
import { setSetting, getSettings } from '../server/db.js';
import { parsePlan } from '../server/meetings.js';
import { nextDailyRun } from '../server/scheduler.js';
import { buildPerformance } from '../server/report.js';
import { tmpDir, writeAgents, NOW } from './helpers.js';
import { FakeExecutor } from './fake-executor.js';

const monitor_events = (store, id) => store.db.prepare('SELECT type, message FROM task_events WHERE task_id = ?').all(id);
const sleep = (ms = 15) => new Promise((r) => setTimeout(r, ms));
const monitors = [];

function setup(behavior) {
  const root = tmpDir('wf-');
  writeAgents(path.join(root, 'agents'));
  fs.mkdirSync(path.join(root, 'projects'), { recursive: true });
  const clock = { t: NOW };
  const executor = new FakeExecutor(behavior);
  const monitor = new Monitor({
    agentsDir: path.join(root, 'agents'), projectsDir: path.join(root, 'projects'), dbPath: path.join(root, 'office.db'),
    workspacesDir: path.join(root, 'ws'), scanIntervalMs: 60000, staleAfterMs: 15 * 60 * 1000, timeZone: 'Asia/Taipei',
  }, { now: () => clock.t, executor });
  monitor.scan();
  monitors.push(monitor);
  const tick = async () => { await monitor.scheduler.tick(); await sleep(); };
  return { root, clock, executor, monitor, store: monitor.store, scheduler: monitor.scheduler, tick };
}
after(() => { for (const m of monitors) { try { m.stop(); } catch { /* 已關 */ } } });

test('老闆派工 → 執行 → 有檔案才算交付 → 驗收', async () => {
  const { store, tick, executor, monitor } = setup();
  const t = store.create({ title: '做首頁', agentId: 'Frontend Developer', instructions: '寫 index.html' });
  assert.equal(t.status, 'queued', '老闆派的任務不用等批准');
  await tick();
  const done = store.get(t.id);
  assert.equal(done.status, 'review');
  assert.equal(executor.calls.length, 1);
  assert.equal(done.costUsd, 0.1);
  const files = store.deliverables(t.id).map((d) => d.path).sort();
  assert.deepEqual(files, ['員工回報.md', '成果.md']);
  // 檔案內容可讀，且偵測得到事後被改動
  const d = store.deliverables(t.id).find((x) => x.path === '成果.md');
  assert.equal(store.readDeliverable(d.id).modified, false);
  fs.writeFileSync(path.join(store.workspaceFor(t.id), '成果.md'), '被改過');
  assert.equal(store.readDeliverable(d.id).modified, true);
  store.review(t.id, 'accept', '很好');
  assert.equal(store.get(t.id).status, 'accepted');
  monitor.rebuild();
  assert.equal(monitor.snapshot.summary.deliveredToday >= 1, true);
});

test('只回文字、沒有成果檔案：不算完成，重試後失敗', async () => {
  const { store, tick, clock } = setup(() => ({ files: {}, ok: true, resultText: '我做完了！' }));
  const t = store.create({ title: '空口說白話', agentId: 'Content Creator' });
  await tick();
  let x = store.get(t.id);
  assert.equal(x.status, 'queued', '第一次失敗後排回重試');
  assert.match(x.lastError, /沒有產生或修改任何成果檔案/);
  await tick();
  assert.equal(store.get(t.id).status, 'queued', '還沒到重試時間，不會馬上再跑');
  clock.t += 61000;
  await tick();
  x = store.get(t.id);
  assert.equal(x.status, 'failed');
  assert.equal(x.attempts, 2);
});

test('驗收不通過：附上意見重新排隊，計入重工', async () => {
  const { store, tick, executor } = setup();
  const t = store.create({ title: '寫文案', agentId: 'Content Creator' });
  await tick();
  assert.throws(() => store.review(t.id, 'reject', ''), /請寫下要修改的地方/);
  store.review(t.id, 'reject', '語氣太硬');
  const x = store.get(t.id);
  assert.equal(x.status, 'queued');
  assert.equal(x.reworkCount, 1);
  assert.match(x.instructions, /語氣太硬/);
  await tick();
  assert.equal(store.get(t.id).status, 'review');
  assert.match(executor.calls[1].task.instructions, /老闆驗收意見/);
});

test('系統任務需要批准；依賴未完成時等待；前置失敗時連帶失敗', async () => {
  const { store, tick } = setup((task) => (task.title === '會失敗' ? { files: {}, ok: false, error: '爆了' } : undefined));
  const sys = store.create({ title: '系統排的', agentId: 'Content Creator', source: 'system' });
  assert.equal(sys.status, 'pending_approval');
  await tick();
  assert.equal(store.get(sys.id).status, 'pending_approval', '沒批准不會執行');
  store.approve(sys.id);
  const a = store.create({ title: '先做', agentId: 'Frontend Developer' });
  const b = store.create({ title: '後做', agentId: 'Content Creator', dependsOn: [a.id] });
  assert.equal(b.status, 'blocked');
  await tick();
  assert.equal(store.get(a.id).status, 'review');
  // sys 與 b 都是 Content Creator，一次只做一件，所以 b 可能等下一輪
  await tick();
  await tick();
  assert.equal(store.get(b.id).status, 'review');
  const f = store.create({ title: '會失敗', agentId: 'Frontend Developer', maxAttempts: 1 });
  const g = store.create({ title: '靠失敗的', agentId: 'Content Creator', dependsOn: [f.id] });
  await tick();
  assert.equal(store.get(f.id).status, 'failed');
  assert.equal(store.get(g.id).status, 'failed');
  assert.match(store.get(g.id).lastError, /依賴的任務/);
});

test('預算：每日上限用完就停止派發並通知；並行數限制', async () => {
  const { store, tick, monitor, executor } = setup(() => ({ files: { 'a.md': 'x' }, costUsd: 0.6 }));
  setSetting(monitor.db, 'dailyBudgetUsd', 1);
  setSetting(monitor.db, 'taskBudgetUsd', 0.5);
  const ids = [1, 2, 3].map((i) => store.create({ title: `任務${i}`, agentId: i === 2 ? 'Content Creator' : 'Frontend Developer' }).id);
  await tick();
  await tick();
  await tick();
  const delivered = ids.filter((id) => store.get(id).status === 'review').length;
  assert.equal(delivered, 2, '花到 1.2 美元後就不再派');
  assert.equal(store.get(ids[2]).status, 'queued');
  assert.ok(executor.calls.every((c) => c.opts.budgetUsd <= 0.5), '每個任務都有預算上限');
  assert.ok(store.notifications().some((n) => /預算已用完/.test(n.title)));
});

test('緊急停止：中止執行中的任務，解除前不派發', async () => {
  const { store, scheduler, executor, tick } = setup();
  executor.manual = true;
  const t = store.create({ title: '長任務', agentId: 'Frontend Developer' });
  await tick();
  assert.equal(store.get(t.id).status, 'running');
  const reserved = executor.calls[0].opts.budgetUsd;
  scheduler.emergencyStop(true);
  await sleep();
  assert.equal(store.get(t.id).status, 'paused');
  // 被中止拿不到實際花費：保守以預算上限計入，並在紀錄寫明是估計值
  assert.equal(store.get(t.id).costUsd, reserved);
  assert.ok(scheduler.budgetState().spentTodayUsd >= reserved);
  assert.ok(monitor_events(store, t.id).some((e) => e.type === 'cost_estimate' && /估計值/.test(e.message)));
  const t2 = store.create({ title: '新任務', agentId: 'Content Creator' });
  await tick();
  assert.equal(store.get(t2.id).status, 'queued', '緊急停止時不派發');
  scheduler.emergencyStop(false);
  executor.manual = false;
  await tick();
  assert.equal(store.get(t2.id).status, 'review');
  assert.equal(store.get(t.id).status, 'paused', '被中止的任務要老闆手動繼續');
  store.resume(t.id);
  await tick();
  assert.equal(store.get(t.id).status, 'review');
});

test('伺服器重啟：中斷的執行中任務會重新排隊', () => {
  const { store, scheduler } = setup();
  const t = store.create({ title: '被中斷', agentId: 'Frontend Developer' });
  store.setStatus(t.id, 'running', { attempts: 1 });
  scheduler.recover();
  assert.equal(store.get(t.id).status, 'queued');
});

test('自動會議：觀點 → 交叉檢查 → 裁決 → 建立需批准的任務', async () => {
  const { store, tick, monitor } = setup((task) => {
    if (task.meetingPhase === 1) return { files: { '觀點.md': `${task.agentId} 的觀點` } };
    if (task.meetingPhase === 2) return { files: { '交叉檢查.md': '檢查' } };
    if (task.meetingPhase === 3) {
      return { files: { '決策紀錄.md': '採用方案 A', 'plan.json': JSON.stringify({ tasks: [
        { agent: 'Frontend Developer', title: '實作 A', deadlineHours: 24, priority: 1 },
        { agent: 'Content Creator', title: '寫說明', dependsOn: [0] },
        { agent: '不存在的人', title: '幽靈任務' },
      ] }) } };
    }
    return undefined;
  });
  const m = monitor.meetings.create({ title: '新功能', topic: '要不要做 A', participants: ['Frontend Developer', 'Content Creator'], directorId: 'Plan' });
  assert.equal(m.tasks.length, 2);
  for (let i = 0; i < 8; i++) await tick();
  const done = monitor.meetings.detail(m.id);
  assert.equal(done.status, 'done', done.error || '');
  assert.equal(done.decision, '採用方案 A');
  assert.equal(done.plan.createdTaskIds.length, 2);
  assert.equal(done.plan.skipped.length, 1, '不存在的員工被略過');
  const created = done.plan.createdTaskIds.map((id) => store.get(id));
  assert.ok(created.every((t) => t.status === 'pending_approval'), '會議產生的任務要老闆批准');
  assert.ok(created[0].dueAt);
  // 交叉檢查任務拿得到第一階段的資料夾
  const phase2 = store.list({ meetingId: m.id }).filter((t) => t.meetingPhase === 2);
  assert.equal(phase2.length, 2);
});

test('會議：技術總監沒交 plan.json → 會議失敗並通知，不假裝完成', async () => {
  const { tick, monitor } = setup((task) => ({ files: { [task.meetingPhase === 3 ? '決策紀錄.md' : 'x.md']: 'x' } }));
  const m = monitor.meetings.create({ title: '缺件', topic: 't', participants: ['Frontend Developer', 'Content Creator'], directorId: 'Plan' });
  for (let i = 0; i < 8; i++) await tick();
  const d = monitor.meetings.detail(m.id);
  assert.equal(d.status, 'failed');
  assert.match(d.error, /plan\.json/);
});

test('parsePlan 驗證', () => {
  const exists = (id) => id === 'A';
  assert.equal(parsePlan('不是json', exists).ok, false);
  assert.equal(parsePlan('{"tasks":[]}', exists).ok, false);
  const p = parsePlan(JSON.stringify([{ agent: 'A', title: 't', dependsOn: [5, 0], priority: 9 }]), exists);
  assert.equal(p.ok, true);
  assert.deepEqual(p.tasks[0].dependsOnIndex, [], '只能依賴前面的任務');
  assert.equal(p.tasks[0].priority, 2);
});

test('排程：每日時間計算（台灣時間）與排程觸發、交付後接續觸發', async () => {
  // 台灣 12:00 時，09:00 的下一次是明天 09:00（UTC 01:00）
  assert.equal(new Date(nextDailyRun('09:00', NOW)).toISOString(), '2026-12-16T01:00:00.000Z');
  assert.equal(new Date(nextDailyRun('13:30', NOW)).toISOString(), '2026-12-15T05:30:00.000Z');
  assert.equal(nextDailyRun('25:00', NOW), null);
  const { store, tick, clock, monitor } = setup();
  const db = monitor.db;
  db.prepare(`INSERT INTO schedules (title, agent_id, instructions, acceptance, kind, every_minutes, enabled, requires_approval, next_run_at, created_at)
    VALUES ('每小時巡檢','Frontend Developer','','', 'interval', 60, 1, 0, ?, ?)`).run(new Date(NOW + 1000).toISOString(), new Date(NOW).toISOString());
  db.prepare(`INSERT INTO schedules (title, agent_id, instructions, acceptance, kind, trigger_agent_id, enabled, requires_approval, created_at)
    VALUES ('接手寫說明','Content Creator','寫說明','', 'on_delivered', 'Frontend Developer', 1, 1, ?)`).run(new Date(NOW).toISOString());
  await tick();
  assert.equal(store.list().length, 0, '還沒到時間');
  clock.t += 2000;
  await tick();
  const patrol = store.list().find((t) => t.title === '每小時巡檢');
  assert.ok(patrol);
  await tick();
  const follow = store.list().find((t) => /接手寫說明/.test(t.title));
  assert.ok(follow, '前一個任務交付後自動觸發下一個');
  assert.equal(follow.status, 'pending_approval', '排程設定需要批准');
  clock.t += 2000;
  await tick();
  assert.equal(store.list().filter((t) => t.title === '每小時巡檢').length, 1, '一小時內不重複');
});

test('績效：沒有任務的員工標「尚未評估」，不因此扣分', async () => {
  const { store, tick, monitor } = setup();
  const t = store.create({ title: '做事', agentId: 'Frontend Developer', dueAt: new Date(NOW + 3600e3).toISOString() });
  await tick();
  store.review(t.id, 'accept');
  monitor.rebuild();
  const p = buildPerformance({ tasks: store.list(), runs: [], agents: monitor.snapshot.agents, period: 'week', nowMs: NOW });
  const fe = p.rows.find((a) => a.agentId === 'Frontend Developer');
  const cc = p.rows.find((a) => a.agentId === 'Content Creator');
  assert.equal(fe.completionRate, 100);
  assert.equal(fe.onTimeRate, 100);
  assert.equal(fe.acceptanceRate, 100);
  assert.equal(cc, undefined, '沒有任務的員工不進排名');
  assert.equal(p.notEvaluated, monitor.snapshot.agents.length - 1);
});

test('API：派工、操作、設定驗證、緊急停止、報告、績效、交付物下載', async () => {
  const { monitor, tick } = setup();
  const server = createApp(monitor);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (p, body = {}, headers = { 'x-agency-request': '1' }) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });
  try {
    assert.equal((await post('/api/tasks', { title: 'x', agentId: 'Frontend Developer' }, {})).status, 403, '沒有標頭被拒');
    assert.equal((await post('/api/tasks', { title: 'x', agentId: 'Frontend Developer' }, { 'x-agency-request': '1', origin: 'http://evil.com' })).status, 403, '跨站來源被拒');
    assert.equal((await post('/api/tasks', { title: '', agentId: 'Frontend Developer' })).status, 400);
    assert.equal((await post('/api/tasks', { title: 'x', agentId: '沒這人' })).status, 400);
    const bad = await fetch(base + '/api/tasks', { method: 'POST', headers: { 'x-agency-request': '1' }, body: '{壞掉' });
    assert.equal(bad.status, 400);
    const big = await fetch(base + '/api/tasks', { method: 'POST', headers: { 'x-agency-request': '1' }, body: 'x'.repeat(70000) });
    assert.equal(big.status, 413);
    const r = await post('/api/tasks', { title: 'API 派工', agentId: 'Frontend Developer', priority: 1 });
    assert.equal(r.status, 201);
    const task = await r.json();
    assert.equal((await post(`/api/tasks/${task.id}/priority`, { priority: 3 })).status, 200);
    assert.equal((await post(`/api/tasks/${task.id}/approve`)).status, 409, '老闆任務不需要批准');
    await tick();
    const detail = await (await fetch(`${base}/api/tasks/${task.id}`)).json();
    assert.equal(detail.status, 'review');
    assert.ok(detail.events.length >= 3);
    const dl = detail.deliverables.find((d) => d.path === '成果.md');
    const file = await fetch(`${base}/api/deliverables/${dl.id}/file`);
    assert.equal(file.headers.get('content-type'), 'text/plain; charset=utf-8');
    assert.match(await file.text(), /^測試成果/);
    assert.equal((await post(`/api/tasks/${task.id}/review`, { verdict: 'accept' })).status, 200);
    // 指令與警告
    const cmd = await post('/api/agents/Content%20Creator/command', { text: '整理本週重點' });
    assert.equal(cmd.status, 200);
    assert.equal((await post('/api/agents/Content%20Creator/warn', { note: '進度太慢' })).status, 200);
    const rep = await (await post('/api/agents/Content%20Creator/report')).json();
    assert.equal(rep.openTasks.length, 1);
    const agent = await (await fetch(`${base}/api/agents/Content%20Creator`)).json();
    assert.ok(agent.bossActions.some((a) => a.action === 'warn'));
    // 設定
    assert.equal((await post('/api/settings', { dailyBudgetUsd: -1 })).status, 400);
    assert.equal((await post('/api/settings', { hacker: 1 })).status, 400);
    assert.equal((await post('/api/settings', { dailyBudgetUsd: 5, concurrency: 1 })).status, 200);
    assert.equal(getSettings(monitor.db).dailyBudgetUsd, 5);
    // 緊急停止
    const es = await (await post('/api/emergency-stop', { on: true })).json();
    assert.equal(es.emergencyStop, true);
    await post('/api/emergency-stop', { on: false });
    // 排程
    assert.equal((await post('/api/schedules', { title: 's', agentId: 'Frontend Developer', kind: 'interval', everyMinutes: 1 })).status, 400, '間隔太短');
    const sc = await post('/api/schedules', { title: '每日早報', agentId: 'Content Creator', kind: 'daily', atTime: '07:00' });
    assert.equal(sc.status, 201);
    const scj = await sc.json();
    assert.equal(scj.nextRunAt, '2026-12-15T23:00:00.000Z');
    assert.equal((await (await post(`/api/schedules/${scj.id}/toggle`)).json()).enabled, false);
    // 報告與績效
    const visit = await (await post('/api/visit')).json();
    assert.ok('previousVisitAt' in visit);
    const report = await (await fetch(base + '/api/report')).json();
    assert.ok(Array.isArray(report.briefing));
    const perf = await fetch(base + '/api/performance?period=year');
    assert.equal(perf.status, 400);
    const perfOk = await (await fetch(base + '/api/performance?period=day')).json();
    assert.ok(perfOk.rows.length >= 1);
    // 通知
    const notes = await (await fetch(base + '/api/notifications')).json();
    assert.ok(notes.length > 0);
    assert.equal((await post('/api/notifications/read', { all: true })).status, 200);
    assert.equal((await (await fetch(base + '/api/notifications?unread=1')).json()).length, 0);
    // three.js 從 node_modules 提供
    const three = await fetch(base + '/vendor/three/build/three.module.js');
    assert.equal(three.status, 200);
    const trav = await fetch(base + '/vendor/three/..%2f..%2fpackage.json');
    assert.ok([403, 404].includes(trav.status));
  } finally {
    server.close();
  }
});

test('執行長派工：plan.json 建立下一批；審查項目再接一輪；空清單代表全部完成', async () => {
  let round = 0;
  const { store, tick } = setup((task) => {
    if (task.title === '執行長今日派工') return { files: { 'plan.json': JSON.stringify({ tasks: [
      { agent: 'Frontend Developer', title: '做官網' },
      { agent: 'Content Creator', title: '寫文案' },
      { agent: 'Plan', title: '各部門互相批判後決定', dependsOn: [0, 1], plan: true },
    ] }), '執行長報告.md': '派三項' } };
    if (task.title === '各部門互相批判後決定') { round += 1; return { files: { 'plan.json': JSON.stringify({ tasks: [] }), '執行長報告.md': '全部合格' } }; }
    return undefined;
  });
  const ceo = store.create({ title: '執行長今日派工', agentId: 'Plan', planMode: true, planAuto: true });
  assert.equal(ceo.planMode, true);
  for (let i = 0; i < 12; i++) await tick();
  const all = store.list({});
  const site = all.find((t) => t.title === '做官網');
  const review = all.find((t) => t.title === '各部門互相批判後決定');
  assert.ok(site && review, '依 plan.json 建立了任務');
  assert.equal(site.source, 'system');
  assert.ok(['review', 'accepted'].includes(site.status), '老闆授權的批次直接執行');
  assert.equal(review.planMode, true, '審查項目會再接一輪');
  assert.equal(round, 1);
  assert.equal(all.filter((t) => t.title === '做官網').length, 1, '交付後不重複派工');
});

test('執行長派工：沒有老闆授權時，下一批任務要等批准', async () => {
  const { store, tick } = setup(() => ({ files: { 'plan.json': JSON.stringify({ tasks: [{ agent: 'Content Creator', title: '寫文案' }] }) } }));
  store.create({ title: '每日派工', agentId: 'Plan', planMode: true });
  for (let i = 0; i < 6; i++) await tick();
  const t = store.list({}).find((x) => x.title === '寫文案');
  assert.equal(t.status, 'pending_approval');
});

test('執行長派工：每輪只接一項下一輪、"plan":"false" 不算、整條鏈超過上限改成要批准', async () => {
  const { MAX_CHAIN_AUTO_TASKS } = await import('../server/ceo.js');
  const { store, tick } = setup((task) => {
    if (task.title === '派工') return { files: { 'plan.json': JSON.stringify({ tasks: [
      { agent: 'Plan', title: '審查A', plan: true },
      { agent: 'Plan', title: '審查B', plan: true },
      { agent: 'Plan', title: '字串假', plan: 'false' },
    ] }) } };
    // 每份 plan 最多 20 項：審查A 派 20 項（含一項再開一輪），那一輪再派 20 項就超過整條鏈 40 件上限
    if (task.title === '審查A') return { files: { 'plan.json': JSON.stringify({ tasks: Array.from({ length: 20 }, (_, i) => ({ agent: i === 0 ? 'Plan' : 'Content Creator', title: `第二批${i}`, plan: i === 0 })) }) } };
    if (task.title === '第二批0') return { files: { 'plan.json': JSON.stringify({ tasks: Array.from({ length: 20 }, (_, i) => ({ agent: 'Content Creator', title: `大量${i}` })) }) } };
    return { files: { 'plan.json': JSON.stringify({ tasks: [] }) } };
  });
  store.create({ title: '派工', agentId: 'Plan', planMode: true, planAuto: true });
  for (let i = 0; i < 30; i++) await tick();
  const all = store.list({});
  const a = all.find((t) => t.title === '審查A');
  const b = all.find((t) => t.title === '審查B');
  const f = all.find((t) => t.title === '字串假');
  assert.equal(a.planMode, true, '第一項可以接下一輪');
  assert.equal(b.planMode, false, '第二項改成一般任務');
  assert.equal(f.planMode, false, '"false" 字串不算要再開一輪');
  const bulk = store.list({}).filter((t) => t.title.startsWith('大量'));
  assert.equal(MAX_CHAIN_AUTO_TASKS, 40);
  assert.equal(bulk.length, 20);
  assert.ok(store.list({}).filter((t) => t.title.startsWith('第二批')).every((t) => t.status !== 'pending_approval'), '上限內的批次照常直接執行');
  assert.ok(bulk.every((t) => t.status === 'pending_approval'), '超過整條鏈上限的批次要等老闆批准');
});

test('執行長派工：refs 把同一條派工鏈的舊成果與品牌資料附給下一輪，鏈外任務不附', async () => {
  const seen = {};
  const { store, tick, scheduler } = setup((task, ctx) => {
    if (task.title === '派工') return { files: { '品牌資料.md': '事實', 'plan.json': JSON.stringify({ tasks: [{ agent: 'Frontend Developer', title: '做表單' }, { agent: 'Plan', title: '裁決', dependsOn: [0], plan: true }] }) } };
    if (task.title === '裁決') return { files: { 'plan.json': JSON.stringify({ tasks: [{ agent: 'Frontend Developer', title: '修表單', refs: [store.list({}).find((t) => t.title === '做表單').id, store.list({}).find((t) => t.title === '鏈外').id] }] }) } };
    if (task.title === '做表單') return { files: { 'order.html': '<form>' } };
    if (task.title === '修表單') seen.deps = store.deps(task.id);
    return undefined;
  });
  const outside = store.create({ title: '鏈外', agentId: 'Content Creator', requiresApproval: false });
  const root = store.create({ title: '派工', agentId: 'Plan', planMode: true, planAuto: true });
  for (let i = 0; i < 20; i++) await tick();
  const fix = store.list({}).find((t) => t.title === '修表單');
  assert.ok(fix, '建立了修改任務');
  const deps = store.deps(fix.id);
  const form = store.list({}).find((t) => t.title === '做表單');
  assert.ok(deps.includes(form.id), '附上要修改的原檔');
  assert.ok(deps.includes(root.id), '附上第一件派工任務（品牌資料）');
  assert.ok(!deps.includes(outside.id), '鏈外任務不附');
});
