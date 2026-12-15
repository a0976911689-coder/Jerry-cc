// 執行器：真正呼叫子代理工作。預設使用 Claude Code 命令列（claude -p --agent <名稱>）。
// 只回報執行器實際回傳的結果，花費取自命令列回傳的 total_cost_usd。
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { BUILT_IN_AGENTS } from './registry.js';

const ALLOWED_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep'];

export function buildPrompt(task, { depsContext = [] } = {}) {
  const lines = [
    '你是 AI Agency Office 公司的員工，現在收到一項正式任務。請用繁體中文工作與回報。',
    '',
    `# 任務 #${task.id}：${task.title}`,
    '',
    '## 任務內容',
    task.instructions || '（沒有補充說明，請依標題完成）',
  ];
  if (task.acceptance) lines.push('', '## 驗收標準', task.acceptance);
  if (depsContext.length) {
    lines.push('', '## 前置任務的成果（可直接讀取這些資料夾裡的檔案）');
    for (const d of depsContext) lines.push(`- 任務 #${d.id}「${d.title}」（負責：${d.agentId}）：${d.workspace}`);
  }
  lines.push(
    '',
    '## 交付規則',
    '1. 所有成果都要寫成檔案，放在目前的工作資料夾（例如 報告.md、程式碼檔、測試結果）。沒有檔案就算沒有交付。',
    '2. 不要宣稱做了你沒有實際做的事；做不到的部分請寫清楚原因。',
    '3. 最後用 5 行以內回報：完成了什麼、交付了哪些檔案、還有什麼沒完成。',
  );
  return lines.join('\n');
}

export function claudeCliAvailable(bin = 'claude') {
  try {
    const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 15000 });
    return r.status === 0;
  } catch {
    return false;
  }
}

/** 解析 claude -p --output-format json 的輸出 */
export function parseCliOutput(stdout) {
  const text = String(stdout || '').trim();
  const start = text.lastIndexOf('\n{') >= 0 ? text.lastIndexOf('\n{') + 1 : text.indexOf('{');
  let data = null;
  for (const candidate of [text, text.slice(start)]) {
    try { data = JSON.parse(candidate); break; } catch { /* 試下一個 */ }
  }
  if (!data) return { ok: false, error: '執行器輸出無法解析', resultText: '', costUsd: null, tokens: null, sessionId: null };
  const u = data.usage || {};
  const tokens = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
    .reduce((s, k) => s + (Number.isFinite(u[k]) ? u[k] : 0), 0);
  const ok = !data.is_error && data.subtype === 'success';
  return {
    ok,
    error: ok ? null : `${data.subtype || '錯誤'}${data.terminal_reason ? `（${data.terminal_reason}）` : ''}${data.result ? `：${String(data.result).slice(0, 300)}` : ''}`,
    resultText: typeof data.result === 'string' ? data.result : '',
    costUsd: Number.isFinite(data.total_cost_usd) ? data.total_cost_usd : null,
    tokens: tokens || null,
    sessionId: data.session_id || null,
  };
}

export class ClaudeCliExecutor {
  constructor({ bin = 'claude', model = null, extraArgs = [] } = {}) {
    this.name = 'claude-cli';
    this.bin = bin;
    this.model = model;
    this.extraArgs = extraArgs;
  }

  available() { return claudeCliAvailable(this.bin); }

  /**
   * @returns {{ done: Promise<object>, kill: () => void }}
   */
  run(task, { workspace, budgetUsd, timeoutMs, addDirs = [], depsContext = [] }) {
    fs.mkdirSync(workspace, { recursive: true });
    const args = ['-p', buildPrompt(task, { depsContext }), '--output-format', 'json',
      '--permission-mode', 'acceptEdits', '--allowedTools', ALLOWED_TOOLS.join(','),
      '--max-budget-usd', String(Math.max(0.05, Number(budgetUsd) || 0.05)),
      '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
    if (!BUILT_IN_AGENTS[task.agentId]) args.push('--agent', task.agentId);
    for (const d of addDirs) args.push('--add-dir', d);
    if (this.model) args.push('--model', this.model);
    args.push(...this.extraArgs);

    const child = spawn(this.bin, args, { cwd: workspace, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let out = '';
    let err = '';
    let killedReason = null;
    child.stdout.on('data', (b) => { out += b; if (out.length > 5e6) out = out.slice(-5e6); });
    child.stderr.on('data', (b) => { err += b; if (err.length > 2e5) err = err.slice(-2e5); });
    const timer = setTimeout(() => { killedReason = `超過 ${Math.round(timeoutMs / 60000)} 分鐘未完成，已停止`; child.kill('SIGTERM'); }, timeoutMs);
    timer.unref?.();

    const done = new Promise((resolve) => {
      child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, error: `無法啟動執行器：${e.message}`, resultText: '', costUsd: null, tokens: null, sessionId: null }); });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (killedReason) return resolve({ ok: false, error: killedReason, resultText: '', costUsd: null, tokens: null, sessionId: null, killed: true });
        const parsed = parseCliOutput(out);
        if (code !== 0 && parsed.ok) { parsed.ok = false; parsed.error = `執行器結束代碼 ${code}`; }
        if (!parsed.ok && !parsed.error) parsed.error = err.trim().slice(-300) || `執行器結束代碼 ${code}`;
        resolve(parsed);
      });
    });
    return {
      done,
      kill: (reason = '已停止') => { killedReason = reason; child.kill('SIGTERM'); },
    };
  }
}
