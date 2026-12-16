// 測試專用的假執行器：不呼叫任何付費 API。依照 behavior 決定寫什麼檔案、回傳成功或失敗。
import fs from 'node:fs';
import path from 'node:path';

export class FakeExecutor {
  constructor(behavior = () => undefined) {
    this.name = 'fake';
    // behavior 回傳 undefined 時用預設：寫一個成果檔、成功、花 0.1 美元
    this.behavior = (task, opts) => behavior(task, opts) || { files: { '成果.md': `測試成果（第 ${this.calls.length} 次呼叫）` }, ok: true, costUsd: 0.1 };
    this.calls = [];
    this.pending = new Map();
  }
  available() { return true; }
  run(task, opts) {
    this.calls.push({ task, opts });
    let killed = false;
    let resolveFn;
    const done = new Promise((resolve) => { resolveFn = resolve; });
    const finish = () => {
      if (killed) return;
      const b = this.behavior(task, opts) || {};
      fs.mkdirSync(opts.workspace, { recursive: true });
      for (const [name, content] of Object.entries(b.files || {})) fs.writeFileSync(path.join(opts.workspace, name), content);
      resolveFn({ ok: b.ok !== false, error: b.error || null, resultText: b.resultText ?? '完成', costUsd: b.costUsd ?? 0.1, tokens: 1000, sessionId: 'fake-session' });
    };
    // 模擬執行器串流回報的工具使用（只有測試用）
    if (opts.onActivity) for (const tool of this.tools || []) opts.onActivity(tool);
    this.pending.set(task.id, finish);
    if (!this.manual) setImmediate(() => { this.pending.delete(task.id); finish(); });
    return { pid: null, done, kill: () => { killed = true; resolveFn({ ok: false, error: '被中止', killed: true }); } };
  }
  /** manual 模式下手動讓某個任務完成 */
  complete(id) { const f = this.pending.get(id); this.pending.delete(id); if (f) f(); }
}
