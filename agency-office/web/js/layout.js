// 辦公室平面配置：三層樓、各區域位置、座位分配。座標單位約為公尺，原點在樓層中心。
export const FLOOR_W = 64;
export const FLOOR_D = 44;
export const FLOOR_GAP = 10; // 「全部樓層」模式下每層的高度間距

export const FLOORS = [
  { id: 1, name: '1F 大廳與管理' },
  { id: 2, name: '2F 研發與系統' },
  { id: 3, name: '3F 創意與商務' },
];

// kind: desk（部門座位）、room（功能區）
export const ZONES = [
  // 1F
  { id: 'reception', floor: 1, name: '入口／接待', x0: -32, z0: 8, x1: -16, z1: 22, color: '#e8dcc8', kind: 'room' },
  { id: 'lounge', floor: 1, name: '休息區', x0: -32, z0: -22, x1: -14, z1: -6, color: '#d9ead3', kind: 'room' },
  { id: 'meeting', floor: 1, name: '會議室', x0: -10, z0: -22, x1: 16, z1: -6, color: '#e4dcf3', kind: 'room' },
  { id: 'ceo', floor: 1, name: 'CEO 室', x0: 18, z0: -22, x1: 32, z1: -6, color: '#f3e3c3', kind: 'room' },
  { id: 'showcase', floor: 1, name: '成果展示區', x0: -14, z0: 8, x1: 4, z1: 22, color: '#f6efd9', kind: 'room' },
  { id: 'support', floor: 1, name: '客戶服務部門', x0: -12, z0: -4, x1: 14, z1: 6, color: '#dbe9f4', kind: 'desk', dept: 'support' },
  { id: 'pmo', floor: 1, name: '專案管理中心', x0: 6, z0: 8, x1: 32, z1: 22, color: '#f4dede', kind: 'desk', dept: 'pmo' },
  // 2F
  { id: 'security', floor: 2, name: '伺服器及系統監控中心', x0: -32, z0: -22, x1: -18, z1: -5, color: '#d5dbe6', kind: 'desk', dept: 'security', reserveBottom: 3.2 },
  { id: 'qa', floor: 2, name: '品質測試中心', x0: -32, z0: 6, x1: -18, z1: 22, color: '#e2eedb', kind: 'desk', dept: 'qa' },
  { id: 'engineering', floor: 2, name: '工程研發部門', x0: -16, z0: -22, x1: 32, z1: 22, color: '#dfe7f7', kind: 'desk', dept: 'engineering' },
  // 3F
  { id: 'marketing', floor: 3, name: '行銷企劃部門', x0: -16, z0: -22, x1: 14, z1: 0, color: '#fbe5d6', kind: 'desk', dept: 'marketing' },
  { id: 'specialist', floor: 3, name: '專業顧問部門', x0: -16, z0: 2, x1: 14, z1: 22, color: '#ece3f0', kind: 'desk', dept: 'specialist' },
  { id: 'design', floor: 3, name: '設計美術部門', x0: 16, z0: -22, x1: 32, z1: -8, color: '#fde2ef', kind: 'desk', dept: 'design' },
  { id: 'data', floor: 3, name: '數據分析部門', x0: 16, z0: -6, x1: 32, z1: 22, color: '#dff2ef', kind: 'desk', dept: 'data' },
  { id: 'pantry', floor: 3, name: '茶水間', x0: -32, z0: 8, x1: -18, z1: 22, color: '#e9efd9', kind: 'room' },
];

// 每層樓的電梯位置（跨樓層移動經過這裡）
export const ELEVATOR = { x: -29, z: 0, x0: -32, z0: -3, x1: -26, z1: 3 };

export const DEPT_COLORS = {
  engineering: '#3d6fb6', qa: '#5a9a4c', security: '#4b5d78', marketing: '#d9822b', design: '#c2477f',
  data: '#2a9d8f', pmo: '#b5524b', support: '#4f8fc0', specialist: '#7d5ba6',
};

export function zoneForDept(deptId) {
  return ZONES.find((z) => z.dept === deptId) || ZONES.find((z) => z.dept === 'specialist');
}

/** 在區域內排出 n 個座位（棋盤狀），回傳 [{x,z,facing}] */
export function gridSeats(zone, n) {
  const pad = 1.6;
  const w = zone.x1 - zone.x0 - pad * 2;
  const d = zone.z1 - zone.z0 - pad * 2 - 1.2 - (zone.reserveBottom || 0); // 上方留給區域名稱，下方可保留給設備
  if (n <= 0) return [];
  // 依區域長寬比決定欄數
  let cols = Math.max(1, Math.round(Math.sqrt((n * w) / Math.max(d, 1))));
  let rows = Math.ceil(n / cols);
  while (rows > 1 && d / rows < 2.2 && cols < n) { cols += 1; rows = Math.ceil(n / cols); }
  const sx = w / cols;
  const sz = d / rows;
  const seats = [];
  for (let i = 0; i < n; i++) {
    const c = i % cols;
    const r = Math.floor(i / cols);
    seats.push({ x: zone.x0 + pad + sx * (c + 0.5), z: zone.z0 + pad + 1.2 + sz * (r + 0.5), facing: 0, spacing: Math.min(sx, sz) });
  }
  return seats;
}

/** 會議室座位：圍著長桌 */
export function meetingSeats(n = 16) {
  const z = ZONES.find((x) => x.id === 'meeting');
  const cx = (z.x0 + z.x1) / 2;
  const cz = (z.z0 + z.z1) / 2 + 0.6;
  const seats = [];
  const per = Math.ceil(n / 2);
  for (let i = 0; i < n; i++) {
    const side = i % 2 === 0 ? -1 : 1;
    const k = Math.floor(i / 2);
    const x = cx - 8 + (16 / Math.max(per - 1, 1)) * k;
    seats.push({ x, z: cz + side * 2.6, facing: side === -1 ? 0 : Math.PI });
  }
  return seats;
}

export function meetingTable() {
  const z = ZONES.find((x) => x.id === 'meeting');
  return { x: (z.x0 + z.x1) / 2, z: (z.z0 + z.z1) / 2 + 0.6, w: 18, d: 3.2 };
}

export function ceoSpot() {
  const z = ZONES.find((x) => x.id === 'ceo');
  return { x: (z.x0 + z.x1) / 2, z: (z.z0 + z.z1) / 2 + 1.5 };
}

/** 依部門分配每位員工的座位。回傳 Map(agentId -> {floor,x,z,facing,zoneId}) */
export function assignSeats(agents) {
  const byZone = new Map();
  for (const a of agents) {
    const zone = zoneForDept(a.department && a.department.id);
    if (!byZone.has(zone.id)) byZone.set(zone.id, []);
    byZone.get(zone.id).push(a);
  }
  const out = new Map();
  for (const [zoneId, list] of byZone) {
    const zone = ZONES.find((z) => z.id === zoneId);
    list.sort((x, y) => x.id.localeCompare(y.id));
    const seats = gridSeats(zone, list.length);
    list.forEach((a, i) => out.set(a.id, { floor: zone.floor, ...seats[i], zoneId }));
  }
  return out;
}
