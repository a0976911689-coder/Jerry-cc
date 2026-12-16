// 瀏覽器端對端測試：真的打開網頁、真的點按鈕，檢查 3D 辦公室與管理面板的反應，並截圖存證。
// 用法：先啟動 node test/e2e/fake-server.mjs（測試用假執行器，不花錢），再執行 node test/e2e/ui.e2e.cjs <截圖資料夾>
const { chromium } = require('playwright');
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.env.E2E_BASE || 'http://127.0.0.1:8790';
const OUT = process.argv[2] || path.join(__dirname, '..', '..', 'docs', 'evidence', 'phase2-7');
fs.mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? '✔' : '✘'} ${name}${detail ? `：${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function post(page, p, body = {}) {
  return page.evaluate(async ([p2, b]) => {
    const r = await fetch(p2, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agency-request': '1' }, body: JSON.stringify(b) });
    return { status: r.status, body: await r.json() };
  }, [p, body]);
}
const getJson = (page, p) => page.evaluate(async (p2) => (await fetch(p2)).json(), p);
async function waitUntil(fn, timeoutMs, label) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return true;
    await sleep(500);
  }
  console.log(`（等待逾時：${label}）`);
  return false;
}

(async () => {
  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('dialog', (d) => d.accept());

  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#modal[open]', { timeout: 10000 });
  check('開啟時自動顯示每日簡報', await page.isVisible('.briefing'));
  await page.screenshot({ path: `${OUT}/01-每日簡報.png` });
  await page.click('#modalClose');
  check('3D 畫布存在', await page.isVisible('#stage canvas'));
  const people = await page.evaluate(() => window.__office.agents.size);
  check('每位員工都有 3D 人物', people >= 280, `${people} 位`);

  // 1. 從任務分頁派工
  await page.click('[data-tab="tasks"]');
  await page.click('#newTaskBox summary');
  await page.fill('#newTask [name="agentId"]', 'Frontend Developer');
  await page.fill('#newTask [name="title"]', '製作活動頁首頁');
  await page.fill('#newTask [name="instructions"]', '寫一個 index.html');
  await page.click('#newTask button[type="submit"]');
  await page.waitForSelector('.task:has-text("製作活動頁首頁")');
  check('從表單派工後，任務出現在清單', true);
  for (const [agentId, title] of [['Backend Architect', '設計 API'], ['Data Engineer', '整理資料'], ['SEO Specialist', '關鍵字研究（會失敗）']]) {
    await post(page, '/api/tasks', { agentId, title });
  }
  await post(page, '/api/settings', { concurrency: 4 });
  await waitUntil(async () => (await getJson(page, '/api/snapshot')).agents.find((a) => a.id === 'Frontend Developer').status === 'working', 10000, '員工開始執行');
  const snap1 = await getJson(page, '/api/snapshot');
  const fe = snap1.agents.find((a) => a.id === 'Frontend Developer');
  check('派工後員工狀態變成「執行中」', fe.status === 'working', fe.statusLabel);

  // 2. 點員工清單 → 3D 鏡頭移過去、打開員工面板
  await page.click('[data-tab="agents"]');
  await page.fill('#q', 'Frontend Developer');
  await page.click('[data-agent="Frontend Developer"]');
  await page.waitForSelector('#drawer:not([hidden]) h2');
  // 輪詢等名牌出現，不用固定等待時間
  await page.waitForFunction(() => /Frontend Developer・(搜尋資料中|撰寫中)/.test([...document.querySelectorAll('.tag')].map((t) => t.textContent).join('|')), null, { timeout: 10000 }).catch(() => {});
  check('員工面板顯示名稱與狀態', (await page.textContent('#drawer h2')).includes('Frontend Developer'));
  const tagText = await page.evaluate(() => [...document.querySelectorAll('.tag')].map((t) => t.textContent).join('|'));
  check('3D 人物頭上顯示工作中名牌（依真實工具：搜尋資料中／撰寫中）', /Frontend Developer・(搜尋資料中|撰寫中|執行中)/.test(tagText), tagText.match(/Frontend Developer・[^|]*/)?.[0] || '');
  check('細分動作來自真實工具呼叫（假執行器先回報 Grep）', /Frontend Developer・(搜尋資料中|撰寫中)/.test(tagText));
  await page.screenshot({ path: `${OUT}/02-派工後執行中與員工面板.png` });

  // 3. 警告 → 老闆走過去訓話
  await page.click('[data-agent-act="warn"]');
  await page.fill('#warnForm [name="note"]', '進度要再快一點');
  await page.click('#warnForm button');
  await sleep(300);
  const bossMode = await page.evaluate(() => window.__office.boss.mode);
  check('按下警告後老闆出發去訓話', ['going', 'scolding'].includes(bossMode), bossMode);
  await page.waitForFunction(() => window.__office.boss.mode === 'scolding', null, { timeout: 15000 }).catch(() => {});
  check('老闆走到員工面前，顯示訓話對話框', await page.isVisible('.bubble'));
  await page.screenshot({ path: `${OUT}/03-警告訓話動畫.png` });
  const ag = await getJson(page, '/api/agents/Frontend%20Developer');
  check('警告記錄在老闆操作紀錄', ag.bossActions.some((b) => b.action === 'warn' && b.note === '進度要再快一點'));

  // 4. 等任務完成 → 待驗收 → 驗收通過；失敗的任務重試後標失敗
  await waitUntil(async () => (await getJson(page, '/api/tasks')).find((x) => x.title === '製作活動頁首頁').status === 'review', 40000, '任務交付');
  const tasks = await getJson(page, '/api/tasks');
  const t1 = tasks.find((x) => x.title === '製作活動頁首頁');
  const detail = await getJson(page, `/api/tasks/${t1.id}`);
  check('任務完成後有成果檔案（附指紋）', detail.deliverables.some((d) => d.path === '成果.md' && d.sha256.length === 64));
  await page.click('#drawerClose');
  await page.click('[data-tab="tasks"]');
  await page.selectOption('#fTask', 'review');
  await page.click(`.task[data-task="${t1.id}"] [data-task-act="accept"]`);
  await sleep(800);
  check('驗收通過', (await getJson(page, `/api/tasks/${t1.id}`)).status === 'accepted');
  await page.click('[data-floor="1"]');
  await sleep(1500);
  const trophies = await page.evaluate(() => window.__office.showcaseTasks.length);
  check('成果展示區出現交付成果', trophies >= 1, `${trophies} 件`);

  // 5. 交付物中心可以讀檔
  await page.click('[data-tab="deliverables"]');
  await page.waitForSelector('#delivList .row-item:has-text("成果.md") [data-view-file]');
  await page.click('#delivList .row-item:has-text("成果.md") [data-view-file]');
  await page.waitForSelector('#modal[open] .pre.file');
  check('交付物內容可在網頁查看', (await page.textContent('#modal .pre.file')).includes('測試用假執行器'));
  await page.screenshot({ path: `${OUT}/04-交付物內容.png` });
  await page.click('#modalClose');

  // 6. 開會：與會者走進 1F 會議室
  await page.click('[data-tab="meetings"]');
  await page.click('[data-panel="meetings"] summary');
  await page.fill('#newMeeting [name="title"]', '新產品上線');
  await page.fill('#newMeeting [name="topic"]', '要先做網站還是 App？');
  await page.fill('#newMeeting [name="participants"]', 'UI Designer, Content Creator, Data Engineer');
  await page.fill('#newMeeting [name="directorId"]', 'Software Architect');
  await page.click('#newMeeting button[type="submit"]');
  await waitUntil(async () => { const sn = await getJson(page, '/api/snapshot'); return ['UI Designer', 'Content Creator'].every((x) => sn.agents.find((a) => a.id === x)?.status === 'meeting'); }, 15000, '與會者進入開會狀態');
  const snap2 = await getJson(page, '/api/snapshot');
  const inMeeting = snap2.agents.filter((a) => a.status === 'meeting').map((a) => a.id);
  check('會議開始後與會者狀態為「開會中」', ['UI Designer', 'Content Creator'].every((x) => inMeeting.includes(x)), inMeeting.join('、'));
  await page.waitForFunction(() => {
    const o = window.__office;
    return ['UI Designer', 'Content Creator'].every((id) => { const s = o.agents.get(id); return s && s.path.length === 0 && s.floorNow === 1; });
  }, null, { timeout: 40000 }).catch(() => {});
  const arrived = await page.evaluate(() => ['UI Designer', 'Content Creator'].map((id) => window.__office.agents.get(id).floorNow));
  check('與會者搭電梯走到 1F 會議室', arrived.every((f) => f === 1), arrived.join(','));
  await page.screenshot({ path: `${OUT}/05-會議室開會.png` });

  await waitUntil(async () => { const m = await getJson(page, '/api/meetings'); return m[0] && m[0].status !== 'running'; }, 150000, '會議結束');
  const meeting = (await getJson(page, '/api/meetings'))[0];
  check('會議跑完四個階段並做出決議', meeting.status === 'done', meeting.status);
  const created = meeting.plan ? meeting.plan.createdTaskIds : [];
  const pend = created.length ? await getJson(page, `/api/tasks/${created[0]}`) : null;
  check('會議產生的任務等待老闆批准', pend && pend.status === 'pending_approval');
  await page.click(`[data-meeting="${meeting.id}"]`);
  await page.waitForSelector('#modal[open]');
  await page.screenshot({ path: `${OUT}/06-會議紀錄.png` });
  await page.click('#modalClose');

  // 批准前會顯示完整內容與「AI 自動產生」提醒，不會一鍵直接批准
  if (pend) {
    await page.click('[data-tab="tasks"]').catch(() => {});
    await page.selectOption('#fTask', 'pending_approval').catch(() => {});
    await sleep(300);
    await page.evaluate((id) => document.querySelector(`[data-task-act="approve"][data-id="${id}"]`)?.click(), pend.id);
    await page.waitForSelector('#confirmApprove', { timeout: 5000 }).catch(() => {});
    const modalText = await page.textContent('#modal').catch(() => '');
    check('批准前顯示完整內容，並標示是自動產生的任務', /自動產生/.test(modalText) && /任務內容/.test(modalText));
    const stillPending = (await getJson(page, `/api/tasks/${pend.id}`)).status === 'pending_approval';
    check('只按「批准」不會直接執行，要再按確認', stillPending);
    await page.screenshot({ path: `${OUT}/12-批准前確認內容.png` });
    await page.click('#confirmApprove').catch(() => {});
    await waitUntil(async () => (await getJson(page, `/api/tasks/${pend.id}`)).status !== 'pending_approval', 8000, '批准生效');
    check('確認後才批准', (await getJson(page, `/api/tasks/${pend.id}`)).status !== 'pending_approval');
    await page.click('#modalClose').catch(() => {});
  }

  // 7. 失敗任務
  const failed = (await getJson(page, '/api/tasks')).find((x) => x.title.includes('會失敗'));
  check('執行失敗的任務會重試並留下錯誤原因', failed && failed.lastError && failed.lastError.includes('模擬失敗'), failed && failed.statusLabel);

  // 8. 緊急停止
  await page.click('#btnStop');
  await sleep(800);
  check('緊急停止啟動', (await page.textContent('#btnStop')).includes('解除'));
  await page.click('[data-floor="2"]');
  await sleep(1200);
  await page.screenshot({ path: `${OUT}/07-緊急停止機櫃紅燈.png` });
  await page.click('#btnStop');
  await sleep(600);
  check('解除緊急停止', (await page.textContent('#btnStop')).trim() === '緊急停止');

  // 9. 績效、通知、設定
  await page.click('[data-tab="performance"]');
  await page.waitForSelector('#perfBody table');
  check('績效表只列有資料的員工，其餘標尚未評估', (await page.textContent('#perfBody')).includes('尚未評估'));
  await page.screenshot({ path: `${OUT}/08-績效.png` });
  await page.click('[data-tab="notifications"]');
  await page.waitForSelector('#notifList .row-item');
  check('通知中心有紀錄', (await page.$$('#notifList .row-item')).length > 0);
  await page.click('[data-tab="settings"]');
  await page.waitForSelector('#settingsForm');
  await page.fill('#settingsForm [name="dailyBudgetUsd"]', '3');
  await page.click('#settingsForm button');
  await sleep(600);
  check('設定可以儲存', (await getJson(page, '/api/settings')).settings.dailyBudgetUsd === 3);

  // 10. 全部樓層視角與旋轉
  await page.click('[data-floor="0"]');
  await page.click('#rotR');
  await sleep(1200);
  await page.screenshot({ path: `${OUT}/09-全部樓層旋轉視角.png` });
  // 11. 點 3D 人物（用投影座標點擊）
  await page.click('[data-floor="2"]');
  await page.click('#resetView');
  await sleep(1500);
  const pt = await page.evaluate(() => {
    const o = window.__office;
    const st = o.agents.get('Backend Architect');
    const v = st.pos.clone(); v.y += 0.9; v.project(o.camera);
    const r = o.renderer.domElement.getBoundingClientRect();
    return { x: r.left + ((v.x + 1) / 2) * r.width, y: r.top + ((1 - v.y) / 2) * r.height };
  });
  await page.mouse.click(pt.x, pt.y);
  await page.waitForSelector('#drawer:not([hidden]) h2', { timeout: 5000 }).catch(() => {});
  const picked = await page.textContent('#drawer h2').catch(() => '');
  check('在 3D 畫面點人物可以打開員工面板', picked.includes('Backend Architect'), picked);
  await page.screenshot({ path: `${OUT}/10-點擊3D人物.png` });

  // 12. 手機版
  const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  mobile.on('pageerror', (e) => errors.push(`mobile: ${e}`));
  await mobile.goto(BASE, { waitUntil: 'networkidle' });
  await mobile.waitForSelector('#modal[open]');
  await mobile.click('#modalClose');
  await sleep(1500);
  const overflow = await mobile.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  check('手機版沒有水平捲動', !overflow);
  await mobile.screenshot({ path: `${OUT}/11-手機版.png`, fullPage: false });

  check('瀏覽器沒有任何錯誤', errors.length === 0, errors.slice(0, 3).join(' / '));
  await browser.close();
  const passed = results.filter((r) => r.ok).length;
  fs.writeFileSync(path.join(OUT, '端對端測試結果.json'), JSON.stringify({ at: new Date().toISOString(), passed, total: results.length, results }, null, 2));
  console.log(`\n${passed}/${results.length} 通過`);
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error(e); process.exit(2); });
