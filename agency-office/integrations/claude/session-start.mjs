#!/usr/bin/env node
// Claude Code SessionStart Hook：每次開啟工作階段時
// 1. 檢查後端（沒開就在背景啟動）2. 檢查資料庫 3. 讀員工狀態 4. 正在執行的工作
// 5. 上次離開後的交付 6. 產生營運簡報 7. 提供辦公室入口
// 結果以 additionalContext 交給 Claude，並轉送 SessionStart 事件。任何錯誤都不阻擋工作階段。
import { api, ensureServer, welcomeText, officeUrl, UNTRUSTED_NOTE } from './lib.mjs';

let input = {};
try {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  input = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
} catch { /* 沒有輸入也照樣執行 */ }

const out = (text) => {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: text.slice(0, 9500) } }));
  process.exit(0);
};

try {
  const srv = await ensureServer({ waitMs: 12000 });
  if (!srv.running) out(`【AI Agency Office】後端目前無法連線：${srv.reason || '原因不明'}。辦公室入口：${officeUrl()}（啟動後可用）`);
  if (input.session_id) {
    await api('POST', '/api/hooks/event', { hook_event_name: 'SessionStart', session_id: input.session_id, cwd: input.cwd, source: input.source, agent_type: input.agent_type }, { timeoutMs: 1500 }).catch(() => {});
  }
  const snapshot = await api('GET', '/api/snapshot');
  const report = await api('GET', '/api/report');
  const sys = snapshot.system;
  const head = [
    `【AI Agency Office｜開工檢查】${srv.started ? '（後端剛剛自動啟動）' : ''}`,
    `後端：正常｜資料庫：正常（${snapshot.summary.totalAgents} 位員工，已註冊 ${snapshot.summary.registeredAgents}）`,
    `執行器：${sys.executorAvailable ? '可派工' : `無法派工${sys.executorUnavailableReason ? `（${sys.executorUnavailableReason}）` : ''}`}${sys.emergencyStop ? '｜緊急停止中' : ''}｜執行中 ${sys.runningNow} 件`,
    '',
  ].join('\n');
  out(`${head}${welcomeText(report, snapshot)}\n\n（以上由 Agency Office 資料庫產生。老闆問公司狀況時，請依這份資料或用 agency-office MCP 工具查詢，不要自行推測。${UNTRUSTED_NOTE}）`);
} catch (err) {
  out(`【AI Agency Office】開工檢查失敗：${err.message}。辦公室入口：${officeUrl()}`);
}
