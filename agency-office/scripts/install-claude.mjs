#!/usr/bin/env node
// 把 AI Agency Office 接到這台電腦的 Claude：
//   1. Claude Code 使用者層 Hooks（所有專案的工作階段、子代理、工具事件都會送到辦公室）
//   2. Claude Code 使用者層 MCP 連接器（任何資料夾都能用 open_office 等工具）
//   3. Claude Desktop MCP 連接器（桌面版對話中可以直接開辦公室）
//   4. 個人 Skills：/office /briefing /office-agents /deliveries /meeting /approve
// 預設只列出會做什麼（不改任何檔案）；加 --apply 才會寫入，寫入前會先備份原檔。
// 用法：node scripts/install-claude.mjs [--apply] [--skip-desktop] [--skip-hooks] [--skip-skills] [--skip-mcp]
//       node scripts/install-claude.mjs --uninstall --apply
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APP = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = new Set(process.argv.slice(2));
const APPLY = args.has('--apply');
const UNINSTALL = args.has('--uninstall');
const HOME = process.env.AGENCY_INSTALL_HOME || os.homedir();
const MARK = 'agency-office'; // 用來辨識我們加的設定
const INT = path.join(APP, 'integrations', 'claude');
const q = (p) => `"${p.replace(/\\/g, '/')}"`;
const node = q(process.execPath);
const plan = [];

function backupAndWrite(file, content) {
  plan.push(`寫入 ${file}`);
  if (!APPLY) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) {
    const bak = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.copyFileSync(file, bak);
    plan.push(`  已備份原檔：${bak}`);
  }
  fs.writeFileSync(file, content);
}
function readJson(file) {
  if (!fs.existsSync(file)) return {};
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { throw new Error(`${file} 不是有效的 JSON，為了安全不修改：${e.message}`); }
}
// 只認這個安裝位置的整合程式
const ours = (h) => { const s = JSON.stringify(h).replace(/\\\\/g, '/'); return s.includes(INT.replace(/\\/g, '/')); };

// ---------- 1. Hooks ----------
function hooks() {
  const file = path.join(HOME, '.claude', 'settings.json');
  const s = readJson(file);
  s.hooks = s.hooks || {};
  // 先移除我們以前加過的，避免重複
  for (const ev of Object.keys(s.hooks)) {
    s.hooks[ev] = s.hooks[ev].filter((g) => !ours(g));
    if (!s.hooks[ev].length) delete s.hooks[ev];
  }
  if (!UNINSTALL) {
    const fwd = (async) => ({ type: 'command', command: `${node} ${q(path.join(INT, 'hook-forward.mjs'))}`, timeout: 5, ...(async ? { async: true } : {}) });
    const add = (ev, group) => { (s.hooks[ev] = s.hooks[ev] || []).push(group); };
    add('SessionStart', { hooks: [{ type: 'command', command: `${node} ${q(path.join(INT, 'session-start.mjs'))}`, timeout: 30, statusMessage: '正在檢查 AI Agency Office…' }] });
    add('SessionEnd', { hooks: [fwd(false)] });
    for (const ev of ['SubagentStart', 'SubagentStop', 'Stop', 'UserPromptSubmit']) add(ev, { hooks: [fwd(true)] });
    for (const ev of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) add(ev, { matcher: '*', hooks: [fwd(true)] });
  }
  if (!Object.keys(s.hooks).length) delete s.hooks;
  backupAndWrite(file, `${JSON.stringify(s, null, 2)}\n`);
}

// ---------- 2. Claude Code MCP ----------
function codeMcp() {
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which', ['claude'], { encoding: 'utf8' });
  const cmd = UNINSTALL ? ['mcp', 'remove', '--scope', 'user', MARK] : ['mcp', 'add', '--scope', 'user', MARK, '--', process.execPath, path.join(INT, 'mcp-server.mjs')];
  plan.push(`執行 claude ${cmd.join(' ')}`);
  if (!APPLY) return;
  if (which.status !== 0) { plan.push('  找不到 claude 命令，請之後自己執行上面這行'); return; }
  if (!UNINSTALL) spawnSync('claude', ['mcp', 'remove', '--scope', 'user', MARK], { stdio: 'ignore', shell: process.platform === 'win32' });
  const r = spawnSync('claude', cmd, { encoding: 'utf8', shell: process.platform === 'win32' });
  plan.push(r.status === 0 ? '  完成' : `  失敗：${(r.stderr || r.stdout || '').trim()}`);
}

// ---------- 3. Claude Desktop ----------
function desktop() {
  const file = process.platform === 'win32' ? path.join(process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming'), 'Claude', 'claude_desktop_config.json')
    : process.platform === 'darwin' ? path.join(HOME, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json')
      : path.join(HOME, '.config', 'Claude', 'claude_desktop_config.json');
  const c = readJson(file);
  c.mcpServers = c.mcpServers || {};
  if (UNINSTALL) delete c.mcpServers[MARK];
  else c.mcpServers[MARK] = { command: process.execPath, args: [path.join(INT, 'mcp-server.mjs')], env: { AGENCY_URL: process.env.AGENCY_URL || 'http://127.0.0.1:8787', ...(process.env.AGENCY_TOKEN ? { AGENCY_TOKEN: process.env.AGENCY_TOKEN } : {}) } };
  backupAndWrite(file, `${JSON.stringify(c, null, 2)}\n`);
  plan.push('  Claude Desktop 要完全關閉再打開才會載入');
}

// ---------- 4. Skills ----------
function skills() {
  const src = path.join(APP, '.claude', 'skills');
  for (const name of fs.readdirSync(src)) {
    const dest = path.join(HOME, '.claude', 'skills', name, 'SKILL.md');
    if (fs.existsSync(dest) && !fs.readFileSync(dest, 'utf8').includes('AI Agency Office')) { plan.push(`略過 ${dest}（已有同名的其他 Skill，不覆蓋）`); continue; }
    if (UNINSTALL) { plan.push(`刪除 ${dest}`); if (APPLY && fs.existsSync(dest)) { fs.unlinkSync(dest); try { fs.rmdirSync(path.dirname(dest)); } catch { /* 資料夾裡還有其他檔案就保留 */ } } continue; }
    const body = fs.readFileSync(path.join(src, name, 'SKILL.md'), 'utf8').replaceAll('node integrations/claude/office-cli.mjs', `${node} ${q(path.join(INT, 'office-cli.mjs'))}`);
    plan.push(`寫入 ${dest}`);
    if (APPLY) { fs.mkdirSync(path.dirname(dest), { recursive: true }); fs.writeFileSync(dest, body); }
  }
}

try {
  if (!args.has('--skip-hooks')) hooks();
  if (!args.has('--skip-mcp')) codeMcp();
  if (!args.has('--skip-desktop')) desktop();
  if (!args.has('--skip-skills')) skills();
  console.log(`${APPLY ? '已完成' : '預覽（加 --apply 才會真的寫入）'}${UNINSTALL ? '｜移除' : '｜安裝'}：`);
  for (const l of plan) console.log(`  ${l}`);
} catch (err) {
  console.error(`安裝中止：${err.message}`);
  process.exit(1);
}
