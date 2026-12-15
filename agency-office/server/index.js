import { loadConfig } from './config.js';
import { Monitor } from './monitor.js';
import { createApp } from './app.js';
import { ClaudeCliExecutor } from './executor.js';

const config = loadConfig();
const executor = config.executor === 'none' ? null : new ClaudeCliExecutor({ bin: config.executorBin, model: config.executorModel });
const monitor = new Monitor(config, { executor }).start();
monitor.on('scan-error', (err) => console.error('[掃描失敗]', err));
const server = createApp(monitor, { allowedHosts: config.allowedHosts });
server.listen(config.port, config.host, () => {
  const s = monitor.snapshot.summary;
  const sys = monitor.snapshot.system;
  console.log(`AI Agency Office 已啟動：http://${config.host}:${config.port}`);
  console.log(`員工 ${s.totalAgents} 位（已註冊 ${s.registeredAgents}）｜執行紀錄 ${s.totalRuns} 筆｜每 ${config.scanIntervalMs / 1000} 秒同步`);
  console.log(`執行器：${sys.executor || '未設定（只排程不執行）'}${sys.executor && !sys.executorAvailable ? '（找不到 claude 命令，任務會停在「未啟動」）' : ''}｜每日預算 $${sys.budget.dailyBudgetUsd}`);
});
const shutdown = () => { server.close(); monitor.stop(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
