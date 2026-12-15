// 自動開會：四個階段都是真實任務，由子代理實際產出檔案。
// 1 各自提出觀點 → 2 交叉檢查 → 3 技術總監裁決 → 4 依裁決建立任務
import fs from 'node:fs';
import path from 'node:path';
import { HttpError, DELIVERED } from './tasks.js';

export const MEETING_STATUS = { running: '進行中', done: '已完成', failed: '失敗', cancelled: '已取消' };
const PHASE_LABEL = { 1: '第一階段：提出專業觀點', 2: '第二階段：交叉檢查', 3: '第三階段：技術總監裁決', 4: '第四階段：分配任務' };

function rowToMeeting(r) {
  if (!r) return null;
  return {
    id: r.id, title: r.title, topic: r.topic, participants: JSON.parse(r.participants), directorId: r.director_id,
    status: r.status, statusLabel: MEETING_STATUS[r.status], phase: r.phase, phaseLabel: PHASE_LABEL[r.phase],
    createdAt: r.created_at, finishedAt: r.finished_at, decision: r.decision, plan: r.plan ? JSON.parse(r.plan) : null, error: r.error,
  };
}

/** 從技術總監的 plan.json 取出任務清單，只接受名冊裡存在的員工 */
export function parsePlan(text, agentExists) {
  let data;
  try { data = JSON.parse(text); } catch { return { ok: false, error: 'plan.json 不是合法的 JSON' }; }
  const list = Array.isArray(data) ? data : Array.isArray(data && data.tasks) ? data.tasks : null;
  if (!list) return { ok: false, error: 'plan.json 裡沒有 tasks 陣列' };
  const tasks = [];
  const skipped = [];
  for (const [i, t] of list.slice(0, 20).entries()) {
    const agentId = String((t && (t.agent || t.agentId)) || '').trim();
    const title = String((t && t.title) || '').trim();
    if (!title || !agentId) { skipped.push(`第 ${i + 1} 項缺少 title 或 agent`); continue; }
    if (!agentExists(agentId)) { skipped.push(`第 ${i + 1} 項的員工「${agentId}」不存在`); continue; }
    const hours = Number(t.deadlineHours);
    tasks.push({
      agentId, title: title.slice(0, 200), instructions: String(t.instructions || ''), acceptance: String(t.acceptance || ''),
      priority: [1, 2, 3].includes(Number(t.priority)) ? Number(t.priority) : 2,
      deadlineHours: Number.isFinite(hours) && hours > 0 ? Math.min(hours, 24 * 60) : null,
      dependsOnIndex: Array.isArray(t.dependsOn) ? t.dependsOn.map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < i) : [],
    });
  }
  if (!tasks.length) return { ok: false, error: `沒有可建立的任務${skipped.length ? `（${skipped.join('；')}）` : ''}` };
  return { ok: true, tasks, skipped };
}

export class MeetingService {
  constructor({ db, store, now = () => Date.now(), agentExists, defaultDirector = null }) {
    this.db = db;
    this.store = store;
    this.now = now;
    this.agentExists = agentExists;
    this.defaultDirector = defaultDirector;
    store.onChange((kind, t) => { if (kind === 'task' && t.meetingId) this.advance(t.meetingId); });
  }

  iso() { return new Date(this.now()).toISOString(); }
  get(id) { return rowToMeeting(this.db.prepare('SELECT * FROM meetings WHERE id = ?').get(Number(id))); }
  list() { return this.db.prepare('SELECT * FROM meetings ORDER BY id DESC LIMIT 100').all().map(rowToMeeting); }
  detail(id) {
    const m = this.get(id);
    if (!m) throw new HttpError(404, `找不到會議 #${id}`);
    return { ...m, tasks: this.store.list({ meetingId: m.id }) };
  }

  create({ title, topic, participants, directorId }) {
    title = String(title || '').trim();
    topic = String(topic || '').trim();
    const people = [...new Set((participants || []).map((p) => String(p).trim()).filter(Boolean))];
    if (!title || !topic) throw new HttpError(400, '請填寫會議名稱與議題');
    if (people.length < 2 || people.length > 6) throw new HttpError(400, '與會者需要 2 到 6 位');
    for (const p of people) if (!this.agentExists(p)) throw new HttpError(400, `沒有這位員工：${p}`);
    const director = String(directorId || this.defaultDirector || people[0]);
    if (!this.agentExists(director)) throw new HttpError(400, `沒有這位員工：${director}`);
    const r = this.db.prepare('INSERT INTO meetings (title, topic, participants, director_id, status, phase, created_at) VALUES (?,?,?,?,?,?,?)')
      .run(title, topic, JSON.stringify(people), director, 'running', 1, this.iso());
    const id = Number(r.lastInsertRowid);
    this.store.bossAction('meeting', { note: `會議 #${id}：${title}` });
    for (const p of people) {
      this.store.create({
        title: `【會議 #${id}】${title}：提出觀點`, agentId: p, source: 'meeting', meetingId: id, meetingPhase: 1,
        instructions: `議題：${topic}\n\n請從你的專業角度提出觀點：你建議怎麼做、主要風險、需要誰配合。寫成「觀點.md」。`,
        acceptance: '工作資料夾裡有 觀點.md，內容包含建議、風險、需要的配合',
      });
    }
    this.store.notify('info', `會議 #${id} 開始`, `${title}（${people.length} 位與會）`);
    return this.detail(id);
  }

