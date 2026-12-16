// 端對端測試用的伺服器：真實名冊＋真實 API，但執行器換成「測試用假執行器」，不會產生任何花費。
// 畫面上的執行器名稱會顯示「測試用假執行器」，不會被誤認為真實工作。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../server/config.js';
import { Monitor } from '../../server/monitor.js';
import { createApp } from '../../server/app.js';
import { FakeExecutor } from '../fake-executor.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'office-e2e-'));
fs.mkdirSync(path.join(root, 'projects'));
const base = loadConfig();
const config = { ...base, port: Number(process.env.E2E_PORT || 8790), dbPath: path.join(root, 'office.db'), workspacesDir: path.join(root, 'ws'), projectsDir: path.join(root, 'projects'), tickMs: 500, scanIntervalMs: 2000 };
// 每件假任務要跑多久。要夠長，瀏覽器測試才看得到「執行中」的畫面（太短會在檢查前就做完）
const delayMs = Number(process.env.E2E_TASK_MS || 12000);
const executor = new FakeExecutor((task) => {
  if (task.meetingPhase === 1) return { files: { '觀點.md': `# ${task.agentId} 的觀點\n測試內容` } };
  if (task.meetingPhase === 2) return { files: { '交叉檢查.md': '測試內容' } };
  if (task.meetingPhase === 3) return { files: { '決策紀錄.md': '# 決策\n採用方案 A（測試）', 'plan.json': JSON.stringify({ tasks: [{ agent: task.agentId, title: '依決議實作（測試）', deadlineHours: 24 }] }) } };
  if (/失敗/.test(task.title)) return { ok: false, error: '測試用：模擬失敗', files: {} };
  return { files: { '成果.md': `# ${task.title}\n\n測試用假執行器產生的檔案。` }, costUsd: 0.05 };
});
executor.name = '測試用假執行器';
executor.manual = true;
const origRun = executor.run.bind(executor);
executor.run = (task, opts) => {
  const h = origRun(task, opts);
  // 測試用：前半段回報「搜尋」，後半段回報「寫檔」
  if (opts.onActivity) {
    opts.onActivity('Grep');
    setTimeout(() => opts.onActivity('Write'), delayMs / 2);
  }
  setTimeout(() => executor.complete(task.id), delayMs);
  return h;
};
const monitor = new Monitor(config, { executor }).start();
const server = createApp(monitor, { allowedHosts: config.allowedHosts });
server.listen(config.port, '127.0.0.1', () => console.log(`E2E server http://127.0.0.1:${config.port} data=${root}`));
const stop = () => { server.close(); monitor.stop(); fs.rmSync(root, { recursive: true, force: true }); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
