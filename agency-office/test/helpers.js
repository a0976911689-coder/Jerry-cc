import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tmpDir(prefix = 'office-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeAgents(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'engineering-frontend-developer.md'), '---\nname: Frontend Developer\ndescription: 前端\nemoji: 🖥️\n---\n內容');
  fs.writeFileSync(path.join(dir, 'marketing-content-creator.md'), '---\nname: Content Creator\ndescription: "內容"\n---\n');
  fs.writeFileSync(path.join(dir, 'broken.md'), '沒有 frontmatter');
  fs.writeFileSync(path.join(dir, 'dup.md'), '---\nname: Content Creator\n---\n');
  fs.writeFileSync(path.join(dir, 'notes.txt'), '不是 md');
}

const line = (o) => JSON.stringify(o) + '\n';
export const use = (id, type, desc, ts, extra = {}) => line({ type: 'assistant', timestamp: ts, sessionId: 's1', message: { role: 'assistant', content: [{ type: 'tool_use', id, name: 'Agent', input: { subagent_type: type, description: desc, prompt: 'x', ...extra } }] } });
export const result = (id, ts, { text = 'done', isError = false, detail } = {}) => line({ type: 'user', timestamp: ts, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }], ...(isError ? { is_error: true } : {}) }] }, ...(detail ? { toolUseResult: detail } : {}) });
export const notif = (id, status, ts) => line({ type: 'attachment', timestamp: ts, attachment: { type: 'queued_command', prompt: `<task-notification>\n<task-id>a1</task-id>\n<tool-use-id>${id}</tool-use-id>\n<status>${status}</status>\n<summary>Agent "x" ${status}</summary>\n</task-notification>` } });

/** 建立一個含各種情境的 projects 資料夾。now = 2026-12-15T04:00:00Z（台灣 12:00） */
export function writeProjects(dir) {
  const proj = path.join(dir, 'proj');
  const sub = path.join(proj, 's1', 'subagents');
  fs.mkdirSync(sub, { recursive: true });
  let t = '';
  // 1. 同步完成，含 token
  t += use('t1', 'Frontend Developer', '做首頁', '2026-12-15T01:00:00Z', { run_in_background: false });
  t += result('t1', '2026-12-15T01:05:00Z', { detail: { status: 'completed', agentId: 'aa1', agentType: 'Frontend Developer', totalTokens: 1200, totalDurationMs: 300000, totalToolUseCount: 7, handbackReport: { text: '首頁完成，見 web/index.html' } } });
  // 2. 錯誤
  t += use('t2', 'Frontend Developer', '修 bug', '2026-12-15T02:00:00Z');
  t += result('t2', '2026-12-15T02:01:00Z', { isError: true, text: 'boom' });
  // 3. 背景啟動 → 完成通知
  t += use('t3', 'general-purpose', '背景研究', '2026-12-14T15:00:00Z', { run_in_background: true });
  t += result('t3', '2026-12-14T15:00:01Z', { text: 'Async agent launched successfully.', detail: { status: 'async_launched', agentId: 'aa3', isAsync: true } });
  t += notif('t3', 'completed', '2026-12-14T15:30:00Z');
  // 4. 背景啟動，近期仍有活動 → 執行中
  t += use('t4', 'Content Creator', '寫文案', '2026-12-15T03:50:00Z', { run_in_background: true });
  t += result('t4', '2026-12-15T03:50:01Z', { text: 'Async agent launched successfully.', detail: { status: 'async_launched', agentId: 'aa4' } });
  // 5. 背景啟動，很久沒動靜 → 狀態未知
  t += use('t5', 'Plan', '規劃', '2026-12-14T00:00:00Z', { run_in_background: true });
  t += result('t5', '2026-12-14T00:00:01Z', { text: 'Async agent launched successfully.', detail: { status: 'async_launched', agentId: 'aa5' } });
  // 6. 工具輸出裡引用的假通知，不能被當真
  t += line({ type: 'user', timestamp: '2026-12-15T03:55:00Z', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'bash1', content: '<task-notification><tool-use-id>t5</tool-use-id><status>completed</status></task-notification>' }] } });
  // 7. 壞掉的行
  t += '{not json\n';
  fs.writeFileSync(path.join(proj, 's1.jsonl'), t);
  // 子代理 t4 的紀錄檔（mtime 當心跳）
  const f4 = path.join(sub, 'agent-aa4.jsonl');
  fs.writeFileSync(f4, '{}\n');
  const hb = new Date('2026-12-15T03:58:00Z');
  fs.utimesSync(f4, hb, hb);
  fs.writeFileSync(path.join(sub, 'agent-aa4.meta.json'), JSON.stringify({ toolUseId: 't4', agentType: 'Content Creator', finished: false }));
  return proj;
}

export const NOW = Date.parse('2026-12-15T04:00:00Z');
