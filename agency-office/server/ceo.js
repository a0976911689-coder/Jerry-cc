// 執行長派工：plan_mode 的任務（例如「執行長每日派工」）交付後，系統讀它的 plan.json，建立下一批真實任務。
// - 下一批要不要逐件批准：任務的 plan_auto（只有老闆本人建立時能開）決定；預設要批准。
// - plan.json 某一項標 "plan": true，代表那一項也是派工／審查任務，交付後再接下一輪（例如各部門互相批判後，執行長決定是否還要修改）。
// - 連續輪數有上限（MAX_PLAN_DEPTH），避免無限派工；每日預算上限照常生效。
// - plan.json 的 tasks 為空陣列，代表執行長判定全部完成，不再派工。
import { DELIVERED, safeReadFile } from './tasks.js';
import { parsePlan } from './meetings.js';

export const MAX_PLAN_DEPTH = 4;
/** 一條派工鏈（從第一件派工任務算起）最多自動建立幾件免批准任務；超過的一律要老闆批准 */
export const MAX_CHAIN_AUTO_TASKS = 40;

export class CeoPlanner {
  constructor({ db, store, agentExists, now = () => Date.now() }) {
    this.db = db;
    this.store = store;
    this.agentExists = agentExists;
    this.now = now;
    store.onChange((kind, t) => {
      if (kind !== 'task' || !t || !t.planMode || !DELIVERED.includes(t.status)) return;
      try { this.expand(t); } catch (err) { this.store.notify('error', `執行長派工 #${t.id} 無法建立下一批任務`, err.message, { taskId: t.id }); }
    });
  }

  done(taskId, result) {
    this.db.prepare('INSERT OR IGNORE INTO plan_runs (task_id, at, result) VALUES (?,?,?)').run(taskId, new Date(this.now()).toISOString(), result);
  }

  expand(t) {
    if (this.db.prepare('SELECT 1 FROM plan_runs WHERE task_id = ?').get(t.id)) return; // 同一件只展開一次（重做或驗收不重複派工）
    const dir = this.store.workspaceFor(t.id);
    let text = null;
    try { text = safeReadFile(dir, 'plan.json', 256 * 1024).toString('utf8'); } catch { /* 沒交 */ }
    if (!text) {
      this.done(t.id, 'no-plan');
      this.store.notify('warning', `執行長派工 #${t.id} 沒有交出 plan.json`, '這一輪沒有建立新任務。', { taskId: t.id });
      return;
    }
    let raw;
    try { raw = JSON.parse(text); } catch { raw = null; }
    const list = raw && (Array.isArray(raw) ? raw : raw.tasks);
    if (Array.isArray(list) && list.length === 0) {
      this.done(t.id, 'all-ok');
      this.store.notify('info', `執行長判定這一輪工作全部完成（任務 #${t.id}）`, '沒有再派新任務。成果請到「交付物」驗收。', { taskId: t.id });
      return;
    }
    const plan = parsePlan(text, this.agentExists);
    if (!plan.ok) { this.done(t.id, `error: ${plan.error}`); throw new Error(plan.error); }
    const depth = (t.triggerDepth || 0) + 1;
    const root = t.planRoot || t.id;
    const chainCount = this.db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE plan_root = ?').get(root).n;
    const auto = Boolean(t.planAuto) && chainCount + plan.tasks.length <= MAX_CHAIN_AUTO_TASKS;
    let roundsLeft = 1; // 每一輪只允許一項「再開下一輪」，避免派工數量指數成長
    const byIndex = new Map();
    const created = [];
    const skipped = [...plan.skipped];
    for (const p of plan.tasks) {
      const lost = p.dependsOnIndex.filter((i) => !byIndex.has(i));
      if (lost.length) { skipped.push(`第 ${p.index + 1} 項依賴的項目沒有建立`); continue; }
      const nextRound = p.plan && depth < MAX_PLAN_DEPTH && roundsLeft > 0;
      if (nextRound) roundsLeft -= 1;
      else if (p.plan && depth < MAX_PLAN_DEPTH) skipped.push(`第 ${p.index + 1} 項也要求再開一輪，但每輪只允許一項，改成一般任務`);
      if (p.plan && depth >= MAX_PLAN_DEPTH) skipped.push(`第 ${p.index + 1} 項要再開一輪，但已達 ${MAX_PLAN_DEPTH} 輪上限，改成一般任務，請老闆決定是否繼續`);
      // 參考檔：只接受同一條派工鏈裡、已交付的任務；鏈的第一件（放品牌資料）一律附上
      const refs = [];
      for (const id of [root, ...(p.refs || [])]) {
        if (id === t.id || refs.includes(id)) continue;
        const r = this.db.prepare('SELECT id, status, plan_root FROM tasks WHERE id = ?').get(id);
        if (!r || !(r.id === root || r.plan_root === root) || !DELIVERED.includes(r.status)) { if (id !== root) skipped.push(`第 ${p.index + 1} 項的參考任務 #${id} 不在這條派工鏈或還沒交付，未附上`); continue; }
        refs.push(id);
      }
      const task = this.store.create({
        title: p.title, agentId: p.agentId, priority: p.priority, acceptance: p.acceptance,
        instructions: `${p.instructions}\n\n（執行長派工：來自任務 #${t.id}「${t.title}」）${nextRound ? `\n\n${PLAN_FORMAT}` : ''}`,
        source: 'system', requiresApproval: !auto, planMode: nextRound, planAuto: nextRound && auto, planRoot: root,
        triggerDepth: depth,
        dueAt: p.deadlineHours ? new Date(this.now() + p.deadlineHours * 3600e3).toISOString() : null,
        dependsOn: [t.id, ...refs, ...p.dependsOnIndex.map((i) => byIndex.get(i))],
      });
      byIndex.set(p.index, task.id);
      created.push(task.id);
    }
    this.done(t.id, JSON.stringify({ created, skipped }));
    if (t.planAuto && !auto) skipped.push(`這條派工鏈自動建立的任務會超過 ${MAX_CHAIN_AUTO_TASKS} 件上限，這一批改成要老闆批准`);
    this.store.notify(auto ? 'info' : 'approval', `執行長派工 #${t.id}：建立 ${created.length} 項任務`,
      `${auto ? '老闆已授權這一批直接開始（受每日預算限制）。' : '需要你批准才會開始。'}${skipped.length ? ` 略過：${skipped.join('；')}` : ''}`, { taskId: t.id });
  }
}

/** 交給派工／審查任務的 plan.json 格式說明 */
export const PLAN_FORMAT = [
  '## 派工格式（一定要交）',
  '在工作資料夾寫「plan.json」：{"tasks":[{"agent":"員工英文名稱（必須在公司名冊裡）","title":"任務名稱","instructions":"要做什麼、參考哪些前置成果","acceptance":"驗收標準","deadlineHours":24,"priority":2,"dependsOn":[本清單前面項目的索引，從 0 開始],"refs":[要附給員工參考的舊任務編號],"plan":false}]}，最多 20 項。',
  '- "refs"：修改或批判舊成果時，一定要列出原任務編號（例如 [3, 8]），系統才會把原檔副本放進員工的「_前置成果」資料夾；只能列這條派工鏈裡已交付的任務。第一件派工任務的成果（品牌資料）會自動附上。',
  '- "plan": true 只給「審查／決定下一步」的項目：它交付後系統會依它的 plan.json 再派下一輪。',
  '- 判定全部合格、不需要再做事時，plan.json 寫 {"tasks":[]}。',
  '- 另寫「執行長報告.md」：這一輪派了什麼、為什麼、預估花費。',
].join('\n');
