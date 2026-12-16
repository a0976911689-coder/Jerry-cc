import fs from 'node:fs';
import { loadConfig } from './config.js';
import { Monitor } from './monitor.js';
import { createApp } from './app.js';
import { ClaudeCliExecutor } from './executor.js';

const config = loadConfig();

// 沒有登入機制：聽非本機位址時一定要設通行碼，否則拒絕啟動
const loopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(config.host);
if (!loopback && !config.token) {
  console.error(`拒絕啟動：AGENCY_HOST=${config.host} 會讓其他裝置連進來，但沒有設定 AGENCY_TOKEN（通行碼）。`);
  process.exit(1);
}

// 資料夾只給自己讀寫
for (const d of [config.workspacesDir, config.privateDir]) fs.mkdirSync(d, { recursive: true, mode: 0o700 });

// 舊版把工作區放在專案的 .data/workspaces，搬到新位置（只搬一次，不覆蓋）
if (config.legacyWorkspacesDir !== config.workspacesDir && fs.existsSync(config.legacyWorkspacesDir)) {
  for (const name of fs.readdirSync(config.legacyWorkspacesDir)) {
    const to = `${config.workspacesDir}/${name}`;
    if (fs.existsSync(to)) continue;
    fs.cpSync(`${config.legacyWorkspacesDir}/${name}`, to, { recursive: true, verbatimSymlinks: true });
    console.log(`已搬移舊工作區：${name}`);
  }
  // 舊位置的資料只保留給自己讀，避免同機其他使用者看到（確認新位置無誤後可自行刪除）
  try { fs.chmodSync(config.legacyWorkspacesDir, 0o700); } catch { /* 不支援 */ }
}

const agentDef = (id) => {
  const a = monitor.registry.agents.find((x) => x.id === id);
  if (!a || !a.file) return null;
  return { file: `${config.agentsDir}/${a.file}`, description: a.description };
};
const executor = config.executor === 'none' ? null
  : new ClaudeCliExecutor({ bin: config.executorBin, model: config.executorModel, privateDir: config.privateDir, agentDef });
const monitor = new Monitor(config, { executor }).start();
monitor.on('scan-error', (err) => console.error('[掃描失敗]', err));

// 單一任務出錯不能讓整個伺服器停掉（停掉後重啟會再跑一次、再花一次錢）
process.on('unhandledRejection', (err) => console.error('[未處理的錯誤]', err));

const server = createApp(monitor, { allowedHosts: config.allowedHosts, token: config.token });
server.listen(config.port, config.host, () => {
  const s = monitor.snapshot.summary;
  const sys = monitor.snapshot.system;
  const url = `http://${config.host}:${config.port}/${config.token ? `?token=${encodeURIComponent(config.token)}` : ''}`;
  console.log(`AI Agency Office 已啟動：${url}`);
  console.log(`員工 ${s.totalAgents} 位（已註冊 ${s.registeredAgents}）｜執行紀錄 ${s.totalRuns} 筆｜每 ${config.scanIntervalMs / 1000} 秒同步`);
  console.log(`工作區：${config.workspacesDir}`);
  console.log(`執行器：${sys.executor || '未設定（只排程不執行）'}${sys.executor && !sys.executorAvailable ? '（找不到 claude 命令，找到前不會派工）' : ''}｜每日預算 $${sys.budget.dailyBudgetUsd}`);
});
const shutdown = () => { server.close(); monitor.stop(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
