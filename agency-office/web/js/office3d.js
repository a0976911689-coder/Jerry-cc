// 3D 等角辦公室：所有員工都是 3D 人物，動作完全依照後端回傳的真實狀態。
// 人物用 InstancedMesh 繪製（數百人也順暢），動作是程式產生的關節動畫。
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  FLOORS, ZONES, ELEVATOR, FLOOR_W, FLOOR_D, DEPT_COLORS,
  assignSeats, meetingSeats, meetingTable, ceoSpot,
  ceoVisitorSpots, loungeSofas, loungeSeats, whiteboard, whiteboardSpot,
} from './layout.js';

const FLOOR_GAP = 14;
const floorY = (f) => (f - 1) * FLOOR_GAP;

export const STATUS_COLORS = {
  working: '#2f7ff0', meeting: '#8b5cf6', waiting_approval: '#f5a524', waiting: '#f97316',
  retrying: '#f97316', budget: '#f5a524', queued: '#60a5fa', paused: '#6b7280', offline: '#6b7280', unknown: '#94a3b8', error: '#e5484d', done: '#2fb35a', idle: null,
};
const SCREEN_COLORS = {
  working: '#7cc4ff', meeting: '#1f2937', waiting_approval: '#ffd166', waiting: '#fdba74',
  retrying: '#fdba74', budget: '#ffd166', queued: '#bfdbfe', paused: '#334155', offline: '#0f172a', unknown: '#334155', error: '#ff7b7b', done: '#86efac', idle: '#2b3a55',
};
// 動作節奏（秒）
const SIT_RATE = 2.4; // 坐下／起身每秒的進度，約 0.4 秒完成一次
const DELIVER_LABEL = '已交付，待老闆驗收'; // 只代表「已交付」，不是驗收通過
const DELIVER_HOLD = 4; // 在 CEO 桌前遞交的停留時間
const SUMMON_HOLD = 6; // 被召見時站著報告的時間
const LOUNGE_MAX = 6; // 同時在休息區的人數上限
const SPEAK_TURN = 6; // 會議中每人發言的輪替秒數

const wrapAngle = (a) => Math.atan2(Math.sin(a), Math.cos(a));
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const smooth = (x) => { const k = clamp(x, 0, 1); return k * k * (3 - 2 * k); };

const SKIN = ['#f1c9a5', '#e0ac85', '#c68863', '#8d5b3e', '#f6d7bd', '#d9a066'];
const OFFLINE_BODY = '#9aa0a6';

function hash(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return (h >>> 0) / 4294967295;
}

function textTexture(text, { color = '#3b3b3b', bg = null, size = 64, pad = 16 } = {}) {
  const c = document.createElement('canvas');
  const ctx = c.getContext('2d');
  const font = `600 ${size}px "Noto Sans TC","PingFang TC","Microsoft JhengHei","WenQuanYi Zen Hei",sans-serif`;
  ctx.font = font;
  const w = Math.ceil(ctx.measureText(text).width) + pad * 2;
  c.width = w; c.height = size + pad * 2;
  ctx.font = font;
  if (bg) { ctx.fillStyle = bg; ctx.fillRect(0, 0, c.width, c.height); }
  ctx.fillStyle = color;
  ctx.textBaseline = 'middle';
  ctx.fillText(text, pad, c.height / 2 + 2);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.anisotropy = 4;
  return { tex, aspect: c.width / c.height };
}

const box = (w, h, d, color, opts = {}) => new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshLambertMaterial({ color, ...opts }));

export class Office3D {
  constructor(container, { onPick = () => {}, onPickShowcase = () => {}, onHover = () => {}, onFloorChange = () => {} } = {}) {
    this.onFloorChange = onFloorChange;
    this.container = container;
    this.onPick = onPick;
    this.onPickShowcase = onPickShowcase;
    this.onHover = onHover;
    this.agents = new Map();
    this.list = [];
    this.floor = 1;
    this.followId = null;
    this.selectedId = null;
    this.hoverId = null;
    this.clock = new THREE.Clock();
    this.system = null;
    this.showcaseTasks = [];
    // 依真實事件觸發的「走動任務」（交付、被召見、休息）所使用的站位
    this.slots = { ceo: new Map(), lounge: new Map() };
    this.meetingPlan = { writerId: null, seated: [], targets: new Map() };
    this.runningMeeting = null;
    // 今日已交付的員工要在「已交付」狀態維持多久後，才可能去休息區（秒；另加每人錯開的隨機延遲）
    this.loungeMinDoneSec = 360;
    this.loungeStagger = 600;
    this.nextBreakCheck = 0;

    this.renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(this.renderer.domElement);
    this.renderer.domElement.setAttribute('aria-label', '3D 辦公室：可拖曳旋轉、滾輪縮放、右鍵平移，點人物看詳情');
    this.renderer.domElement.tabIndex = 0;

    this.scene = new THREE.Scene();
    this.scene.background = new THREE.Color('#eef1f5');
    this.scene.add(new THREE.HemisphereLight('#ffffff', '#b8b0a2', 2.2));
    const sun = new THREE.DirectionalLight('#ffffff', 1.6);
    sun.position.set(30, 60, 20);
    this.scene.add(sun);

    this.viewSize = 52;
    this.camera = new THREE.OrthographicCamera(-1, 1, 1, -1, -500, 1000);
    this.camera.position.set(45, 45, 45);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.12;
    this.controls.minZoom = 0.5;
    this.controls.maxZoom = 7;
    this.controls.maxPolarAngle = Math.PI * 0.47;
    this.controls.screenSpacePanning = true;
    this.controls.addEventListener('start', () => { this.userInteracting = true; });
    this.controls.addEventListener('end', () => { this.userInteracting = false; });

    this.labels = document.createElement('div');
    this.labels.className = 'labels';
    container.appendChild(this.labels);
    this.labelEls = new Map();
    this.bubble = document.createElement('div');
    this.bubble.className = 'bubble';
    this.bubble.hidden = true;
    container.appendChild(this.bubble);

    this.buildBuilding();
    this.buildBoss();
    this.raycaster = new THREE.Raycaster();
    this.pointer = new THREE.Vector2();
    this.bindPointer();

    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();
    this.setFloor(1, { instant: true });
    this.running = true;
    const loop = () => {
      if (!this.running) return;
      this.raf = requestAnimationFrame(loop);
      if (document.hidden) return;
      this.frame();
    };
    loop();
  }

  // ---------------- 建築 ----------------
  buildBuilding() {
    this.floorGroups = new Map();
    this.floorPlates = [];
    for (const f of FLOORS) {
      const g = new THREE.Group();
      g.position.y = floorY(f.id);
      const plate = box(FLOOR_W, 0.3, FLOOR_D, '#d8d2c6', { transparent: true });
      plate.position.y = -0.15;
      g.add(plate);
      this.floorPlates.push(plate);
      // 外牆（後方與左側，讓等角視角看得到室內）
      const back = box(FLOOR_W, 3, 0.3, '#c9c2b5'); back.position.set(0, 1.5, -FLOOR_D / 2); g.add(back);
      const left = box(0.3, 3, FLOOR_D, '#c9c2b5'); left.position.set(-FLOOR_W / 2, 1.5, 0); g.add(left);
      // 樓層名稱
      const { tex, aspect } = textTexture(f.name, { color: '#555', size: 72 });
      const sign = new THREE.Mesh(new THREE.PlaneGeometry(3 * aspect * 0.55, 3 * 0.55), new THREE.MeshBasicMaterial({ map: tex, transparent: true }));
      sign.position.set(-FLOOR_W / 2 + 1.5 * aspect * 0.55 + 1, 2.2, -FLOOR_D / 2 + 0.2);
      g.add(sign);
      // 電梯
      const el = box(ELEVATOR.x1 - ELEVATOR.x0, 0.05, ELEVATOR.z1 - ELEVATOR.z0, '#b7c4d6');
      el.position.set(ELEVATOR.x, 0.03, ELEVATOR.z); g.add(el);
      const door = box(0.2, 2.6, 4.4, '#8a98ab'); door.position.set(ELEVATOR.x0 + 0.2, 1.3, ELEVATOR.z); g.add(door);
      const et = textTexture('電梯', { size: 56 });
      const elabel = new THREE.Mesh(new THREE.PlaneGeometry(2.2, 2.2 / et.aspect), new THREE.MeshBasicMaterial({ map: et.tex, transparent: true }));
      elabel.rotation.x = -Math.PI / 2; elabel.position.set(ELEVATOR.x, 0.07, ELEVATOR.z); g.add(elabel);
      this.scene.add(g);
      this.floorGroups.set(f.id, g);
    }
    for (const z of ZONES) this.buildZone(z);
    this.buildRooms();
  }

