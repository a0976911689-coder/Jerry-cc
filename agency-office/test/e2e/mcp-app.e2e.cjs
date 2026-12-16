// MCP Apps 介面測試：模擬 Claude（宿主）——用沙箱 iframe 載入 ui:// 資源，套用規格的預設 CSP（禁止連網），
// 由宿主轉呼叫真正的 MCP 連接器程式，確認 3D 辦公室能在對話框內顯示、互動、即時更新。
// 用法：先啟動假伺服器（E2E_PORT=8797 node test/e2e/fake-server.mjs），再執行 node test/e2e/mcp-app.e2e.cjs <截圖資料夾>
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.env.E2E_BASE || 'http://127.0.0.1:8797';
const OUT = process.argv[2] || path.join(__dirname, '..', '..', 'docs', 'evidence', 'v2');
fs.mkdirSync(OUT, { recursive: true });
const results = [];
const check = (name, ok, detail = '') => { results.push({ name, ok: Boolean(ok), detail }); console.log(`${ok ? '✔' : '✘'} ${name}${detail ? `：${detail}` : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 啟動真正的 MCP 連接器（stdio）
const mcp = spawn(process.execPath, [path.join(__dirname, '..', '..', 'integrations', 'claude', 'mcp-server.mjs')], { env: { ...process.env, AGENCY_URL: BASE, AGENCY_AUTOSTART: '0' } });
let buf = ''; let n = 0; const waiting = new Map();
mcp.stdout.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } } });
const rpc = (method, params) => new Promise((r) => { const id = ++n; waiting.set(id, r); mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
const appToolCalls = [];

(async () => {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } }, clientInfo: { name: 'mock-host', version: '1' } });
  const tools = (await rpc('tools/list', {})).result.tools;
  const open = tools.find((t) => t.name === 'open_office');
  const uri = open._meta.ui.resourceUri;
  const res = (await rpc('resources/read', { uri })).result.contents[0];
  check('open_office 宣告了 ui:// 介面資源，類型為 text/html;profile=mcp-app', uri.startsWith('ui://') && res.mimeType === 'text/html;profile=mcp-app');
  const toolResult = (await rpc('tools/call', { name: 'open_office', arguments: {} })).result;
  check('open_office 回傳接待報告', /老闆，歡迎回到公司/.test(toolResult.content[0].text));

  // 先派一件工作，讓畫面上有人在工作
  await fetch(`${BASE}/api/tasks`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-agency-request': '1' }, body: JSON.stringify({ agentId: 'Frontend Developer', title: 'MCP 介面測試任務' }) });

  const browser = await chromium.launch({ args: ['--use-gl=swiftshader', '--enable-webgl', '--ignore-gpu-blocklist'] });
  const page = await browser.newPage({ viewport: { width: 1000, height: 760 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  await page.exposeFunction('hostCallTool', async (params) => { appToolCalls.push(params.name); return (await rpc('tools/call', params)).result; });
  // 規格的預設 CSP：不能連網、只能內嵌腳本
  const csp = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' data:; connect-src 'none'";
  const appHtml = res.text.replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="${csp}">`);
  await page.setContent(`<!doctype html><html><body style="margin:0;background:#ddd">
    <div style="padding:8px;font:14px sans-serif">（模擬 Claude 對話框）</div>
    <iframe id="app" sandbox="allow-scripts" style="width:980px;height:700px;border:1px solid #999;background:#fff"></iframe>
    <script>
      window.hostLog = [];
      const f = document.getElementById('app');
      const toolResult = ${JSON.stringify(toolResult).replace(/</g, "\\u003c")};
      window.addEventListener('message', async (ev) => {
        if (ev.source !== f.contentWindow) return;
        const m = ev.data; window.hostLog.push(m.method || ('reply ' + m.id));
        const send = (x) => f.contentWindow.postMessage(Object.assign({ jsonrpc: '2.0' }, x), '*');
        if (m.method === 'ui/initialize') send({ id: m.id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'mock-host', version: '1' }, hostCapabilities: { serverTools: {}, openLinks: {} }, hostContext: { theme: 'light', displayMode: 'inline' } } });
        else if (m.method === 'ui/notifications/initialized') { send({ method: 'ui/notifications/tool-input', params: { arguments: {} } }); send({ method: 'ui/notifications/tool-result', params: toolResult }); }
        else if (m.method === 'tools/call') send({ id: m.id, result: await window.hostCallTool(m.params) });
        else if (m.method === 'ui/open-link') { window.openedLink = m.params.url; send({ id: m.id, result: {} }); }
        else if (m.id !== undefined) send({ id: m.id, result: {} });
      });
    </script></body></html>`);
  await page.evaluate((h) => { document.getElementById("app").srcdoc = h; }, appHtml);
  const frame = page.frameLocator('#app');
  await frame.locator('#welcome h2').waitFor({ timeout: 20000 });
  check('對話框內顯示營運秘書歡迎詞', (await frame.locator('#welcome h2').textContent()).includes('老闆，歡迎回到公司'));
  await frame.locator('canvas').waitFor({ timeout: 20000 });
  check('對話框內顯示 3D 辦公室（WebGL 畫布）', await frame.locator('canvas').isVisible());
  await sleep(4000);
  const app = page.frames().find((f) => f !== page.mainFrame());
  const people = await app.evaluate(() => window.__office && window.__office.agents.size);
  check('每位員工都有 3D 人物', people >= 280, `${people} 位`);
  const fe = await app.evaluate(() => { const s = window.__office.agents.get('Frontend Developer'); return s && s.status; });
  check('派工後員工在對話框中的辦公室顯示執行中', fe === 'working', fe);
  check('介面透過宿主呼叫 office_snapshot 即時更新（沙箱內不直接連網）', appToolCalls.filter((x) => x === 'office_snapshot').length >= 2, `${appToolCalls.filter((x) => x === 'office_snapshot').length} 次`);
  await page.screenshot({ path: `${OUT}/01-對話框內的3D辦公室.png` });

  // 點員工 → 詢問「你現在在做什麼？」
  await app.evaluate(() => window.__office.focusAgent('Frontend Developer'));
  await sleep(800);
  await frame.locator('#toggleWelcome').click(); // 收起接待報告
  // 呼叫與「滑鼠點到人物」完全相同的處理函式（office3d.js 的點選命中後也是呼叫 onPick）
  await app.evaluate(() => window.__office.onPick('Frontend Developer'));
  if (await frame.locator('#agent').isVisible().catch(() => false)) {
    await frame.locator('[data-q="now"]').click();
    await frame.locator('#answer li').first().waitFor({ timeout: 10000 });
    const ans = await frame.locator('#answer').textContent();
    check('點員工可直接詢問「你現在在做什麼？」並依紀錄回答', /MCP 介面測試任務/.test(ans), ans.slice(0, 60));
  } else check('點員工可直接詢問「你現在在做什麼？」並依紀錄回答', false, '員工面板沒有打開');
  await page.screenshot({ path: `${OUT}/02-對話框內詢問員工.png` });
  await frame.locator('#openFull').click();
  await sleep(300);
  const link = await page.evaluate(() => window.openedLink);
  check('「開啟完整辦公室」透過宿主開啟正確網址', link && link.startsWith(BASE), link);
  check('沙箱內沒有任何錯誤（含 CSP 違規）', errors.length === 0, errors.slice(0, 3).join(' | '));
  await browser.close();
  mcp.stdin.end();
  const passed = results.filter((r) => r.ok).length;
  fs.writeFileSync(`${OUT}/MCP介面測試結果.json`, JSON.stringify({ at: new Date().toISOString(), passed, total: results.length, results }, null, 2));
  console.log(`\n${passed}/${results.length} 通過`);
  process.exit(passed === results.length ? 0 : 1);
})().catch((e) => { console.error(e); mcp.kill(); process.exit(1); });
