import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanRuns } from '../server/transcripts.js';
import { tmpDir, writeProjects, NOW } from './helpers.js';

const dir = tmpDir();
writeProjects(dir);
const { runs } = scanRuns(dir, { now: NOW, staleAfterMs: 15 * 60 * 1000 });
const by = Object.fromEntries(runs.map((r) => [r.toolUseId, r]));

test('同步完成：狀態、token、耗時、交付紀錄都來自紀錄', () => {
  assert.equal(by.t1.status, 'completed');
  assert.equal(by.t1.totalTokens, 1200);
  assert.equal(by.t1.durationMs, 300000);
  assert.match(by.t1.evidence, /首頁完成/);
});

test('錯誤結果標為失敗', () => assert.equal(by.t2.status, 'failed'));

test('背景任務以完成通知結案', () => {
  assert.equal(by.t3.status, 'completed');
  assert.equal(by.t3.endedAt, '2026-12-14T15:30:00Z');
  assert.equal(by.t3.totalTokens, null, '沒有 token 紀錄就是 null，不補數字');
});

test('背景任務仍有活動 → 執行中', () => {
  assert.equal(by.t4.status, 'running');
  assert.equal(by.t4.lastActivityAt, '2026-12-15T03:58:00.000Z');
});

test('背景任務長時間無活動 → 狀態未知；工具輸出裡的假通知不算', () => {
  assert.equal(by.t5.status, 'unknown');
});

test('壞掉的行不影響其他紀錄', () => assert.equal(runs.length, 5));

import fs from 'node:fs';
import path from 'node:path';
import { use, result } from './helpers.js';

test('增量讀取：只解析新增內容，半行等下次', () => {
  const d = tmpDir();
  const proj = writeProjects(d);
  const cache = new Map();
  const file = path.join(proj, 's1.jsonl');
  assert.equal(scanRuns(d, { now: NOW, cache }).runs.length, 5);
  const add = use('t10', 'Plan', '增量', '2026-12-15T03:59:00Z');
  fs.appendFileSync(file, add.slice(0, 30));
  assert.equal(scanRuns(d, { now: NOW, cache }).runs.length, 5, '半行不解析');
  fs.appendFileSync(file, add.slice(30) + result('t10', '2026-12-15T03:59:30Z'));
  const r = scanRuns(d, { now: NOW, cache }).runs;
  assert.equal(r.length, 6);
  assert.equal(r.find((x) => x.toolUseId === 't10').status, 'completed');
  fs.writeFileSync(file, use('t11', 'Plan', '重寫', '2026-12-15T03:59:00Z'));
  assert.deepEqual(scanRuns(d, { now: NOW, cache }).runs.map((x) => x.toolUseId), ['t11'], '檔案變小就整個重讀');
});

test('時間格式壞掉不會當掉，也不會卡在執行中', () => {
  const d = tmpDir();
  const proj = path.join(d, 'p');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'x.jsonl'), use('tb', 'Plan', '壞時間', 'not-a-date'));
  const [r] = scanRuns(d, { now: NOW }).runs;
  assert.equal(r.status, 'unknown');
  assert.equal(r.lastActivityAt, null);
});
