#!/usr/bin/env node
// 命令列入口：沒有 MCP 工具時，Skills 用它查資料；也是「一鍵開啟辦公室」的程式。
// 用法：node integrations/claude/office-cli.mjs <open|briefing|agents [關鍵字]|deliveries|status>
import { spawn } from 'node:child_process';
import { api, ensureServer, officeUrl, welcomeText } from './lib.mjs';

const [cmd = 'open', ...rest] = process.argv.slice(2);

function openBrowser(url) {
  const [bin, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]]
    : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
  try { spawn(bin, args, { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref(); } catch { /* 沒有瀏覽器就只印網址 */ }
}

const srv = await ensureServer();
if (!srv.running) { console.error(`AI Agency Office 後端無法連線：${srv.reason || ''}`); process.exit(1); }
if (srv.started) console.log(`（後端已在背景啟動，紀錄檔：${srv.log}）`);

switch (cmd) {
  case 'open': {
    const [report, snapshot] = await Promise.all([api('GET', '/api/report'), api('GET', '/api/snapshot')]);
    console.log(welcomeText(report, snapshot));
    if (!rest.includes('--no-browser')) openBrowser(officeUrl({ withToken: true }));
    break;
  }
  case 'briefing': {
    const [report, snapshot] = await Promise.all([api('GET', '/api/report'), api('GET', '/api/snapshot')]);
    console.log(welcomeText(report, snapshot));
    break;
  }
  case 'agents': {
    const q = rest.join(' ').toLowerCase();
    let list = await api('GET', '/api/agents');
    if (q) list = list.filter((a) => a.status === q || a.id.toLowerCase().includes(q));
    const busy = list.filter((a) => !['idle', 'done'].includes(a.status));
    console.log(`共 ${list.length} 位；非待命 ${busy.length} 位：`);
    for (const a of busy.slice(0, 60)) console.log(`- ${a.id}｜${a.statusLabel}${a.activity ? `・${a.activity.label}` : ''}${a.openTasks.length ? `｜${a.openTasks.map((t) => `#${t.id} ${t.title}`).join('、')}` : ''}`);
    console.log(`待命 ${list.length - busy.length} 位（沒有任務不代表表現差）`);
    break;
  }
  case 'deliveries': {
    const list = await api('GET', '/api/deliverables');
    if (!list.length) console.log('沒有交付成果紀錄');
    for (const d of list.slice(0, 40)) console.log(`- [${d.id}] ${d.path}｜任務 #${d.taskId}${d.task ? `「${d.task.title}」${d.task.statusLabel}` : ''}`);
    break;
  }
  case 'status': {
    const s = await api('GET', '/api/snapshot');
    console.log(JSON.stringify({ url: officeUrl(), summary: s.summary, system: s.system }, null, 2));
    break;
  }
  default:
    console.error('用法：office-cli.mjs <open|briefing|agents [關鍵字]|deliveries|status>');
    process.exit(2);
}
