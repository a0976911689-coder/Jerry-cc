// 顯示格式：所有外部文字都先跳脫，避免 XSS。
export const TZ = 'Asia/Taipei';
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const fmtNum = (n) => (n === null || n === undefined ? '—' : Number(n).toLocaleString('zh-TW'));
export const fmtUsd = (n) => (n === null || n === undefined ? '—' : `US$${Number(n).toFixed(2)}`);
export const fmtPct = (n) => (n === null || n === undefined ? '尚未評估' : `${n}%`);
export const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('zh-TW', { timeZone: TZ, month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false }) : '—');
export const fmtDur = (ms) => {
  if (!Number.isFinite(ms)) return '—';
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} 秒`;
  if (s < 3600) return `${Math.floor(s / 60)} 分 ${s % 60} 秒`;
  return `${Math.floor(s / 3600)} 小時 ${Math.floor((s % 3600) / 60)} 分`;
};
export const fmtSize = (b) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(1)} KB` : `${(b / 1048576).toFixed(1)} MB`);

export const AGENT_STATUS_CLASS = {
  working: 's-working', meeting: 's-meeting', waiting_approval: 's-approval', waiting: 's-waiting',
  retrying: 's-waiting', budget: 's-approval', queued: 's-queued', paused: 's-offline', offline: 's-offline', unknown: 's-unknown', error: 's-error', done: 's-done', idle: 's-idle',
};
export const TASK_STATUS_CLASS = {
  pending_approval: 's-approval', blocked: 's-waiting', queued: 's-idle', running: 's-working', review: 's-review',
  accepted: 's-done', failed: 's-error', paused: 's-offline', cancelled: 's-offline',
};
export const RUN_STATUS_CLASS = { running: 's-working', completed: 's-done', failed: 's-error', interrupted: 's-error', unknown: 's-unknown' };
export const badge = (cls, label) => `<span class="badge ${cls}">${esc(label)}</span>`;
export const PRIORITY_LABEL = { 1: '高', 2: '中', 3: '低' };
