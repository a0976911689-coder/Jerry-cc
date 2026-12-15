import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { parseCliOutput } from '../server/executor.js';
import { lastToolUse, scanRuns } from '../server/transcripts.js';
import { activityOf, buildOffice } from '../server/status.js';
import { tmpDir, writeProjects, NOW } from './helpers.js';

test('執行器串流輸出：取最後一筆 result 的實際花費', () => {
  const out = [
    JSON.stringify({ type: 'system', subtype: 'init' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Write', input: {} }] } }),
    '{壞掉的行',
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: '完成', total_cost_usd: 0.42, usage: { input_tokens: 10, output_tokens: 5 }, session_id: 's' }),
  ].join('\n');
  const r = parseCliOutput(out);
  assert.equal(r.ok, true);
  assert.equal(r.costUsd, 0.42);
  assert.equal(r.tokens, 15);
  assert.equal(r.resultText, '完成');
  // 舊的單一 JSON 格式也要能解析
  assert.equal(parseCliOutput(JSON.stringify({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, total_cost_usd: 1 })).ok, false);
  assert.equal(parseCliOutput('').ok, false);
});

test('細分活動只依真實工具：搜尋、撰寫、思考', () => {
  assert.equal(activityOf('Grep').id, 'searching');
  assert.equal(activityOf('WebSearch').id, 'searching');
  assert.equal(activityOf('Write').id, 'coding');
  assert.equal(activityOf(null).id, 'thinking');
});

test('執行中的子代理：從它的紀錄檔讀出最近使用的工具', () => {
  const root = tmpDir();
  writeProjects(path.join(root, 'projects'));
  const f = path.join(root, 'projects', 'proj', 's1', 'subagents', 'agent-aa4.jsonl');
  fs.appendFileSync(f, JSON.stringify({ type: 'assistant', timestamp: '2026-12-15T03:58:00Z', message: { content: [{ type: 'text', text: 'x' }, { type: 'tool_use', name: 'WebSearch', input: {} }] } }) + '\n');
  const hb = new Date('2026-12-15T03:58:00Z');
  fs.utimesSync(f, hb, hb);
  assert.equal(lastToolUse(f).name, 'WebSearch');
  assert.equal(lastToolUse(path.join(root, 'nope.jsonl')), null);
  const { runs } = scanRuns(path.join(root, 'projects'), { now: NOW, staleAfterMs: 15 * 60 * 1000 });
  const r = runs.find((x) => x.toolUseId === 't4');
  assert.equal(r.currentTool, 'WebSearch');
  const office = buildOffice([{ id: 'Content Creator', name: 'Content Creator', department: { id: 'marketing' }, source: 'registered' }], runs, { now: NOW });
  const a = office.agents.find((x) => x.id === 'Content Creator');
  assert.equal(a.status, 'working');
  assert.equal(a.activity.id, 'searching');
  assert.equal(a.activity.label, '搜尋資料中');
});
