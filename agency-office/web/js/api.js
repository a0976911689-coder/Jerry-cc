// 與後端溝通：GET / POST（寫入一律帶 X-Agency-Request 標頭）與 SSE 即時推送。
export class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function handle(res) {
  let data = null;
  try { data = await res.json(); } catch { /* 非 JSON */ }
  if (!res.ok) throw new ApiError(res.status, (data && data.error) || `伺服器回應 ${res.status}`);
  return data;
}

export const api = {
  get: (path) => fetch(path, { cache: 'no-store' }).then(handle),
  post: (path, body = {}) => fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-agency-request': '1' },
    body: JSON.stringify(body),
  }).then(handle),
  text: async (path) => {
    const res = await fetch(path, { cache: 'no-store' });
    if (!res.ok) {
      let msg = `伺服器回應 ${res.status}`;
      try { msg = (await res.json()).error || msg; } catch { /* 略 */ }
      throw new ApiError(res.status, msg);
    }
    return { text: await res.text(), modified: res.headers.get('x-deliverable-modified') === '1', type: res.headers.get('content-type') };
  },
};

/** 連上 /api/stream；斷線時瀏覽器會自動重連 */
export function connectStream({ onSnapshot, onNotification, onState }) {
  const es = new EventSource('/api/stream');
  es.addEventListener('open', () => onState('live'));
  es.addEventListener('error', () => onState(es.readyState === EventSource.CLOSED ? 'closed' : 'retry'));
  es.addEventListener('snapshot', (e) => { try { onSnapshot(JSON.parse(e.data)); } catch (err) { console.error(err); } });
  es.addEventListener('notification', (e) => { try { onNotification(JSON.parse(e.data)); } catch (err) { console.error(err); } });
  return es;
}