  buildZone(z) {
    const g = this.floorGroups.get(z.floor);
    const w = z.x1 - z.x0;
    const d = z.z1 - z.z0;
    const tile = new THREE.Mesh(new THREE.PlaneGeometry(w - 0.3, d - 0.3), new THREE.MeshLambertMaterial({ color: z.color }));
    tile.rotation.x = -Math.PI / 2;
    tile.position.set(z.x0 + w / 2, 0.02, z.z0 + d / 2);
    g.add(tile);
    const { tex, aspect } = textTexture(z.name, { color: '#4a4a4a', size: 64 });
    const lw = Math.min(w - 1.2, 1.5 * aspect);
    const label = new THREE.Mesh(new THREE.PlaneGeometry(lw, lw / aspect), new THREE.MeshBasicMaterial({ map: tex, transparent: true }));
    label.rotation.x = -Math.PI / 2;
    label.position.set(z.x0 + 0.6 + lw / 2, 0.04, z.z0 + 0.5 + lw / aspect / 2);
    g.add(label);
    if (z.kind === 'room') {
      // 功能區用矮牆圍起來（前方開口）
      const mat = new THREE.MeshLambertMaterial({ color: '#bfb7a8' });
      const h = 1.1;
      const wallBack = new THREE.Mesh(new THREE.BoxGeometry(w, h, 0.15), mat); wallBack.position.set(z.x0 + w / 2, h / 2, z.z0); g.add(wallBack);
      const wallL = new THREE.Mesh(new THREE.BoxGeometry(0.15, h, d), mat); wallL.position.set(z.x0, h / 2, z.z0 + d / 2); g.add(wallL);
      const wallR = new THREE.Mesh(new THREE.BoxGeometry(0.15, h, d), mat); wallR.position.set(z.x1, h / 2, z.z0 + d / 2); g.add(wallR);
    }
  }

