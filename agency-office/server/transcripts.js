// 從 Claude Code 對話紀錄（.jsonl）萃取「子代理真實執行事件」。
// 一次 Agent 工具呼叫 = 一筆 run。狀態只依紀錄判斷，不做任何推測性美化。
import fs from 'node:fs';
import path from 'node:path';

const SUMMARY_MAX = 160;

function safeJson(line) {
  try { return JSON.parse(line); } catch { return null; }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((b) => (typeof b === 'string' ? b : b && b.type === 'text' ? b.text : '')).join('\n');
  }
  return '';
}

function clip(s, n = SUMMARY_MAX) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n) + '…' : t;
}

/** 找出所有要掃描的紀錄檔：主對話與子代理對話。 */
export function listTranscriptFiles(projectsDir) {
  const out = { transcripts: [], metas: [] };
  let projects = [];
  try { projects = fs.readdirSync(projectsDir, { withFileTypes: true }); } catch { return out; }
  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const pdir = path.join(projectsDir, p.name);
    let entries = [];
    try { entries = fs.readdirSync(pdir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(pdir, e.name);
      if (e.isFile() && e.name.endsWith('.jsonl')) {
        out.transcripts.push({ project: p.name, session: e.name.replace(/\.jsonl$/, ''), file: full, kind: 'main' });
      } else if (e.isDirectory()) {
        const sub = path.join(full, 'subagents');
        let subs = [];
        try { subs = fs.readdirSync(sub); } catch { continue; }
        for (const s of subs) {
          const sf = path.join(sub, s);
          if (s.endsWith('.meta.json')) out.metas.push({ project: p.name, session: e.name, file: sf, agentId: s.replace(/^agent-/, '').replace(/\.meta\.json$/, '') });
          else if (s.endsWith('.jsonl')) out.transcripts.push({ project: p.name, session: e.name, file: sf, kind: 'subagent', agentId: s.replace(/^agent-/, '').replace(/\.jsonl$/, '') });
        }
      }
    }
  }
  return out;
}

/** 解析單一 .jsonl：回傳 Agent 呼叫的開始與結果事件。 */
export function parseTranscript(text, ctx = {}) {
  const starts = [];
  const results = [];
  const notifications = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    const o = safeJson(line);
    if (!o) continue;
    // 背景代理完成時，系統會送來 <task-notification>。只認系統注入的位置
    // （attachment 或使用者訊息本身），不認工具輸出裡被引用的文字。
    const notifText = o.type === 'attachment' && o.attachment && typeof o.attachment.prompt === 'string'
      ? o.attachment.prompt
      : o.type === 'user' && o.message && typeof o.message.content === 'string' ? o.message.content : '';
    if (notifText.trimStart().startsWith('<task-notification>')) {
      const id = /<tool-use-id>([^<]+)<\/tool-use-id>/.exec(notifText);
      const st = /<status>([^<]+)<\/status>/.exec(notifText);
      if (id && st) notifications.push({ toolUseId: id[1].trim(), status: st[1].trim(), at: o.timestamp || null, text: notifText });
    }
    if (!o.message) continue;
    const content = o.message.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'tool_use' && (b.name === 'Agent' || b.name === 'Task')) {
        const input = b.input || {};
        starts.push({
          toolUseId: b.id,
          agentType: input.subagent_type || 'general-purpose',
          description: clip(input.description || '', 80),
          // 未指定時由執行環境決定，記為 null（未知），不猜。
          background: typeof input.run_in_background === 'boolean' ? input.run_in_background : null,
          startedAt: o.timestamp || null,
          sessionId: o.sessionId || ctx.session || null,
          project: ctx.project || null,
          spawnedBy: ctx.kind === 'subagent' ? ctx.agentId : 'main',
        });
      } else if (b.type === 'tool_result' && b.tool_use_id) {
        const r = o.toolUseResult && typeof o.toolUseResult === 'object' ? o.toolUseResult : null;
        results.push({
          toolUseId: b.tool_use_id,
          endedAt: o.timestamp || null,
          isError: Boolean(b.is_error),
          text: textOf(b.content),
          detail: r && ('agentType' in r || 'agentId' in r || 'totalTokens' in r) ? r : null,
        });
      }
    }
  }
  return { starts, results, notifications };
}

