import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadRegistry } from '../server/registry.js';
import { scanRuns } from '../server/transcripts.js';
import { buildOffice, taipeiDay } from '../server/status.js';
import { tmpDir, writeAgents, writeProjects, NOW } from './helpers.js';

const root = tmpDir();
writeAgents(path.join(root, 'agents'));
writeProjects(path.join(root, 'projects'));
const reg = loadRegistry(path.join(root, 'agents'));
const { runs } = scanRuns(path.join(root, 'projects'), { now: NOW });
const office = buildOffice(reg.agents, runs, { now: NOW });
const a = Object.fromEntries(office.agents.map((x) => [x.id, x]));

test('台灣時區換日', () => {
  assert.equal(taipeiDay('2026-12-14T15:59:59Z'), '2026-12-14');
  assert.equal(taipeiDay('2026-12-14T16:00:00Z'), '2026-12-15');
});

test('員工狀態只由紀錄決定', () => {
  assert.equal(a['Content Creator'].status, 'working');
  assert.equal(a['Frontend Developer'].status, 'error', '最新一次失敗 → 異常');
  assert.equal(a['Plan'].status, 'unknown');
  assert.equal(a['Plan'].source, 'built-in');
  assert.equal(a['general-purpose'].status, 'idle', '完成在台灣 12/14 23:30，不算今天 → 待命');
});

test('總覽數字', () => {
  const s = office.summary;
  assert.equal(s.totalAgents, 4);
  assert.equal(s.working, 1);
  assert.equal(s.unknown, 1);
  assert.equal(s.error, 1);
  assert.equal(s.completedToday, 1);
  assert.equal(s.failedToday, 1);
  assert.equal(s.tokensToday, 1200);
  assert.equal(s.offline, null);
  assert.equal(s.waitingApproval, null);
  assert.equal(s.costToday, null);
});

test('舊的「狀態未知」不會蓋過之後的成功', () => {
  const runs2 = [
    { toolUseId: 'u1', agentType: 'Plan', status: 'unknown', startedAt: '2026-09-01T00:00:00Z' },
    { toolUseId: 'u2', agentType: 'Plan', status: 'completed', startedAt: '2026-12-01T00:00:00Z', endedAt: '2026-12-01T00:10:00Z' },
  ];
  const o = buildOffice([], runs2, { now: NOW });
  assert.equal(o.agents[0].status, 'idle');
});
