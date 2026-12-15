// 讀取 .claude/agents/*.md，建立「員工名冊」。
// 只讀檔，不修改任何既有子代理。
import fs from 'node:fs';
import path from 'node:path';

// 檔名前綴 → 3D 辦公室部門
const DEPARTMENTS = [
  { id: 'engineering', name: '工程研發部門', prefixes: ['engineering', 'unity', 'unreal', 'godot', 'roblox', 'game', 'xr', 'visionos', 'macos', 'terminal', 'lsp', 'blender', 'level', 'narrative', 'technical'] },
  { id: 'qa', name: '品質測試中心', prefixes: ['testing'] },
  { id: 'security', name: '伺服器及系統監控中心', prefixes: ['security', 'compliance', 'blockchain', 'identity'] },
  { id: 'marketing', name: '行銷企劃部門', prefixes: ['marketing', 'paid', 'sales', 'social', 'seo', 'content'] },
  { id: 'design', name: '設計美術部門', prefixes: ['design'] },
  { id: 'data', name: '數據分析部門', prefixes: ['data', 'gis', 'analytics', 'finance', 'academic'] },
  { id: 'pmo', name: '專案管理中心', prefixes: ['project', 'product', 'agents', 'studio', 'workflow'] },
  { id: 'support', name: '客戶服務部門', prefixes: ['support', 'customer', 'healthcare', 'legal', 'hr'] },
];
export const OTHER_DEPARTMENT = { id: 'specialist', name: '專業顧問部門' };

// Claude Code 內建、沒有 .md 定義檔的代理
export const BUILT_IN_AGENTS = {
  'general-purpose': { title: '通用助理', description: '內建通用代理：研究、搜尋與多步驟任務' },
  'Explore': { title: '資料搜尋員', description: '內建唯讀搜尋代理' },
  'Plan': { title: '架構規劃師', description: '內建規劃代理' },
  'claude-code-guide': { title: '產品說明員', description: '內建 Claude Code 說明代理' },
  'statusline-setup': { title: '狀態列設定員', description: '內建設定代理' },
  'web-fetch': { title: '網頁讀取員', description: '內建網頁讀取代理' },
  'fork': { title: '分身', description: '主代理的分身' },
};

export function departmentFor(fileBase) {
  const prefix = String(fileBase).split('-')[0].toLowerCase();
  for (const d of DEPARTMENTS) if (d.prefixes.includes(prefix)) return { id: d.id, name: d.name };
  return { ...OTHER_DEPARTMENT };
}

export function listDepartments() {
  return [...DEPARTMENTS.map(({ id, name }) => ({ id, name })), { ...OTHER_DEPARTMENT }];
}

// 解析開頭 --- 之間的簡易 YAML（key: value 單行）
export function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return null;
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[kv[1]] = v;
  }
  return out;
}

/**
 * @returns {{agents: object[], problems: {file:string, reason:string}[]}}
 */
export function loadRegistry(agentsDir) {
  const agents = [];
  const problems = [];
  let files = [];
  try {
    files = fs.readdirSync(agentsDir).filter((f) => f.endsWith('.md')).sort();
  } catch (err) {
    problems.push({ file: agentsDir, reason: `無法讀取子代理資料夾：${err.code || err.message}` });
  }
  const seen = new Set();
  for (const file of files) {
    const full = path.join(agentsDir, file);
    let fm = null;
    try {
      fm = parseFrontmatter(fs.readFileSync(full, 'utf8'));
    } catch (err) {
      problems.push({ file, reason: `讀取失敗：${err.code || err.message}` });
      continue;
    }
    if (!fm || !fm.name) {
      problems.push({ file, reason: '缺少 name 欄位，無法註冊' });
      continue;
    }
    if (seen.has(fm.name)) {
      problems.push({ file, reason: `name「${fm.name}」重複，已略過` });
      continue;
    }
    seen.add(fm.name);
    const base = file.replace(/\.md$/, '');
    agents.push({
      id: fm.name,
      name: fm.name,
      file,
      source: 'registered',
      department: departmentFor(base),
      description: fm.description || '',
      emoji: fm.emoji || '',
      color: fm.color || '',
      vibe: fm.vibe || '',
      tools: fm.tools || '',
    });
  }
  return { agents, problems };
}

export function builtInAgent(type) {
  const b = BUILT_IN_AGENTS[type];
  return {
    id: type,
    name: type,
    file: null,
    source: b ? 'built-in' : 'unregistered',
    department: { ...OTHER_DEPARTMENT },
    description: b ? b.description : '執行紀錄中出現，但沒有對應的定義檔',
    title: b ? b.title : '',
    emoji: '',
    color: '',
    vibe: '',
    tools: '',
  };
}