function toMs(v) {
  const n = typeof v === 'number' ? v : Date.parse(v);
  return Number.isFinite(n) ? n : 0;
}

/**
 * 只讀取檔案新增的部分（依大小與修改時間快取），紀錄檔變大時不必每次全讀。
 * 檔案變小（被重寫）就整個重新解析。只處理到最後一個換行，半行留到下次。
 */
export function readIncremental(t, cache) {
  const st = fs.statSync(t.file);
  let c = cache.get(t.file);
  if (c && c.size === st.size && c.mtimeMs === st.mtimeMs) return c;
  if (!c || st.size < c.offset) c = { offset: 0, starts: [], results: [], notifications: [] };
  const fd = fs.openSync(t.file, 'r');
  try {
    const len = st.size - c.offset;
    const buf = Buffer.alloc(len);
    let read = 0;
    while (read < len) {
      const n = fs.readSync(fd, buf, read, len - read, c.offset + read);
      if (n === 0) break;
      read += n;
    }
    const lastNl = buf.lastIndexOf(10, read - 1);
    if (lastNl >= 0) {
      const chunk = buf.subarray(0, lastNl + 1).toString('utf8');
      const p = parseTranscript(chunk, t);
      c = {
        offset: c.offset + lastNl + 1,
        starts: c.starts.concat(p.starts),
        results: c.results.concat(p.results),
        notifications: c.notifications.concat(p.notifications),
      };
    }
  } finally {
    fs.closeSync(fd);
  }
  c.size = st.size;
  c.mtimeMs = st.mtimeMs;
  cache.set(t.file, c);
  return c;
}

function notificationStatus(s) {
  if (/^completed$/i.test(s)) return 'completed';
  if (/fail|error/i.test(s)) return 'failed';
  if (/kill|stop|cancel|interrupt/i.test(s)) return 'interrupted';
  return null;
}

