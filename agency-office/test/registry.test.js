import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { loadRegistry, parseFrontmatter, departmentFor } from '../server/registry.js';
import { tmpDir, writeAgents } from './helpers.js';

test('解析 frontmatter（含引號）', () => {
  assert.deepEqual(parseFrontmatter('---\nname: A\ndescription: "B"\n---\nx'), { name: 'A', description: 'B' });
  assert.equal(parseFrontmatter('沒有'), null);
});

test('名冊：只註冊有 name 的 .md，重複與壞檔列為問題', () => {
  const dir = path.join(tmpDir(), 'agents');
  writeAgents(dir);
  const { agents, problems } = loadRegistry(dir);
  assert.deepEqual(agents.map((a) => a.id).sort(), ['Content Creator', 'Frontend Developer']);
  assert.equal(problems.length, 2);
  assert.ok(problems.some((p) => p.file === 'broken.md'));
  assert.ok(problems.some((p) => /重複/.test(p.reason)), '同名定義只註冊一次');
  const fe = agents.find((a) => a.id === 'Frontend Developer');
  assert.equal(fe.department.name, '工程研發部門');
  assert.equal(fe.emoji, '🖥️');
});

test('資料夾不存在時回報問題而不是當掉', () => {
  const { agents, problems } = loadRegistry('/no/such/dir');
  assert.equal(agents.length, 0);
  assert.equal(problems.length, 1);
});

test('部門對應', () => {
  assert.equal(departmentFor('marketing-x').name, '行銷企劃部門');
  assert.equal(departmentFor('zzz-x').name, '專業顧問部門');
});
