import { loadConfig } from './config.js';
import { Monitor } from './monitor.js';
import { createApp } from './app.js';

const config = loadConfig();
const monitor = new Monitor(config).start();
monitor.on('scan-error', (err) => console.error('[掃描失敗]', err));
const server = createApp(monitor, { allowedHosts: config.allowedHosts });
server.listen(config.port, config.host, () => {
  const s = monitor.snapshot.summary;
  console.log(`AI Agency Office 已啟動：http://${config.host}:${config.port}`);
  console.log(`員工 ${s.totalAgents} 位（已註冊 ${s.registeredAgents}）｜執行紀錄 ${s.totalRuns} 筆｜每 ${config.scanIntervalMs / 1000} 秒同步`);
});
const shutdown = () => { server.close(); monitor.stop(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