function classifyResult(res) {
  const d = res.detail;
  const text = res.text || '';
  if (res.isError) return /interrupt/i.test(text) ? 'interrupted' : 'failed';
  if (d && d.status) {
    if (d.status === 'completed') return 'completed';
    if (/launch|async|background|running/i.test(d.status)) return 'launched';
    if (/fail|error/i.test(d.status)) return 'failed';
    if (/interrupt|cancel|kill|stop/i.test(d.status)) return 'interrupted';
  }
  if (/\[Request interrupted|interrupted by user/i.test(text)) return 'interrupted';
  if (/running in the background|launched in the background|async agent launched/i.test(text)) return 'launched';
  return 'completed';
}

/**
 * 掃描整個 projects 資料夾，回傳所有 runs。
 * @param {string} projectsDir
 * @param {{now?: number, staleAfterMs?: number}} opts
 */
export function scanRuns(projectsDir, opts = {}) {
  const now = opts.now ?? Date.now();
  const staleAfterMs = opts.staleAfterMs ?? 15 * 60 * 1000;
  const { transcripts, metas } = listTranscriptFiles(projectsDir);

  const startMap = new Map();
  const resultMap = new Map();
  const notifMap = new Map();
  const fileErrors = [];
  const agentFileMtime = new Map();
  const agentFiles = new Map();

  const cache = opts.cache || new Map();
  const live = new Set();
  for (const t of transcripts) {
    live.add(t.file);
    let parsed;
    try { parsed = readIncremental(t, cache); } catch (err) { fileErrors.push({ file: t.file, reason: err.code || err.message }); continue; }
    if (t.kind === 'subagent') { agentFileMtime.set(t.agentId, parsed.mtimeMs); agentFiles.set(t.agentId, t.file); }
    const { starts, results, notifications } = parsed;
    for (const s of starts) if (!startMap.has(s.toolUseId)) startMap.set(s.toolUseId, s);
    for (const r of results) resultMap.set(r.toolUseId, r);
    for (const n of notifications) notifMap.set(n.toolUseId, n);
  }

  for (const f of cache.keys()) if (!live.has(f)) cache.delete(f);

  const metaByToolUse = new Map();
  for (const m of metas) {
    const o = safeJson(fs.existsSync(m.file) ? fs.readFileSync(m.file, 'utf8') : 'null');
    if (o && o.toolUseId) metaByToolUse.set(o.toolUseId, { ...o, agentId: m.agentId });
  }

  const runs = [];
  for (const s of startMap.values()) {
    const res = resultMap.get(s.toolUseId) || null;
    const meta = metaByToolUse.get(s.toolUseId) || null;
    const agentId = (res && res.detail && res.detail.agentId) || (meta && meta.agentId) || null;
    const startMs = toMs(s.startedAt);
    // 時間無法解析時當作 0（沒有活動證據），不會因 NaN 卡在「執行中」。
    const lastActivityMs = Math.max(agentId && agentFileMtime.has(agentId) ? toMs(agentFileMtime.get(agentId)) : 0, startMs);
    const lastActivityIso = lastActivityMs ? new Date(lastActivityMs).toISOString() : null;

    let status;
    let endedAt = null;
    let evidence = '';
    if (res) {
      status = classifyResult(res);
      endedAt = res.endedAt;
      evidence = clip((res.detail && res.detail.handbackReport && res.detail.handbackReport.text) || res.text);
    } else {
      status = 'running';
    }
    if (status === 'launched') {
      // 背景任務：以完成通知為準，其次看 meta.finished
      const notif = notifMap.get(s.toolUseId);
      const ns = notif && notificationStatus(notif.status);
      if (ns) {
        status = ns;
        endedAt = notif.at;
        const summary = /<summary>([\s\S]*?)<\/summary>/.exec(notif.text);
        evidence = clip(summary ? summary[1] : evidence);
      } else if (meta && meta.finished === true) { status = 'completed'; endedAt = lastActivityIso; }
      else status = 'running';
    }
    if (status === 'running' && meta && meta.finished === true) {
      status = 'completed';
      endedAt = lastActivityIso;
    }
    if (status === 'running' && now - lastActivityMs > staleAfterMs) status = 'unknown';

    const d = res && res.detail;
    // 執行中的子代理：讀它自己紀錄檔的最後一段，取得「最近一次使用的工具」（真實活動，不猜）
    const tool = status === 'running' && agentId && agentFiles.has(agentId) ? lastToolUse(agentFiles.get(agentId)) : null;
    runs.push({
      toolUseId: s.toolUseId,
      agentType: s.agentType,
      agentId,
      description: s.description,
      background: s.background,
      project: s.project,
      sessionId: s.sessionId,
      spawnedBy: s.spawnedBy,
      startedAt: s.startedAt,
      endedAt,
      lastActivityAt: lastActivityIso,
      status,
      durationMs: d && Number.isFinite(d.totalDurationMs) ? d.totalDurationMs : (toMs(endedAt) && startMs ? toMs(endedAt) - startMs : null),
      totalTokens: d && Number.isFinite(d.totalTokens) ? d.totalTokens : null,
      toolUseCount: d && Number.isFinite(d.totalToolUseCount) ? d.totalToolUseCount : null,
      model: (d && d.resolvedModel) || (meta && meta.model) || null,
      evidence,
      currentTool: tool ? tool.name : null,
      currentToolAt: tool ? tool.at : null,
    });
  }
  runs.sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  return { runs, fileErrors, transcriptCount: transcripts.length };
}

/** 讀紀錄檔最後 64KB，找最近一次 tool_use 的工具名稱 */
export function lastToolUse(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 65536);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, size - len);
    const lines = buf.toString('utf8').split('\n');
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!line.includes('"tool_use"')) continue;
      const o = safeJson(line);
      const content = o && o.message && Array.isArray(o.message.content) ? o.message.content : [];
      for (let j = content.length - 1; j >= 0; j--) {
        if (content[j] && content[j].type === 'tool_use' && content[j].name) return { name: String(content[j].name), at: o.timestamp || null };
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch { /* 略 */ }
  }
}