  buildRooms() {
    const g1 = this.floorGroups.get(1);
    const zone = (id) => ZONES.find((z) => z.id === id);
    // 接待櫃台
    const rc = zone('reception');
    const counter = box(7, 1.1, 1.4, '#8b6b4a'); counter.position.set(rc.x0 + 8, 0.55, rc.z0 + 6); g1.add(counter);
    const rt = textTexture('AI Agency Office', { color: '#fff', bg: '#2d3e50', size: 56 });
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(6, 6 / rt.aspect), new THREE.MeshBasicMaterial({ map: rt.tex }));
    sign.position.set(rc.x0 + 8, 1.6, rc.z0 + 6.75); g1.add(sign);
    for (let i = 0; i < 3; i++) { const p = this.plant(); p.position.set(rc.x0 + 2 + i * 5, 0, rc.z1 - 2); g1.add(p); }
    // 休息區
    const lg = zone('lounge');
    for (const { x, z, r } of loungeSofas()) {
      const sofa = this.sofa(); sofa.position.set(x, 0, z); sofa.rotation.y = r; g1.add(sofa);
    }
    const table = box(3, 0.45, 1.6, '#a07f5f'); table.position.set(lg.x0 + 7.5, 0.22, lg.z0 + 9); g1.add(table);
    const coffee = box(1.2, 1.6, 0.8, '#5b5b5b'); coffee.position.set(lg.x1 - 2, 0.8, lg.z0 + 2); g1.add(coffee);
    const p2 = this.plant(); p2.position.set(lg.x1 - 2, 0, lg.z1 - 2); g1.add(p2);
    // 會議室
    const mt = meetingTable();
    const mtable = box(mt.w, 0.75, mt.d, '#7a5c43'); mtable.position.set(mt.x, 0.375, mt.z); g1.add(mtable);
    const screen = box(8, 3.2, 0.2, '#1f2937'); screen.position.set(mt.x, 2.1, zone('meeting').z0 + 0.4); g1.add(screen);
    for (const s of meetingSeats(16)) {
      const c = this.chair(); c.position.set(s.x, 0, s.z); c.rotation.y = s.facing; g1.add(c);
    }
    this.buildWhiteboard(g1);
    // CEO 室
    const ce = zone('ceo');
    const cs = ceoSpot();
    const cdesk = box(4, 0.85, 1.8, '#5a3d2b'); cdesk.position.set(cs.x, 0.425, cs.z + 1.4); g1.add(cdesk);
    const shelf = box(6, 2.6, 0.7, '#6e4f3a'); shelf.position.set(cs.x, 1.3, ce.z0 + 0.6); g1.add(shelf);
    const ct = textTexture('CEO', { color: '#7a5b14', size: 64 });
    const cl = new THREE.Mesh(new THREE.PlaneGeometry(2, 2 / ct.aspect), new THREE.MeshBasicMaterial({ map: ct.tex, transparent: true }));
    cl.position.set(cs.x, 0.86, cs.z + 2.31); g1.add(cl);
    // 成果展示區：底座固定 24 個，上面的展示品依真實交付數量出現
    const sc = zone('showcase');
    this.showcaseSpots = [];
    const ped = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.55, 0.65, 0.8, 12), new THREE.MeshLambertMaterial({ color: '#e7e2d6' }), 24);
    const m = new THREE.Matrix4();
    for (let i = 0; i < 24; i++) {
      const x = sc.x0 + 2.2 + (i % 6) * 2.6;
      const z = sc.z0 + 3.6 + Math.floor(i / 6) * 2.6;
      this.showcaseSpots.push({ x, z });
      m.makeTranslation(x, 0.4, z); ped.setMatrixAt(i, m);
    }
    g1.add(ped);
    this.trophies = new THREE.InstancedMesh(new THREE.BoxGeometry(0.7, 0.7, 0.7), new THREE.MeshLambertMaterial({ color: '#ffffff' }), 24);
    this.trophies.frustumCulled = false;
    for (let i = 0; i < 24; i++) { this.trophies.setMatrixAt(i, new THREE.Matrix4().makeScale(0, 0, 0)); this.trophies.setColorAt(i, new THREE.Color('#ffffff')); }
    g1.add(this.trophies);

    // 2F 伺服器機櫃：燈號反映真實系統狀態（執行器、緊急停止）
    const g2 = this.floorGroups.get(2);
    const sec = zone('security');
    this.leds = new THREE.InstancedMesh(new THREE.BoxGeometry(0.16, 0.1, 0.05), new THREE.MeshBasicMaterial({ color: '#ffffff' }), 5 * 8);
    let k = 0;
    for (let r = 0; r < 5; r++) {
      const x = sec.x0 + 1.6 + r * 2.6;
      const rack = box(1.4, 2.6, 0.9, '#2b2f36'); rack.position.set(x, 1.3, sec.z1 - 1.4); g2.add(rack);
      for (let j = 0; j < 8; j++) {
        m.makeTranslation(x - 0.4 + (j % 2) * 0.8, 0.5 + Math.floor(j / 2) * 0.5, sec.z1 - 0.93);
        this.leds.setMatrixAt(k, m); this.leds.setColorAt(k, new THREE.Color('#22c55e')); k++;
      }
    }
    g2.add(this.leds);
    // 3F 茶水間
    const g3 = this.floorGroups.get(3);
    const pt = zone('pantry');
    const bar = box(8, 1.0, 1.2, '#9c8467'); bar.position.set(pt.x0 + 6, 0.5, pt.z0 + 6); g3.add(bar);
    const fridge = box(1.2, 2.2, 1.0, '#dfe3e8'); fridge.position.set(pt.x1 - 2, 1.1, pt.z0 + 2.5); g3.add(fridge);
    for (const gid of [2, 3]) { const p = this.plant(); p.position.set(-24, 0, 20); this.floorGroups.get(gid).add(p); }
  }

  /** 會議室白板：內容是「真實進行中會議」的標題與階段，由站在白板前的人逐字寫上去 */
  buildWhiteboard(g1) {
    const wb = whiteboard();
    const frame = box(wb.w + 0.16, wb.h + 0.16, 0.08, '#9aa3ad'); frame.position.set(wb.x, 1.05 + wb.h / 2, wb.z); g1.add(frame);
    for (const dx of [-wb.w / 2 + 0.3, wb.w / 2 - 0.3]) { const leg = box(0.08, 1.05, 0.08, '#7b848e'); leg.position.set(wb.x + dx, 0.525, wb.z); g1.add(leg); }
    const tray = box(wb.w * 0.6, 0.05, 0.16, '#7b848e'); tray.position.set(wb.x, 1.04, wb.z + 0.1); g1.add(tray);
    const canvas = document.createElement('canvas');
    canvas.width = 1024; canvas.height = 442;
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 4;
    const surface = new THREE.Mesh(new THREE.PlaneGeometry(wb.w, wb.h), new THREE.MeshBasicMaterial({ map: tex }));
    surface.position.set(wb.x, 1.05 + wb.h / 2, wb.z + 0.045);
    g1.add(surface);
    this.board = { canvas, ctx: canvas.getContext('2d'), tex, lines: [], written: 0, drawn: -1, meetingId: null, cursor: { fx: 0.1, line: 0 } };
    this.drawBoard();
  }

  /** 依目前已寫出的字數重畫白板 */
  drawBoard() {
    const b = this.board;
    const { ctx, canvas } = b;
    ctx.fillStyle = '#fbfcfd';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const font = (px) => `600 ${px}px "Noto Sans TC","PingFang TC","Microsoft JhengHei","WenQuanYi Zen Hei",sans-serif`;
    ctx.textBaseline = 'top';
    if (!b.lines.length) {
      ctx.font = font(40);
      ctx.fillStyle = '#c3c9d1';
      ctx.fillText('會議白板（目前沒有進行中的會議）', 40, 36);
      b.cursor = { fx: 0.1, line: 0 };
    } else {
      let left = Math.floor(b.written);
      const colors = ['#1d4ed8', '#111827', '#b91c1c', '#047857'];
      b.cursor = { fx: 0.06, line: 0 };
      b.lines.forEach((line, li) => {
        const size = li === 0 ? 60 : 46;
        ctx.font = font(size);
        ctx.fillStyle = colors[li % colors.length];
        const n = Math.max(0, Math.min(line.length, left));
        left -= n;
        const part = line.slice(0, n);
        const y = 34 + li * 92;
        ctx.fillText(part, 40, y);
        if (n > 0) b.cursor = { fx: (40 + ctx.measureText(part).width) / canvas.width, line: li };
        if (li === 0 && n === line.length) { ctx.fillRect(40, y + size + 8, ctx.measureText(line).width, 4); }
      });
    }
    b.drawn = Math.floor(b.written);
    b.tex.needsUpdate = true;
  }

  /** 白板內容跟著真實會議資料變；只有在有人站在白板前時才會「寫」出新字 */
  updateBoard(dt) {
    const b = this.board;
    if (!b) return;
    const m = this.runningMeeting;
    const cut = (x, n) => (x.length > n ? `${x.slice(0, n - 1)}…` : x);
    const lines = m ? [cut(`#${m.id} ${m.title || ''}`, 18), cut(m.phaseLabel || '', 22), `與會 ${(m.participants || []).length} 人・裁決：${cut(String(m.directorId || '—'), 12)}`] : [];
    const id = m ? m.id : null;
    if (id !== b.meetingId) { b.meetingId = id; b.written = 0; b.drawn = -1; }
    if (lines.join('\n') !== b.lines.join('\n')) {
      // 階段改變時，已寫的部分保留，從變動的那一行開始補寫
      let keep = 0;
      for (let i = 0; i < lines.length; i++) { if (lines[i] === b.lines[i]) keep += lines[i].length; else break; }
      b.written = Math.min(b.written, keep);
      b.lines = lines;
      b.drawn = -1;
    }
    const total = b.lines.reduce((s2, l) => s2 + l.length, 0);
    const w = this.meetingPlan.writerId && this.agents.get(this.meetingPlan.writerId);
    const writing = w && w.status === 'meeting' && !w.path.length && w.floorNow === 1 && w.sit <= 0.01;
    if (writing && b.written < total) b.written = Math.min(total, b.written + dt * 5);
    b.writing = writing && b.written < total;
    if (Math.floor(b.written) !== b.drawn) this.drawBoard();
  }

  plant() {
    const g = new THREE.Group();
    const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.4, 0.3, 0.6, 10), new THREE.MeshLambertMaterial({ color: '#8d6e63' }));
    pot.position.y = 0.3; g.add(pot);
    const leaf = new THREE.Mesh(new THREE.SphereGeometry(0.75, 10, 8), new THREE.MeshLambertMaterial({ color: '#5f9e5a' }));
    leaf.position.y = 1.2; g.add(leaf);
    return g;
  }

  sofa() {
    const g = new THREE.Group();
    const seat = box(4, 0.5, 1.4, '#6d8fb3'); seat.position.y = 0.25; g.add(seat);
    const back = box(4, 0.9, 0.35, '#5d7ea2'); back.position.set(0, 0.75, -0.55); g.add(back);
    return g;
  }

  chair() {
    const g = new THREE.Group();
    const seat = box(0.6, 0.12, 0.6, '#3c4a5c'); seat.position.y = 0.48; g.add(seat);
    const back = box(0.6, 0.7, 0.1, '#3c4a5c'); back.position.set(0, 0.85, -0.3); g.add(back);
    return g;
  }

  // ---------------- 老闆（訓話動畫用） ----------------
  buildBoss() {
    const g = new THREE.Group();
    const suit = new THREE.MeshLambertMaterial({ color: '#c99a2e' });
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.62, 0.72, 0.36), suit); body.position.y = 0.95; g.add(body);
    const head = new THREE.Mesh(new THREE.SphereGeometry(0.24, 14, 12), new THREE.MeshLambertMaterial({ color: '#f1c9a5' })); head.position.y = 1.55; g.add(head);
    const legs = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.6, 0.3), new THREE.MeshLambertMaterial({ color: '#333' })); legs.position.y = 0.3; g.add(legs);
    const tie = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.4, 0.02), new THREE.MeshLambertMaterial({ color: '#b91c1c' })); tie.position.set(0, 1.0, 0.19); g.add(tie);
    this.bossArm = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.6, 0.15).translate(0, -0.3, 0), suit);
    this.bossArm.position.set(0.4, 1.25, 0); g.add(this.bossArm);
    const arm2 = new THREE.Mesh(new THREE.BoxGeometry(0.15, 0.6, 0.15).translate(0, -0.3, 0), suit); arm2.position.set(-0.4, 1.25, 0); g.add(arm2);
    const s = ceoSpot();
    this.boss = { group: g, floorNow: 1, pos: new THREE.Vector3(s.x, 0, s.z), path: [], facing: 0, mode: 'home' };
    g.position.copy(this.boss.pos);
    this.scene.add(g);
  }

  // ---------------- 人物 ----------------
  ensureCapacity(n) {
    if (this.capacity >= n) return;
    const cap = Math.max(64, Math.ceil(n * 1.25));
    if (this.people) for (const m of Object.values(this.people)) { this.scene.remove(m); m.geometry.dispose(); m.dispose(); }
    const lambert = () => new THREE.MeshLambertMaterial({ color: '#ffffff' });
    const mk = (geo, mat) => { const im = new THREE.InstancedMesh(geo, mat, cap); im.frustumCulled = false; im.instanceMatrix.setUsage(THREE.DynamicDrawUsage); this.scene.add(im); return im; };
    this.people = {
      body: mk(new THREE.BoxGeometry(0.5, 0.62, 0.3), lambert()),
      head: mk(new THREE.SphereGeometry(0.21, 12, 10), lambert()),
      legL: mk(new THREE.BoxGeometry(0.18, 0.55, 0.2).translate(0, -0.275, 0), new THREE.MeshLambertMaterial({ color: '#3a3f4b' })),
      legR: mk(new THREE.BoxGeometry(0.18, 0.55, 0.2).translate(0, -0.275, 0), new THREE.MeshLambertMaterial({ color: '#3a3f4b' })),
      armL: mk(new THREE.BoxGeometry(0.13, 0.52, 0.15).translate(0, -0.26, 0), lambert()),
      armR: mk(new THREE.BoxGeometry(0.13, 0.52, 0.15).translate(0, -0.26, 0), lambert()),
      marker: mk(new THREE.OctahedronGeometry(0.17), new THREE.MeshBasicMaterial({ color: '#ffffff' })),
      ring: mk(new THREE.RingGeometry(0.55, 0.7, 24).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: '#ffffff', transparent: true, opacity: 0.9, side: THREE.DoubleSide })),
      // 道具（全員共用同一個 InstancedMesh，不增加每人的 draw call）：
      // book = 攤開的文件／書本，也當成遞交用的資料夾；leaf = 正在翻的那一頁；pen = 白板筆
      book: mk(new THREE.BoxGeometry(0.44, 0.03, 0.31), new THREE.MeshLambertMaterial({ color: '#ffffff', map: this.paperTexture(true) })),
      leaf: mk(new THREE.PlaneGeometry(0.2, 0.29).rotateX(-Math.PI / 2).translate(0.1, 0.018, 0), new THREE.MeshLambertMaterial({ color: '#ffffff', map: this.paperTexture(false), side: THREE.DoubleSide })),
      pen: mk(new THREE.BoxGeometry(0.045, 0.17, 0.045), new THREE.MeshLambertMaterial({ color: '#1e40af' })),
    };
    this.furniture = {
      desk: mk(new THREE.BoxGeometry(1.4, 0.75, 0.7), new THREE.MeshLambertMaterial({ color: '#c7a77f' })),
      chair: mk(new THREE.BoxGeometry(0.55, 0.12, 0.55), new THREE.MeshLambertMaterial({ color: '#3c4a5c' })),
      chairBack: mk(new THREE.BoxGeometry(0.55, 0.65, 0.08), new THREE.MeshLambertMaterial({ color: '#3c4a5c' })),
      screen: mk(new THREE.BoxGeometry(0.62, 0.4, 0.06), new THREE.MeshBasicMaterial({ color: '#ffffff' })),
    };
    for (const im of [...Object.values(this.people), ...Object.values(this.furniture)]) {
      for (let i = 0; i < cap; i++) { im.setMatrixAt(i, new THREE.Matrix4().makeScale(0, 0, 0)); im.setColorAt(i, new THREE.Color('#ffffff')); }
    }
    this.capacity = cap;
    // 用一組骨架物件計算每個部位的矩陣
    this.rig = new THREE.Object3D();
    this.parts = {};
    for (const k of Object.keys(this.people)) this.parts[k] = new THREE.Object3D();
    for (const k of Object.keys(this.parts)) {
      // 翻頁掛在書本上（以書脊為軸旋轉），白板筆掛在右手末端
      const parent = k === 'leaf' ? this.parts.book : k === 'pen' ? this.parts.armR : this.rig;
      parent.add(this.parts[k]);
    }
    this.layoutDirty = true;
  }

  /** 紙張貼圖：米白底加灰色文字線；spread=true 時是左右兩頁攤開的樣子 */
  paperTexture(spread) {
    const key = spread ? '_paperSpread' : '_paperLeaf';
    if (this[key]) return this[key];
    const c = document.createElement('canvas');
    c.width = 128; c.height = 96;
    const ctx = c.getContext('2d');
    ctx.fillStyle = spread ? '#f6efdc' : '#ffffff';
    ctx.fillRect(0, 0, 128, 96);
    ctx.fillStyle = '#9aa3ae';
    const cols = spread ? [[8, 56], [72, 120]] : [[10, 118]];
    for (const [a, b2] of cols) for (let y = 12; y < 88; y += 9) ctx.fillRect(a, y, (b2 - a) * (0.6 + ((y * 7) % 5) / 12), 3);
    if (spread) { ctx.fillStyle = '#8d6e4a'; ctx.fillRect(62, 0, 4, 96); }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    this[key] = tex;
    return tex;
  }

  /** 由後端快照更新（不做任何推測，狀態直接取自 snapshot.agents[].status） */
  setData(snap) {
    this.system = snap.system;
    const agents = snap.agents || [];
    const seats = assignSeats(agents);
    const ids = new Set(agents.map((a) => a.id));
    const reseat = agents.length !== this.list.length || agents.some((a) => !this.agents.has(a.id));
    this.ensureCapacity(agents.length);
    if (reseat || this.layoutDirty) {
      for (const id of [...this.agents.keys()]) if (!ids.has(id)) this.agents.delete(id);
      this.list = agents.map((a) => a.id).sort();
      this.list.forEach((id, idx) => {
        const seat = seats.get(id);
        let st = this.agents.get(id);
        if (!st) {
          st = { id, pos: new THREE.Vector3(seat.x, floorY(seat.floor), seat.z), floorNow: seat.floor, path: [], facing: seat.facing, phase: hash(id) * 10, skin: SKIN[Math.floor(hash(id + 's') * SKIN.length)], arrived: true, sit: 1, errand: null };
          this.agents.set(id, st);
        }
        st.idx = idx;
        st.seat = seat;
      });
      this.writeFurniture();
      this.layoutDirty = false;
    }
    // 會議座位依真實「開會中」的員工分配；一人站到白板前書寫（技術總監優先，否則第一位與會者）
    const now = this.clock.elapsedTime;
    const inMeeting = agents.filter((a) => a.status === 'meeting').map((a) => a.id).sort();
    const running = (snap.meetings || []).find((m) => m.status === 'running') || null;
    this.runningMeeting = running;
    let writerId = null;
    if (inMeeting.length) {
      if (running && inMeeting.includes(running.directorId)) writerId = running.directorId;
      else writerId = (running && (running.participants || []).find((x) => inMeeting.includes(x))) || inMeeting[0];
    }
    const seated = inMeeting.filter((x) => x !== writerId);
    const mseats = meetingSeats(16);
    const targets = new Map();
    if (writerId) targets.set(writerId, whiteboardSpot());
    seated.slice(0, mseats.length).forEach((x, i) => targets.set(x, { floor: 1, ...mseats[i], approach: 1 }));
    this.meetingPlan = { writerId, seated: seated.slice(0, mseats.length), targets };
    // 每位員工最近一件交付（待驗收／已驗收）的任務，用來判斷剛交付的是不是會議任務
    const lastDelivered = new Map();
    for (const tk of snap.tasks || []) {
      if (tk.status !== 'review' && tk.status !== 'accepted') continue;
      const cur = lastDelivered.get(tk.agentId);
      if (!cur || String(tk.finishedAt) > String(cur.finishedAt)) lastDelivered.set(tk.agentId, tk);
    }
    for (const a of agents) {
      const st = this.agents.get(a.id);
      const prevStatus = st.status;
      st.data = a;
      st.status = a.status;
      // 「今日已交付」開始的時間：用來安排偶爾去休息區（只有真的處於 done 才算）
      if (a.status === 'done' && prevStatus !== 'done') { st.doneSince = now; st.nextBreakAt = null; }
      else if (a.status !== 'done') st.doneSince = null;
      // 交付偵測：taskStats.delivered 比上一次快照多，代表剛交付一件任務（第一次快照只記錄、不觸發）
      const delivered = a.taskStats ? a.taskStats.delivered : undefined;
      if (Number.isFinite(delivered) && Number.isFinite(st.prevDelivered) && delivered > st.prevDelivered) {
        // 會議各階段的產出是交給會議（技術總監）的，不是交給老闆，所以不走去 CEO 室
        const lt = lastDelivered.get(a.id);
        if (!(lt && lt.meetingId)) this.onDelivered(st, now);
      }
      if (Number.isFinite(delivered)) st.prevDelivered = delivered;
      this.checkErrand(st);
      this.retarget(st);
      const p = this.people;
      const bodyColor = a.status === 'offline' ? OFFLINE_BODY : DEPT_COLORS[a.department && a.department.id] || DEPT_COLORS.specialist;
      p.body.setColorAt(st.idx, new THREE.Color(bodyColor));
      p.armL.setColorAt(st.idx, new THREE.Color(bodyColor));
      p.armR.setColorAt(st.idx, new THREE.Color(bodyColor));
      p.head.setColorAt(st.idx, new THREE.Color(st.skin));
      const mc = STATUS_COLORS[a.status];
      p.marker.setColorAt(st.idx, new THREE.Color(mc || '#ffffff'));
      st.activity = a.activity ? a.activity.id : null;
      const screen = a.status === 'working' && st.activity === 'searching' ? '#b7f0ff' : SCREEN_COLORS[a.status] || SCREEN_COLORS.idle;
      this.furniture.screen.setColorAt(st.idx, new THREE.Color(screen));
    }
    for (const im of [...Object.values(this.people), this.furniture.screen]) if (im.instanceColor) im.instanceColor.needsUpdate = true;

    // 成果展示區：最近交付（待驗收／已驗收）的真實任務
    const delivered = (snap.tasks || []).filter((t) => t.status === 'review' || t.status === 'accepted')
      .sort((x, y) => String(y.finishedAt).localeCompare(String(x.finishedAt))).slice(0, 24);
    this.showcaseTasks = delivered;
    const m = new THREE.Matrix4();
    for (let i = 0; i < 24; i++) {
      const t = delivered[i];
      const s = this.showcaseSpots[i];
      if (t) { m.makeTranslation(s.x, 1.2, s.z); this.trophies.setColorAt(i, new THREE.Color(t.status === 'accepted' ? '#e2b33c' : '#f59e0b')); } else m.makeScale(0, 0, 0);
      this.trophies.setMatrixAt(i, m);
    }
    this.trophies.instanceMatrix.needsUpdate = true;
    if (this.trophies.instanceColor) this.trophies.instanceColor.needsUpdate = true;
    this.trophies.boundingSphere = null;
  }

  writeFurniture() {
    const m = new THREE.Matrix4();
    const f = this.furniture;
    for (let i = 0; i < this.capacity; i++) for (const im of Object.values(f)) im.setMatrixAt(i, m.makeScale(0, 0, 0));
    for (const st of this.agents.values()) {
      const { x, z, floor } = st.seat;
      if (this.floor !== 0 && floor !== this.floor) continue; // 其他樓層的桌椅不畫
      const y = floorY(floor);
      f.desk.setMatrixAt(st.idx, m.makeTranslation(x, y + 0.375, z + 0.75));
      f.chair.setMatrixAt(st.idx, m.makeTranslation(x, y + 0.45, z));
      f.chairBack.setMatrixAt(st.idx, m.makeTranslation(x, y + 0.82, z - 0.28));
      f.screen.setMatrixAt(st.idx, m.makeTranslation(x, y + 1.0, z + 0.95));
    }
    for (const im of Object.values(f)) { im.instanceMatrix.needsUpdate = true; im.boundingSphere = null; }
  }

  /** 規劃從目前位置走到目標（跨樓層時經過電梯） */
  routeTo(st, target) {
    const key = `${target.floor}:${target.x.toFixed(2)}:${target.z.toFixed(2)}`;
    if (st.targetKey === key) return;
    const prev = st.target;
    st.targetKey = key;
    st.target = target;
    if (st.floorNow === target.floor && Math.hypot(st.pos.x - target.x, st.pos.z - target.z) < 0.05 && !st.path.length) return;
    const path = [];
    const here = st.floorNow;
    // 原本坐著／站定的人：先沿原本的方向退一步離開座位（座位往背後、沙發往正前方）
    if (!st.path.length) {
      const back = prev && prev.approach ? prev.approach : 1;
      path.push({ x: st.pos.x - Math.sin(st.facing) * back, z: st.pos.z - Math.cos(st.facing) * back, floor: here });
    }
    if (here !== target.floor) {
      path.push({ x: ELEVATOR.x + 1, z: ELEVATOR.z, floor: here });
      path.push({ x: ELEVATOR.x + 1, z: ELEVATOR.z, floor: target.floor, vertical: true });
    }
    const ap = target.approach || 1;
    path.push({ x: target.x - Math.sin(target.facing || 0) * ap, z: target.z - Math.cos(target.facing || 0) * ap, floor: target.floor });
    path.push({ x: target.x, z: target.z, floor: target.floor, final: true });
    st.path = path;
    st.arrived = false;
  }

  seatTarget(st) {
    return { floor: st.seat.floor, x: st.seat.x, z: st.seat.z, facing: st.seat.facing, approach: 1 };
  }

  /** 依真實狀態決定這個人現在該在哪裡：開會 > 走動任務（交付／召見／休息） > 自己的座位 */
  retarget(st) {
    let target;
    if (st.status === 'meeting' && this.meetingPlan.targets.has(st.id)) target = this.meetingPlan.targets.get(st.id);
    else if (st.errand && st.errand.phase !== 'returning') target = st.errand.spot;
    else target = this.seatTarget(st);
    this.routeTo(st, target);
  }

  // ---------------- 走動任務（全部由真實事件觸發） ----------------
  takeSlot(pool, id) {
    const used = this.slots[pool];
    const spots = pool === 'ceo' ? ceoVisitorSpots() : loungeSeats();
    for (let i = 0; i < spots.length; i++) if (!used.has(i)) { used.set(i, id); return { ...spots[i], pool, slot: i }; }
    return null;
  }

  releaseSlot(st) {
    const sp = st.errand && st.errand.spot;
    if (sp && this.slots[sp.pool].get(sp.slot) === st.id) this.slots[sp.pool].delete(sp.slot);
  }

  startErrand(st, kind, { label = '', hold = 4 } = {}) {
    if (st.errand) this.endErrand(st, { quiet: true });
    const spot = this.takeSlot(kind === 'lounge' ? 'lounge' : 'ceo', st.id);
    if (!spot) return false;
    st.errand = { kind, label, hold, phase: 'going', spot, start: 0, until: 0 };
    this.retarget(st);
    return true;
  }

  /** 結束走動任務並回座；quiet=true 時直接取消（不留「回程」階段） */
  endErrand(st, { quiet = false } = {}) {
    if (!st.errand) return;
    this.releaseSlot(st);
    if (quiet) st.errand = null;
    else st.errand.phase = 'returning';
    this.retarget(st);
  }

  /** 剛交付一件任務：起身把成果送到 CEO 桌前（若正在被訓話，等訓話結束再去） */
  onDelivered(st, now) {
    if (st.scoldUntil && now < st.scoldUntil) { st.pendingDeliver = true; return; }
    this.tryDeliver(st);
  }

  tryDeliver(st) {
    st.pendingDeliver = false;
    // 已經接著做下一件（working）或在開會：不離開，直接留在原位工作
    if (st.status === 'working' || st.status === 'meeting') return;
    this.startErrand(st, 'deliver', { label: DELIVER_LABEL, hold: DELIVER_HOLD });
  }

  /** 狀態改變時檢查走動任務是否該中止（例如：又開始工作就直接回座） */
  checkErrand(st) {
    const e = st.errand;
    if (!e || e.phase === 'returning') return;
    if (st.status === 'meeting') return this.endErrand(st, { quiet: true });
    if (e.kind === 'deliver' && st.status === 'working') return this.endErrand(st, { quiet: true });
    if (e.kind === 'lounge' && st.status !== 'done') return this.endErrand(st, { quiet: true });
    return undefined;
  }

  /**
   * 老闆要求回報（員工面板「要求回報」成功後由 main.js 呼叫）：
   * 員工走到 CEO 桌前站著，頭上顯示 label，幾秒後回座。開會中的人不會被叫離會議室。
   */
  summon(agentId, label = '被老闆召見') {
    const st = this.agents.get(agentId);
    if (!st || st.status === 'meeting') return false;
    return this.startErrand(st, 'summon', { label, hold: SUMMON_HOLD });
  }

  /** 每一格推進走動任務的階段：前往 → 停留 → 回座 */
  updateErrands(t) {
    let lounging = 0;
    for (const st of this.agents.values()) {
      if (st.pendingDeliver && !(st.scoldUntil && t < st.scoldUntil)) this.tryDeliver(st);
      const e = st.errand;
      if (!e) continue;
      if (e.kind === 'lounge' && e.phase !== 'returning') lounging++;
      if (e.phase === 'going' && !st.path.length && st.floorNow === e.spot.floor) { e.phase = 'at'; e.start = t; e.until = t + e.hold; }
      else if (e.phase === 'at' && t >= e.until) this.endErrand(st);
      else if (e.phase === 'returning' && !st.path.length) st.errand = null;
    }
    // 休息區：每 4 秒最多讓一位「今日已交付、目前沒有任務」的人起身去休息，同時最多 LOUNGE_MAX 人
    if (t < this.nextBreakCheck) return;
    this.nextBreakCheck = t + 4;
    if (lounging >= LOUNGE_MAX) return;
    const cands = [];
    for (const st of this.agents.values()) {
      if (st.status !== 'done' || st.doneSince == null || st.errand || st.pendingDeliver || st.path.length) continue;
      if (st.scoldUntil && t < st.scoldUntil) continue;
      if (st.id === this.selectedId || st.id === this.followId || st.id === this.hoverId) continue;
      const due = st.nextBreakAt != null ? st.nextBreakAt : st.doneSince + this.loungeMinDoneSec + hash(`${st.id}b`) * this.loungeStagger;
      if (t >= due) cands.push(st);
    }
    if (!cands.length) return;
    const st = cands[Math.floor(Math.random() * cands.length)];
    if (this.startErrand(st, 'lounge', { label: '休息中（今日已交付）', hold: 20 + Math.random() * 20 })) {
      st.nextBreakAt = t + 600 + Math.random() * 900;
    }
  }

  stepAlong(obj, dt, speed) {
    const wp = obj.path[0];
    if (!wp) return true;
    const ty = floorY(wp.floor);
    if (wp.vertical) {
      const dy = ty - obj.pos.y;
      const stepY = Math.sign(dy) * Math.min(Math.abs(dy), 12 * dt);
      obj.pos.y += stepY;
      if (Math.abs(ty - obj.pos.y) < 0.01) { obj.pos.y = ty; obj.floorNow = wp.floor; obj.path.shift(); }
      return false;
    }
    const dx = wp.x - obj.pos.x;
    const dz = wp.z - obj.pos.z;
    const dist = Math.hypot(dx, dz);
    if (dist > 0.02) obj.facing = Math.atan2(dx, dz);
    const step = Math.min(dist, speed * dt);
    if (dist > 0) { obj.pos.x += (dx / dist) * step; obj.pos.z += (dz / dist) * step; }
    obj.pos.y = ty;
    if (dist - step < 0.02) { obj.pos.x = wp.x; obj.pos.z = wp.z; obj.floorNow = wp.floor; obj.path.shift(); }
    return obj.path.length === 0;
  }

  // ---------------- 每一格畫面 ----------------
  frame() {
    const dt = Math.min(this.clock.getDelta(), 0.1);
    const t = this.clock.elapsedTime;
    if (this.people) { this.updateErrands(t); this.animatePeople(dt, t); }
    this.updateBoard(dt);
    this.animateBoss(dt, t);
    this.animateLeds(t);
    if (this.followId && this.agents.has(this.followId)) {
      const st = this.agents.get(this.followId);
      const want = this.withScreenOffset(new THREE.Vector3(st.pos.x, st.pos.y + 1, st.pos.z));
      const delta = want.clone().sub(this.controls.target).multiplyScalar(Math.min(1, dt * 4));
      this.controls.target.add(delta);
      this.camera.position.add(delta);
    } else if (this.cameraGoal) {
      const delta = this.cameraGoal.clone().sub(this.controls.target).multiplyScalar(Math.min(1, dt * 5));
      this.controls.target.add(delta);
      this.camera.position.add(delta);
      if (delta.length() < 0.01) this.cameraGoal = null;
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
    this.updateLabels();
  }

  visibleFloor(st) {
    return this.floor === 0 || Math.round(st.pos.y / FLOOR_GAP) + 1 === this.floor;
  }

  /** 會議中輪到發言的人：已入座的與會者依序每 SPEAK_TURN 秒輪一次 */
  currentSpeaker(t) {
    const list = this.meetingPlan.seated.filter((id) => {
      const st = this.agents.get(id);
      return st && st.status === 'meeting' && !st.path.length && st.floorNow === 1;
    });
    if (list.length < 2) return null; // 只有一個人坐著時沒有「輪流」可言
    return list[Math.floor(t / SPEAK_TURN) % list.length];
  }

  animatePeople(dt, t) {
    const P = this.parts;
    const rig = this.rig;
    const hidden = new THREE.Matrix4().makeScale(0, 0, 0);
    const speakerId = this.currentSpeaker(t);
    const speaker = speakerId ? this.agents.get(speakerId) : null;
    const board = this.board;
    for (const st of this.agents.values()) {
      const i = st.idx;
      const status = st.status;
      const scolded = st.scoldUntil && t < st.scoldUntil && st.scoldStarted;
      const er = st.errand;
      const atErrand = er && er.phase === 'at';
      const lounging = atErrand && er.kind === 'lounge';
      const inMeetingSpot = status === 'meeting' && !st.path.length && this.meetingPlan.targets.has(st.id);
      const role = inMeetingSpot ? (st.id === this.meetingPlan.writerId ? 'writer' : st.id === speakerId ? 'speaker' : 'listener') : null;
      // 坐下與起身：sit 在 0（站）與 1（坐）之間平滑變化，不再瞬間切換姿勢
      const wantSit = !st.path.length && !scolded && status !== 'waiting_approval'
        && !(atErrand && !lounging) && role !== 'writer' && role !== 'speaker';
      if (st.sit == null) st.sit = 1;
      st.sit += clamp((wantSit ? 1 : 0) - st.sit, -dt * SIT_RATE, dt * SIT_RATE);
      let walking = false;
      if (st.path.length) {
        // 要先完全站起來才開始走
        if (st.sit <= 0.001) { walking = true; if (this.stepAlong(st, dt, 7)) st.arrived = true; }
      } else if (st.target) {
        st.facing += wrapAngle((st.target.facing || 0) - st.facing) * Math.min(1, dt * 10);
      }
      if (!this.visibleFloor(st)) {
        for (const k of Object.keys(P)) this.people[k].setMatrixAt(i, hidden);
        continue;
      }
      const ph = st.phase;
      const s = st.sit;
      const seated = s >= 0.999;
      const standing = s <= 0.001;
      // 預設姿勢
      rig.position.copy(st.pos);
      rig.rotation.set(0, st.facing, 0);
      P.body.position.set(0, 0.86, 0); P.body.rotation.set(0, 0, 0); P.body.scale.set(1, 1, 1);
      P.head.position.set(0, 1.38, 0); P.head.rotation.set(0, 0, 0);
      P.legL.position.set(-0.11, 0.55, 0); P.legR.position.set(0.11, 0.55, 0);
      P.legL.rotation.set(0, 0, 0); P.legR.rotation.set(0, 0, 0);
      P.armL.position.set(-0.32, 1.12, 0); P.armR.position.set(0.32, 1.12, 0);
      P.armL.rotation.set(0, 0, 0.06); P.armR.rotation.set(0, 0, -0.06);
      P.marker.position.set(0, 2.0 + Math.sin(t * 3 + ph) * 0.08, 0); P.marker.rotation.set(0, t * 2, 0); P.marker.scale.setScalar(STATUS_COLORS[status] ? 1 : 0);
      P.ring.position.set(0, 0.05, 0); P.ring.scale.setScalar(this.selectedId === st.id ? 1 : this.hoverId === st.id ? 0.85 : 0);
      P.book.position.set(0, 0, 0); P.book.rotation.set(0, 0, 0); P.book.scale.setScalar(0);
      P.leaf.position.set(0, 0, 0); P.leaf.rotation.set(0, 0, 0); P.leaf.scale.setScalar(1);
      P.pen.position.set(0, -0.55, 0.03); P.pen.rotation.set(0, 0, 0); P.pen.scale.setScalar(0);

      if (walking) {
        const sw = Math.sin(t * 9 + ph);
        P.legL.rotation.x = sw * 0.6; P.legR.rotation.x = -sw * 0.6;
        P.armL.rotation.x = -sw * 0.5; P.armR.rotation.x = sw * 0.5;
        P.body.position.y += Math.abs(Math.cos(t * 9 + ph)) * 0.04;
        if (er && er.kind === 'deliver' && er.phase === 'going') {
          // 抱著成果資料夾走向 CEO 室
          P.armR.rotation.set(-0.95, 0, -0.45);
          P.book.scale.set(0.55, 1, 1); P.book.position.set(0.1, 0.95, 0.24); P.book.rotation.set(-1.35, 0, 0.1);
          P.leaf.scale.setScalar(0);
        }
      } else if (!seated && !standing) {
        // 坐下／起身的過渡：身體前傾、手撐著，腿慢慢收回或放下
        const k = Math.sin(Math.PI * s);
        P.body.rotation.x = 0.4 * k; P.body.position.z = 0.08 * k;
        P.head.position.z = 0.1 * k; P.head.rotation.x = 0.15 * k;
        P.armL.rotation.x = -0.3 - 0.45 * k; P.armR.rotation.x = -0.3 - 0.45 * k;
      } else if (standing) {
        if (scolded) {
          // 被訓話：站起來低頭
          P.head.rotation.x = 0.45;
          P.body.rotation.x = 0.12;
          P.armL.rotation.z = 0.02; P.armR.rotation.z = -0.02;
        } else if (status === 'waiting_approval') {
          // 舉手等老闆批准
          P.armR.rotation.x = -2.9 + Math.sin(t * 5 + ph) * 0.15;
          P.armR.rotation.z = -0.25 + Math.sin(t * 5 + ph) * 0.2;
          P.head.rotation.y = Math.sin(t * 0.8 + ph) * 0.3;
        } else if (atErrand && er.kind === 'deliver') {
          // 遞交成果：雙手把資料夾遞向老闆，微微鞠躬
          const k = smooth((t - er.start) / 1.0);
          const bow = Math.sin(Math.PI * clamp((t - er.start - 0.6) / 1.6, 0, 1));
          P.armL.rotation.set(-0.4 - 1.05 * k, 0, 0.28 * k); P.armR.rotation.set(-0.4 - 1.05 * k, 0, -0.28 * k);
          P.book.scale.set(0.55, 1, 1); P.book.position.set(0, 0.68 + 0.38 * k, 0.22 + 0.34 * k); P.book.rotation.set(-1.2 * (1 - k), 0, 0);
          P.leaf.scale.setScalar(0);
          P.body.rotation.x = 0.2 * bow; P.head.rotation.x = 0.15 + 0.2 * bow;
        } else if (atErrand && er.kind === 'summon') {
          // 被召見：拿著報告，低頭看一下、抬頭向老闆說明，右手偶爾比劃
          const look = Math.sin(t * 1.4 + ph) > 0;
          P.armL.rotation.set(-1.15, 0, 0.3);
          P.armR.rotation.set(-1.15 - Math.max(0, Math.sin(t * 2.2 + ph)) * 0.5, 0, -0.3);
          P.book.scale.setScalar(1); P.book.position.set(0, 0.98, 0.42); P.book.rotation.set(-0.95, 0, 0);
          P.head.rotation.x = look ? 0.4 : -0.05;
        } else if (role === 'writer') {
          // 在白板前書寫：右手舉筆，沿著目前寫到的位置左右移動；偶爾回頭對大家說明
          const cur = board ? board.cursor : { fx: 0.5, line: 0 };
          const wb = whiteboard();
          const ox = (0.5 - cur.fx) * wb.w * 0.8;
          rig.position.x += Math.cos(st.facing) * ox; rig.position.z -= Math.sin(st.facing) * ox;
          const turn = board && board.writing ? 0 : Math.max(0, Math.sin(t * 0.7 + ph)) ** 3;
          const lift = -2.25 + cur.line * 0.22;
          if (board && board.writing) {
            P.armR.rotation.set(lift + Math.sin(t * 16 + ph) * 0.06, 0, -0.12 + Math.sin(t * 11) * 0.07);
          } else {
            P.armR.rotation.set(lift * (1 - turn) - 0.6 * turn, 0, -0.12);
          }
          P.pen.scale.setScalar(1);
          P.armL.rotation.set(-0.25, 0, 0.1);
          P.head.rotation.set(-0.08 + cur.line * 0.06, turn * 1.3, 0);
          P.body.rotation.y = turn * 0.4;
        } else if (role === 'speaker') {
          // 輪到發言：站起來，雙手比劃，視線掃過整張桌子
          P.armR.rotation.set(-1.25 + Math.sin(t * 2.6 + ph) * 0.35, 0, -0.35 + Math.sin(t * 1.7) * 0.2);
          P.armL.rotation.set(-0.85 + Math.sin(t * 2.1 + ph + 1) * 0.3, 0, 0.3);
          P.head.rotation.y = Math.sin(t * 0.9 + ph) * 0.6;
          P.body.rotation.y = Math.sin(t * 0.9 + ph) * 0.15;
        }
      }
      if (!standing && !walking) {
        rig.position.y -= 0.07 * s;
        P.legL.rotation.x = (-Math.PI / 2) * s; P.legR.rotation.x = (-Math.PI / 2) * s;
      }
      if (seated) {
        if (lounging) {
          // 休息區沙發：往後靠、放鬆、慢慢看看四周
          P.body.rotation.x = -0.14; P.head.rotation.x = -0.05;
          P.armL.rotation.set(-0.35, 0, 0.18); P.armR.rotation.set(-0.35, 0, -0.18);
          P.body.scale.y = 1 + Math.sin(t * 1.2 + ph) * 0.015;
          P.head.rotation.y = Math.sin(t * 0.25 + ph) * 0.5;
        } else if (status === 'working' && st.activity === 'searching') {
          // 閱讀文件：身體往後靠，雙手把攤開的文件舉到胸前（高過螢幕，從等角視角看得到），
          // 低頭閱讀、視線逐行移動，每隔幾秒翻一頁。和打字（手平放在鍵盤上快速抖動）明顯不同。
          P.body.rotation.x = -0.1; P.head.position.z = -0.03;
          P.armL.rotation.set(-1.5, 0, 0.3); P.armR.rotation.set(-1.5, 0, -0.3);
          P.book.scale.setScalar(1.15); P.book.position.set(0, 1.16, 0.44); P.book.rotation.set(-1.05, 0, 0);
          const cyc = ((t + ph * 3.7) % 3.4) / 3.4;
          const flip = smooth((cyc - 0.72) / 0.24);
          P.leaf.rotation.z = Math.PI * flip;
          P.armR.rotation.x = -1.5 - Math.sin(Math.PI * flip) * 0.4;
          P.armR.rotation.z = -0.3 + Math.sin(Math.PI * flip) * 0.35;
          P.head.rotation.x = 0.32 + Math.sin(t * 0.6 + ph) * 0.04;
          P.head.rotation.y = -0.14 + ((t * 0.45 + ph) % 1) * 0.28;
        } else if (status === 'working') {
          // 撰寫／寫程式：快速打字（還沒用工具時是思考，打字較慢）
          const speed = st.activity === 'coding' ? 18 : 7;
          P.armL.rotation.x = -1.2 + Math.sin(t * speed + ph) * 0.1;
          P.armR.rotation.x = -1.2 + Math.sin(t * speed + ph + 1.7) * 0.1;
          P.head.rotation.x = 0.12 + Math.sin(t * 2 + ph) * 0.04;
        } else if (status === 'meeting') {
          // 聽別人發言：手放桌上，頭轉向正在發言的人，偶爾點頭
          P.armL.rotation.x = -1.0; P.armR.rotation.x = -1.0;
          if (speaker && speaker !== st && this.visibleFloor(speaker)) {
            const yaw = wrapAngle(Math.atan2(speaker.pos.x - st.pos.x, speaker.pos.z - st.pos.z) - st.facing);
            P.head.rotation.y = clamp(yaw, -1.2, 1.2);
            P.head.rotation.x = -0.05 + Math.max(0, Math.sin(t * 2.5 + ph)) ** 8 * 0.25;
          } else {
            P.head.rotation.y = Math.sin(t * 0.7 + ph) * 0.5;
          }
        } else if (status === 'error') {
          // 抱頭、搖頭
          P.armL.rotation.set(-2.6, 0, 0.55); P.armR.rotation.set(-2.6, 0, -0.55);
          P.head.rotation.y = Math.sin(t * 7 + ph) * 0.35;
        } else if (status === 'done') {
          // 偶爾伸懶腰
          const stretch = Math.max(0, Math.sin(t * 0.6 + ph)) ** 6;
          P.armL.rotation.x = -0.7 - stretch * 2.3; P.armR.rotation.x = -0.7 - stretch * 2.3;
          P.body.rotation.x = -0.12 * stretch;
        } else if (status === 'offline') {
          P.body.rotation.x = 0.22; P.head.rotation.x = 0.6; P.head.position.z = 0.1;
          P.armL.rotation.x = -0.5; P.armR.rotation.x = -0.5;
        } else if (status === 'unknown') {
          P.head.rotation.z = 0.3; P.armL.rotation.x = -0.6; P.armR.rotation.x = -0.6;
        } else if (['waiting', 'retrying', 'budget', 'queued', 'paused'].includes(status)) {
          P.armL.rotation.x = -0.9; P.armR.rotation.x = -0.9;
          P.head.rotation.x = 0.2 + Math.sin(t * 0.9 + ph) * 0.1;
          P.head.rotation.y = Math.sin(t * 0.5 + ph) * 0.2;
        } else {
          // 待命：呼吸、偶爾看看四周
          P.armL.rotation.x = -0.6; P.armR.rotation.x = -0.6;
          P.body.scale.y = 1 + Math.sin(t * 1.6 + ph) * 0.015;
          P.head.rotation.y = Math.sin(t * 0.3 + ph) * 0.35;
        }
      }
      rig.updateMatrixWorld(true);
      for (const k of Object.keys(P)) this.people[k].setMatrixAt(i, P[k].matrixWorld);
    }
    for (const im of Object.values(this.people)) im.instanceMatrix.needsUpdate = true;
  }

  animateBoss(dt, t) {
    const b = this.boss;
    if (b.path.length) {
      this.stepAlong(b, dt, 9);
      if (!b.path.length && b.mode === 'going') {
        b.mode = 'scolding';
        b.scoldEnd = t + 5;
        const st = this.agents.get(b.targetId);
        if (st) { st.scoldStarted = true; st.scoldUntil = t + 5; }
        this.bubble.hidden = false;
      }
    }
    if (b.mode === 'scolding') {
      this.bossArm.rotation.x = -2.2 + Math.sin(t * 10) * 0.4; // 指著員工
      if (t > b.scoldEnd) {
        b.mode = 'returning';
        this.bubble.hidden = true;
        const s = ceoSpot();
        b.path = this.pathBetween(b.floorNow, b.pos, { floor: 1, x: s.x, z: s.z });
        this.bossArm.rotation.x = 0;
      }
    } else if (b.mode === 'returning' && !b.path.length) {
      b.mode = 'home'; b.facing = 0;
    }
    const g = b.group;
    g.position.copy(b.pos);
    g.rotation.y = b.facing;
    g.visible = this.floor === 0 || Math.round(b.pos.y / FLOOR_GAP) + 1 === this.floor;
    if (b.mode === 'scolding') {
      const v = new THREE.Vector3(b.pos.x, b.pos.y + 2.4, b.pos.z).project(this.camera);
      const r = this.renderer.domElement.getBoundingClientRect();
      this.bubble.style.transform = `translate(${((v.x + 1) / 2) * r.width}px, ${((1 - v.y) / 2) * r.height}px) translate(-50%, -100%)`;
    }
  }

  pathBetween(fromFloor, pos, target) {
    const path = [];
    if (fromFloor !== target.floor) {
      path.push({ x: ELEVATOR.x + 1, z: ELEVATOR.z, floor: fromFloor });
      path.push({ x: ELEVATOR.x + 1, z: ELEVATOR.z, floor: target.floor, vertical: true });
    }
    path.push({ x: target.x, z: target.z, floor: target.floor });
    return path;
  }

  /** 老闆走到員工桌前訓話（純視覺效果；警告紀錄由後端保存） */
  scold(agentId, note) {
    const st = this.agents.get(agentId);
    if (!st) return;
    const b = this.boss;
    b.targetId = agentId;
    b.mode = 'going';
    st.scoldStarted = false;
    st.scoldUntil = Infinity;
    this.bubble.textContent = `老闆：${note}`;
    // 正在交付／休息途中的人先回座位，老闆到座位前訓話
    let at = { floor: st.floorNow, x: st.pos.x, z: st.pos.z };
    if (st.errand) {
      this.endErrand(st, { quiet: true });
      if (st.status !== 'meeting') at = { floor: st.seat.floor, x: st.seat.x, z: st.seat.z };
    }
    const dest = { floor: at.floor, x: at.x, z: at.z + 2.0 };
    b.path = this.pathBetween(b.floorNow, b.pos, dest);
    b.path.push({ x: at.x, z: at.z + 1.95, floor: at.floor });
    if (this.floor !== 0 && this.floor !== at.floor) this.setFloor(at.floor);
  }

  animateLeds(t) {
    const s = this.system;
    let color = '#22c55e';
    let blink = 0.3;
    if (!s) color = '#64748b';
    else if (s.emergencyStop) { color = '#ef4444'; blink = 4; }
    else if (!s.dispatchable) { color = '#f59e0b'; blink = 0.8; }
    else if (s.runningNow > 0) blink = 6;
    const c = new THREE.Color(color);
    const off = new THREE.Color('#1f2937');
    for (let i = 0; i < 40; i++) {
      const on = Math.sin(t * blink * 3 + i * 1.7) > -0.3;
      this.leds.setColorAt(i, on ? c : off);
    }
    this.leds.instanceColor.needsUpdate = true;
  }

  // ---------------- 名牌 ----------------
  updateLabels() {
    const want = [];
    for (const st of this.agents.values()) {
      if (!st.data || !this.visibleFloor(st)) continue;
      const important = ['working', 'meeting', 'error', 'waiting_approval'].includes(st.status);
      const errandLabel = st.errand && st.errand.phase !== 'returning' && st.errand.label;
      if (st.id === this.selectedId || st.id === this.hoverId || important || errandLabel) want.push(st);
    }
    const hasErrand = (st) => Boolean(st.errand && st.errand.phase !== 'returning' && st.errand.label);
    want.sort((a, b) => (b.id === this.selectedId) - (a.id === this.selectedId) || (b.id === this.hoverId) - (a.id === this.hoverId) || hasErrand(b) - hasErrand(a));
    const keep = new Set();
    const r = this.renderer.domElement.getBoundingClientRect();
    const v = new THREE.Vector3();
    for (const st of want.slice(0, 50)) {
      keep.add(st.id);
      let el = this.labelEls.get(st.id);
      if (!el) {
        el = document.createElement('div');
        el.className = 'tag';
        this.labels.appendChild(el);
        this.labelEls.set(st.id, el);
      }
      const errandLabel = hasErrand(st) ? st.errand.label : null;
      const text = `${st.data.name}・${errandLabel || (st.data.activity && st.status === 'working' ? st.data.activity.label : st.data.statusLabel)}`;
      if (el.dataset.text !== text) { el.textContent = text; el.dataset.text = text; }
      el.dataset.status = st.status;
      el.dataset.errand = errandLabel ? st.errand.kind : '';
      el.style.borderLeftColor = errandLabel ? ({ deliver: '#4ade80', summon: '#ffc94d', lounge: '#94d3a2' }[st.errand.kind] || '') : '';
      el.classList.toggle('sel', st.id === this.selectedId);
      v.set(st.pos.x, st.pos.y + 2.45, st.pos.z).project(this.camera);
      el.style.transform = `translate(${((v.x + 1) / 2) * r.width}px, ${((1 - v.y) / 2) * r.height}px) translate(-50%, -100%)`;
      el.hidden = v.z > 1 || v.z < -1;
    }
    for (const [id, el] of this.labelEls) if (!keep.has(id)) { el.remove(); this.labelEls.delete(id); }
  }

  // ---------------- 操作 ----------------
  bindPointer() {
    const el = this.renderer.domElement;
    let down = null;
    el.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
    el.addEventListener('pointerup', (e) => {
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 5) return;
      const hit = this.pick(e);
      if (hit && hit.agentId) { this.select(hit.agentId); this.onPick(hit.agentId); } else if (hit && hit.taskId) this.onPickShowcase(hit.taskId);
    });
    let last = 0;
    el.addEventListener('pointermove', (e) => {
      const now = performance.now();
      if (now - last < 60) return;
      last = now;
      const hit = this.pick(e);
      const id = hit && hit.agentId ? hit.agentId : null;
      el.style.cursor = hit ? 'pointer' : '';
      if (id !== this.hoverId) { this.hoverId = id; this.onHover(id); }
    });
    el.addEventListener('pointerleave', () => { this.hoverId = null; });
  }

  pick(e) {
    if (!this.people) return null;
    const r = this.renderer.domElement.getBoundingClientRect();
    this.pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    this.raycaster.setFromCamera(this.pointer, this.camera);
    for (const k of ['body', 'head']) this.people[k].boundingSphere = null;
    const hits = this.raycaster.intersectObjects([this.people.body, this.people.head, this.trophies], false);
    for (const h of hits) {
      if (h.object === this.trophies) {
        const t = this.showcaseTasks[h.instanceId];
        if (t && (this.floor === 0 || this.floor === 1)) return { taskId: t.id };
        continue;
      }
      const id = this.list[h.instanceId];
      if (id) return { agentId: id };
    }
    return null;
  }

  select(id) { this.selectedId = id; }

  focusAgent(id, { follow = false } = {}) {
    const st = this.agents.get(id);
    if (!st) return;
    this.selectedId = id;
    const f = Math.round(st.pos.y / FLOOR_GAP) + 1;
    if (this.floor !== 0 && this.floor !== f) this.setFloor(f, { keepTarget: true });
    this.followId = follow ? id : null;
    if (this.camera.zoom < 2.2) { this.camera.zoom = 2.2; this.camera.updateProjectionMatrix(); }
    this.cameraGoal = this.withScreenOffset(new THREE.Vector3(st.pos.x, st.pos.y + 1, st.pos.z));
  }

  /** 畫面左側被員工面板蓋住時，把焦點往右移，讓人物出現在看得到的地方 */
  setScreenOffset(px) { this.screenOffsetPx = px || 0; }

  withScreenOffset(v) {
    const px = this.screenOffsetPx || 0;
    if (!px) return v;
    const w = this.renderer.domElement.clientWidth || 1;
    const unitsPerPx = (this.camera.right - this.camera.left) / this.camera.zoom / w;
    const right = new THREE.Vector3().setFromMatrixColumn(this.camera.matrixWorld, 0).normalize();
    return v.clone().addScaledVector(right, -px * unitsPerPx);
  }

  stopFollow() { this.followId = null; }

  setFloor(f, { instant = false, keepTarget = false } = {}) {
    this.floor = f;
    if (this.onFloorChange) this.onFloorChange(f);
    for (const [id, g] of this.floorGroups) g.visible = f === 0 || id === f;
    for (const p of this.floorPlates) p.material.opacity = f === 0 ? 0.55 : 1;
    if (this.furniture) this.writeFurniture();
    if (keepTarget) return;
    const goal = f === 0 ? new THREE.Vector3(0, FLOOR_GAP, 0) : new THREE.Vector3(0, floorY(f), 0);
    if (instant) {
      const off = this.camera.position.clone().sub(this.controls.target);
      this.controls.target.copy(goal);
      this.camera.position.copy(goal).add(off);
    } else this.cameraGoal = goal;
    this.camera.zoom = f === 0 ? 0.75 : 1;
    this.camera.updateProjectionMatrix();
  }

  rotate(deg) {
    const off = this.camera.position.clone().sub(this.controls.target);
    off.applyAxisAngle(new THREE.Vector3(0, 1, 0), (deg * Math.PI) / 180);
    this.camera.position.copy(this.controls.target).add(off);
  }

  zoomBy(k) {
    this.camera.zoom = Math.min(this.controls.maxZoom, Math.max(this.controls.minZoom, this.camera.zoom * k));
    this.camera.updateProjectionMatrix();
  }

  resetView() {
    this.followId = null;
    this.camera.position.copy(this.controls.target).add(new THREE.Vector3(45, 45, 45));
    this.setFloor(this.floor);
  }

  resize() {
    const w = this.container.clientWidth || 1;
    const h = this.container.clientHeight || 1;
    this.renderer.setSize(w, h, false);
    const aspect = w / h;
    const vs = aspect < 1 ? this.viewSize * 1.25 : this.viewSize;
    this.camera.left = (-vs * aspect) / 2;
    this.camera.right = (vs * aspect) / 2;
    this.camera.top = vs / 2;
    this.camera.bottom = -vs / 2;
    this.camera.updateProjectionMatrix();
  }

  /** 截圖（測試證據用） */
  snapshotPng() { return this.renderer.domElement.toDataURL('image/png'); }

  dispose() {
    this.running = false;
    cancelAnimationFrame(this.raf);
    this.resizeObserver.disconnect();
    this.controls.dispose();
    this.renderer.dispose();
  }
}

export function webglAvailable() {
  try {
    const c = document.createElement('canvas');
    return Boolean(window.WebGLRenderingContext && (c.getContext('webgl2') || c.getContext('webgl')));
  } catch {
    return false;
  }
}
