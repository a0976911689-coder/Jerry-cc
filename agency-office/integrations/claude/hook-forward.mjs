#!/usr/bin/env node
// Claude Code Hook：把工作階段、子代理、工具使用事件轉送到 Agency Office 後端。
// 設計原則：絕不阻擋 Claude 工作——連不上、逾時、格式錯誤都安靜結束（exit 0、不輸出任何東西）。
// 只轉送需要的欄位，不傳檔案內容、不傳工具輸出全文。
import { api } from './lib.mjs';

const KEEP_INPUT = ['file_path', 'notebook_path', 'command', 'description', 'pattern', 'query', 'url', 'subagent_type'];

async function readStdin(limit = 2 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of process.stdin) {
    size += c.length;
    if (size > limit) break;
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString('utf8');
}

try {
  const raw = await readStdin();
  const ev = JSON.parse(raw);
  const ti = ev.tool_input && typeof ev.tool_input === 'object' ? ev.tool_input : {};
  const slim = {};
  for (const k of KEEP_INPUT) if (typeof ti[k] === 'string') slim[k] = ti[k].slice(0, 500);
  // 指令只送第一個字、網址只送主機
  if (slim.command) slim.command = slim.command.trim().split(/\s+/)[0].slice(0, 60);
  if (slim.url) { try { slim.url = `https://${new URL(slim.url).host}/`; } catch { delete slim.url; } }
  const body = {
    hook_event_name: ev.hook_event_name, session_id: ev.session_id, cwd: ev.cwd,
    agent_id: ev.agent_id, agent_type: ev.agent_type, source: ev.source, reason: ev.reason,
    tool_name: ev.tool_name, tool_use_id: ev.tool_use_id, tool_input: slim,
    error: typeof ev.error === 'string' ? ev.error.slice(0, 1000) : undefined,
    last_assistant_message: typeof ev.last_assistant_message === 'string' ? ev.last_assistant_message.slice(0, 300) : undefined,
  };
  await api('POST', '/api/hooks/event', body, { timeoutMs: Number(process.env.AGENCY_HOOK_TIMEOUT_MS || 1500) });
} catch {
  // 後端沒開或事件格式不同：忽略，不影響 Claude
}
process.exit(0);