  cancel(id) {
    const m = this.get(id);
    if (!m) throw new HttpError(404, `找不到會議 #${id}`);
    if (m.status !== 'running') throw new HttpError(409, '會議已結束');
    for (const t of this.store.list({ meetingId: m.id })) {
      if (['queued', 'blocked', 'pending_approval', 'paused'].includes(t.status)) this.store.cancel(t.id, '會議取消');
    }
    this.db.prepare("UPDATE meetings SET status = 'cancelled', finished_at = ? WHERE id = ?").run(this.iso(), m.id);
    return this.get(m.id);
  }

  phaseTasks(m, phase) { return this.store.list({ meetingId: m.id }).filter((t) => t.meetingPhase === phase); }

  fail(m, error) {
    this.db.prepare("UPDATE meetings SET status = 'failed', error = ?, finished_at = ? WHERE id = ?").run(error, this.iso(), m.id);
    this.store.notify('error', `會議 #${m.id} 無法繼續`, error);
  }

  advance(id) {
    const m = this.get(id);
    if (!m || m.status !== 'running') return;
    const cur = this.phaseTasks(m, m.phase);
    if (!cur.length) return;
    if (cur.some((t) => ['failed', 'cancelled'].includes(t.status))) return this.fail(m, `${PHASE_LABEL[m.phase]}有任務失敗或被取消`);
    if (!cur.every((t) => DELIVERED.includes(t.status))) return;

    if (m.phase === 1) {
      this.setPhase(m, 2);
      const ids = cur.map((t) => t.id);
      for (const p of m.participants) {
        this.store.create({
          title: `【會議 #${m.id}】${m.title}：交叉檢查`, agentId: p, source: 'meeting', meetingId: m.id, meetingPhase: 2, dependsOn: ids,
          instructions: `議題：${m.topic}\n\n請閱讀其他與會者的「觀點.md」（在前置任務的資料夾），指出風險、矛盾與更好的做法。寫成「交叉檢查.md」。`,
          acceptance: '工作資料夾裡有 交叉檢查.md，至少回應兩位其他與會者的觀點',
        });
      }
    } else if (m.phase === 2) {
      this.setPhase(m, 3);
      const ids = [...this.phaseTasks(m, 1), ...cur].map((t) => t.id);
      this.store.create({
        title: `【會議 #${m.id}】${m.title}：裁決`, agentId: m.directorId, source: 'meeting', meetingId: m.id, meetingPhase: 3, dependsOn: ids,
        instructions: `議題：${m.topic}\n\n你是技術總監。請閱讀所有與會者的「觀點.md」與「交叉檢查.md」，做出裁決：\n1. 寫「決策紀錄.md」：最後採用的方案、理由、被否決的選項、風險與對策。\n2. 寫「plan.json」：{"tasks":[{"agent":"員工名稱（必須是與會者或公司名冊裡的英文名稱）","title":"任務名稱","instructions":"要做什麼","acceptance":"驗收標準","deadlineHours":24,"priority":2,"dependsOn":[前面任務的索引]}]}，最多 8 項。`,
        acceptance: '工作資料夾裡有 決策紀錄.md 與合法的 plan.json',
      });
    } else if (m.phase === 3) {
      const decisionTask = cur[0];
      const dir = this.store.workspaceFor(decisionTask.id);
      const readIf = (f) => { const p = path.join(dir, f); return fs.existsSync(p) ? fs.readFileSync(p, 'utf8') : null; };
      const decision = readIf('決策紀錄.md');
      const planText = readIf('plan.json');
      if (!decision || !planText) return this.fail(m, '技術總監沒有交出 決策紀錄.md 或 plan.json');
      const plan = parsePlan(planText, this.agentExists);
      if (!plan.ok) return this.fail(m, plan.error);
      const created = [];
      for (const t of plan.tasks) {
        const task = this.store.create({
          title: t.title, instructions: `${t.instructions}\n\n（來自會議 #${m.id}「${m.title}」的決議，決策紀錄見任務 #${decisionTask.id}）`,
          acceptance: t.acceptance, agentId: t.agentId, priority: t.priority, source: 'system',
          dueAt: t.deadlineHours ? new Date(this.now() + t.deadlineHours * 3600e3).toISOString() : null,
          dependsOn: [decisionTask.id, ...t.dependsOnIndex.map((i) => created[i]).filter(Boolean)],
        });
        created.push(task.id);
      }
      this.db.prepare("UPDATE meetings SET status = 'done', phase = 4, decision = ?, plan = ?, finished_at = ? WHERE id = ?")
        .run(decision, JSON.stringify({ tasks: plan.tasks, createdTaskIds: created, skipped: plan.skipped }), this.iso(), m.id);
      this.store.notify('approval', `會議 #${m.id} 已做出決議`, `建立 ${created.length} 項任務${plan.skipped.length ? `，略過 ${plan.skipped.length} 項` : ''}。系統產生的任務需要你批准才會開始。`);
    }
  }

  setPhase(m, phase) {
    this.db.prepare('UPDATE meetings SET phase = ? WHERE id = ?').run(phase, m.id);
  }
}
