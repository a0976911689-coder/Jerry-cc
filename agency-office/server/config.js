import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(here, '..');
export const REPO_ROOT = path.resolve(APP_ROOT, '..');

export function dataHome(env = process.env) {
  return env.AGENCY_DATA_HOME || path.join(env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), 'agency-office');
}

// 所有路徑都可用環境變數覆寫，方便測試與部署。
export function loadConfig(env = process.env) {
  const repoRoot = env.AGENCY_REPO_ROOT || REPO_ROOT;
  return {
    port: Number(env.AGENCY_PORT || 8787),
    host: env.AGENCY_HOST || '127.0.0.1',
    timeZone: 'Asia/Taipei',
    // 允許的 Host 標頭（防 DNS rebinding）。改聽 0.0.0.0 給區網看時，要把那台機器的位址加進來。
    allowedHosts: (env.AGENCY_ALLOWED_HOSTS || 'localhost,127.0.0.1,[::1]').split(',').map((h) => h.trim()).filter(Boolean),
    agentsDir: env.AGENCY_AGENTS_DIR || path.join(repoRoot, '.claude', 'agents'),
    // Claude Code 的對話紀錄（含子代理執行事件）
    projectsDir: env.AGENCY_PROJECTS_DIR || path.join(os.homedir(), '.claude', 'projects'),
    dbPath: env.AGENCY_DB || path.join(APP_ROOT, '.data', 'office.db'),
    scanIntervalMs: Number(env.AGENCY_SCAN_MS || 5000),
    // 執行中的任務超過這段時間沒有任何活動，就改標「狀態未知」，不假裝它還在工作。
    staleAfterMs: Number(env.AGENCY_STALE_MS || 15 * 60 * 1000),
    // 每位員工的任務工作區（交付物放這裡）。刻意放在專案資料夾外面，
    // 避免員工執行時讀到專案的 CLAUDE.md 與 .claude 設定。
    workspacesDir: env.AGENCY_WORKSPACES || path.join(dataHome(env), 'workspaces'),
    // 執行器暫存的員工定義檔（不放在員工可寫的工作區裡）
    privateDir: path.join(dataHome(env), 'private'),
    legacyWorkspacesDir: path.join(APP_ROOT, '.data', 'workspaces'),
    // 通行碼：設定後每個請求都要帶。聽非本機位址時一定要設。
    token: env.AGENCY_TOKEN || null,
    tickMs: Number(env.AGENCY_TICK_MS || 3000),
    // 執行器：claude（預設，真的呼叫子代理，會產生 API 花費）或 none（只排程不執行）
    executor: env.AGENCY_EXECUTOR || 'claude',
    executorBin: env.AGENCY_CLAUDE_BIN || 'claude',
    executorModel: env.AGENCY_EXECUTOR_MODEL || null,
  };
}
