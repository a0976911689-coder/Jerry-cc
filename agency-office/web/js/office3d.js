// 3D 等角辦公室：所有員工都是 3D 人物，動作完全依照後端回傳的真實狀態。
// 人物用 InstancedMesh 繪製（數百人也順暢），動作是程式產生的關節動畫。
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import {
  FLOORS, ZONES, ELEVATOR, FLOOR_W, FLOOR_D, DEPT_COLORS, zoneForDept,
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

// ---- 室內材質（暖木＋玻璃隔間的辦公室風格） ----
const WOOD = '#b58456';
const WOOD_DARK = '#7a5234';
const WOOD_LIGHT = '#d8b88f';
const WALL_MAT = () => new THREE.MeshLambertMaterial({ color: '#d9cdbb' });
const GLASS_MAT = new THREE.MeshLambertMaterial({ color: '#cfe3ea', transparent: true, opacity: 0.22, depthWrite: false, side: THREE.DoubleSide });
// 人物名牌上的部門簡稱
const DEPT_SHORT = { engineering: '研發部', qa: '品測部', security: '系統部', marketing: '行銷部', design: '設計部', data: '數據部', pmo: '專案部', support: '客服部', specialist: '顧問部' };
const HAIR = ['#2b2420', '#3d2a1e', '#5a3b26', '#1d1d1f', '#7a4a2a', '#9c6b3f', '#4a4038'];

/** 木地板貼圖：長條木紋、深淺交錯，依樓層尺寸重複 */
function woodFloorTexture(w, d) {
  if (woodFloorTexture.cache) return woodFloorTexture.cache;
  const c = document.createElement('canvas');
  c.width = 512; c.height = 512;
  const ctx = c.getContext('2d');
  const tones = ['#d9bf9b', '#d3b691', '#ddc4a2', '#cfb08a', '#d6bb96'];
  const rows = 8;
  for (let r = 0; r < rows; r++) {
    let x = -((r * 97) % 180);
    while (x < 512) {
      const len = 160 + ((r * 31 + x) % 5) * 30;
      ctx.fillStyle = tones[Math.abs((r * 7 + Math.floor(x / 50)) % tones.length)];
      ctx.fillRect(x, r * 64, len, 64);
      ctx.strokeStyle = 'rgba(110,80,50,0.18)';
      for (let k = 0; k < 4; k++) { ctx.beginPath(); ctx.moveTo(x, r * 64 + 12 + k * 13); ctx.lineTo(x + len, r * 64 + 14 + k * 13); ctx.stroke(); }
      ctx.fillStyle = 'rgba(90,60,35,0.35)';
      ctx.fillRect(x, r * 64, 2, 64);
      x += len;
    }
    ctx.fillStyle = 'rgba(90,60,35,0.3)';
    ctx.fillRect(0, r * 64, 512, 2);
  }
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(w / 12, d / 12);
  tex.anisotropy = 4;
  woodFloorTexture.cache = tex;
  return tex;
}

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
    this.scene.background = new THREE.Color('#e7e1d7');
    // 暖色室內光：天光偏暖白、地面反光偏木色
    this.scene.add(new THREE.HemisphereLight('#fff7ea', '#b49a7c', 2.1));
    const sun = new THREE.DirectionalLight('#fff0da', 1.7);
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
      // 木地板（程式產生的木紋貼圖）
      const plate = new THREE.Mesh(new THREE.BoxGeometry(FLOOR_W, 0.3, FLOOR_D), [
        WALL_MAT(), WALL_MAT(), new THREE.MeshLambertMaterial({ map: woodFloorTexture(FLOOR_W, FLOOR_D), transparent: true }), WALL_MAT(), WALL_MAT(), WALL_MAT(),
      ]);
      plate.material.forEach((mt) => { mt.transparent = true; });
      plate.position.y = -0.15;
      g.add(plate);
      this.floorPlates.push(...plate.material.map((mt) => ({ material: mt })));
      // 外牆（後方與左側，讓等角視角看得到室內）：米白牆面＋木作直條飾板＋踢腳板
      const back = box(FLOOR_W, 3.4, 0.3, '#efe6d8'); back.position.set(0, 1.7, -FLOOR_D / 2); g.add(back);
      const left = box(0.3, 3.4, FLOOR_D, '#efe6d8'); left.position.set(-FLOOR_W / 2, 1.7, 0); g.add(left);
      const skirtB = box(FLOOR_W, 0.18, 0.06, WOOD_DARK); skirtB.position.set(0, 0.09, -FLOOR_D / 2 + 0.18); g.add(skirtB);
      const skirtL = box(0.06, 0.18, FLOOR_D, WOOD_DARK); skirtL.position.set(-FLOOR_W / 2 + 0.18, 0.09, 0); g.add(skirtL);
      const slats = new THREE.InstancedMesh(new THREE.BoxGeometry(0.16, 3.2, 0.08), new THREE.MeshLambertMaterial({ color: WOOD }), 40);
      const sm = new THREE.Matrix4();
      let si = 0;
      for (const x0 of [-2, 24]) for (let k = 0; k < 10; k++) { sm.makeTranslation(x0 + k * 0.32, 1.7, -FLOOR_D / 2 + 0.19); slats.setMatrixAt(si++, sm); }
      for (const z0 of [-20, 12]) for (let k = 0; k < 10; k++) { sm.makeTranslation(-FLOOR_W / 2 + 0.19, 1.7, z0 + k * 0.32); slats.setMatrixAt(si++, sm.clone().multiply(new THREE.Matrix4().makeRotationY(Math.PI / 2))); }
      g.add(slats);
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
    const cx = z.x0 + w / 2;
    const cz = z.z0 + d / 2;
    // 地毯：部門區是淡色地毯（帶一點部門色），功能區是木地板上的一塊小地毯
    const tint = new THREE.Color(z.color).lerp(new THREE.Color('#efe6d6'), z.kind === 'desk' ? 0.45 : 0.25);
    const inset = z.kind === 'desk' ? 0.5 : Math.min(w, d) * 0.18;
    const rug = new THREE.Mesh(new THREE.PlaneGeometry(w - inset * 2, d - inset * 2), new THREE.MeshLambertMaterial({ color: tint }));
    rug.rotation.x = -Math.PI / 2;
    rug.position.set(cx, 0.02, cz);
    g.add(rug);
    const border = new THREE.Mesh(new THREE.PlaneGeometry(w - inset * 2 + 0.3, d - inset * 2 + 0.3), new THREE.MeshLambertMaterial({ color: tint.clone().multiplyScalar(0.86) }));
    border.rotation.x = -Math.PI / 2;
    border.position.set(cx, 0.015, cz);
    g.add(border);
    this.buildPartition(g, z);
    // 部門區靠後牆放兩座書櫃
    if (z.kind === 'desk' && w >= 12) {
      for (const fx of [0.22, 0.78]) { const sh = this.bookshelf(Math.min(3.2, w * 0.18)); sh.position.set(z.x0 + w * fx, 0, z.z0 + 0.45); g.add(sh); }
    }
    // 角落盆栽
    const pl = this.plant(); pl.position.set(z.x1 - 0.9, 0, z.z0 + 0.9); g.add(pl);
    // 區域名牌改成畫面上的浮動標籤（HTML），在 updateLabels() 裡定位
    this.zoneTags = this.zoneTags || [];
    const el = document.createElement('div');
    el.className = 'zone-tag';
    el.innerHTML = `<b></b><span></span>`;
    el.querySelector('b').textContent = z.name;
    this.labels.appendChild(el);
    this.zoneTags.push({ zone: z, el, anchor: new THREE.Vector3(cx, floorY(z.floor) + 3.2, z.z0 + 0.4) });
  }

  /** 玻璃隔間＋木框：後方與左右三面，前方（靠走道）留門口 */
  buildPartition(g, z) {
    const h = 2.5;
    const frameMat = new THREE.MeshLambertMaterial({ color: WOOD_DARK });
    const add = (mesh, x, y, zz) => { mesh.position.set(x, y, zz); g.add(mesh); };
    const run = (x0, z0, x1, z1, { door = false } = {}) => {
      const len = Math.hypot(x1 - x0, z1 - z0);
      const along = x1 !== x0;
      const segs = door ? [[0, len / 2 - 1.2], [len / 2 + 1.2, len]] : [[0, len]];
      for (const [a, b] of segs) {
        const L = b - a;
        if (L <= 0.2) continue;
        const mid = (a + b) / 2;
        const px = along ? x0 + mid : x0;
        const pz = along ? z0 : z0 + mid;
        const glass = new THREE.Mesh(new THREE.BoxGeometry(along ? L : 0.05, h - 0.2, along ? 0.05 : L), GLASS_MAT);
        add(glass, px, h / 2, pz);
        const rail = new THREE.Mesh(new THREE.BoxGeometry(along ? L : 0.12, 0.1, along ? 0.12 : L), frameMat);
        add(rail, px, h, pz);
        const base = new THREE.Mesh(new THREE.BoxGeometry(along ? L : 0.14, 0.14, along ? 0.14 : L), frameMat);
        add(base, px, 0.07, pz);
        // 木框直柱，每 3 公尺一根
        const n = Math.max(1, Math.round(L / 3));
        for (let k = 0; k <= n; k++) {
          const t = a + (L * k) / n;
          const post = new THREE.Mesh(new THREE.BoxGeometry(0.12, h, 0.12), frameMat);
          add(post, along ? x0 + t : x0, h / 2, along ? z0 : z0 + t);
        }
      }
    };
    // 碰到建築外牆的那一面不加隔間
    if (z.z0 > -FLOOR_D / 2 + 0.5) run(z.x0, z.z0, z.x1, z.z0);
    if (z.x0 > -FLOOR_W / 2 + 0.5) run(z.x0, z.z0, z.x0, z.z1);
    if (z.x1 < FLOOR_W / 2 - 0.5) run(z.x1, z.z0, z.x1, z.z1);
    // 功能區前方也加玻璃，中間留門口（部門大區前方開放，方便看座位）
    if (z.kind === 'room' && z.z1 < FLOOR_D / 2 - 0.5) run(z.x0, z.z1, z.x1, z.z1, { door: true });
  }

  /** 書櫃：木框＋幾排彩色書背 */
  bookshelf(w = 3) {
    const g = new THREE.Group();
    // 開放式書櫃：背板、左右側板、頂板，書放在前面看得到
    const backP = box(w, 2.3, 0.06, '#6b4a30'); backP.position.set(0, 1.15, -0.22); g.add(backP);
    for (const sx of [-w / 2 + 0.05, w / 2 - 0.05]) { const side = box(0.1, 2.3, 0.5, WOOD); side.position.set(sx, 1.15, 0); g.add(side); }
    const topP = box(w, 0.08, 0.5, WOOD); topP.position.set(0, 2.3, 0); g.add(topP);
    const colors = ['#8a3b2f', '#2f5d7c', '#c9a227', '#4d7a4a', '#e8e1d3', '#6b4c8a', '#b5652b'];
    const n = Math.floor((w - 0.3) / 0.16);
    const books = new THREE.InstancedMesh(new THREE.BoxGeometry(0.12, 0.42, 0.34), new THREE.MeshLambertMaterial({ color: '#ffffff' }), n * 3);
    const m = new THREE.Matrix4();
    let k = 0;
    for (let row = 0; row < 3; row++) {
      for (let i = 0; i < n; i++) {
        const tall = 0.75 + ((i * 7 + row * 3) % 4) * 0.08;
        m.compose(new THREE.Vector3(-w / 2 + 0.2 + i * 0.16, 0.42 + row * 0.7 + (0.42 * tall) / 2 - 0.02, 0.05), new THREE.Quaternion(), new THREE.Vector3(1, tall, 1));
        books.setMatrixAt(k, m);
        books.setColorAt(k, new THREE.Color(colors[(i * 3 + row * 5) % colors.length]));
        if ((i + row * 2) % 6 === 5) books.setMatrixAt(k, new THREE.Matrix4().makeScale(0, 0, 0)); // 留空位
        k++;
      }
      const plank = box(w - 0.2, 0.06, 0.48, WOOD_DARK); plank.position.set(0, 0.38 + row * 0.7, 0.02); g.add(plank);
    }
    g.add(books);
    return g;
  }

  buildRooms() {
    const g1 = this.floorGroups.get(1);
    const zone = (id) => ZONES.find((z) => z.id === id);
    // 接待櫃台
    const rc = zone('reception');
    // 圓形接待台：米色圓台＋弧形木櫃台＋中央發光的全息標誌（只是裝飾，緩慢旋轉）
    const rx = rc.x0 + 8; const rz = rc.z0 + 6.5;
    const dais = new THREE.Mesh(new THREE.CylinderGeometry(4.2, 4.4, 0.22, 48), new THREE.MeshLambertMaterial({ color: '#efe4d2' }));
    dais.position.set(rx, 0.11, rz); g1.add(dais);
    const daisEdge = new THREE.Mesh(new THREE.TorusGeometry(4.3, 0.06, 6, 64), new THREE.MeshBasicMaterial({ color: '#c8a878' }));
    daisEdge.rotation.x = -Math.PI / 2; daisEdge.position.set(rx, 0.22, rz); g1.add(daisEdge);
    const counter = new THREE.Mesh(new THREE.CylinderGeometry(2.4, 2.4, 1.05, 40, 1, true, Math.PI * 0.15, Math.PI * 1.7), new THREE.MeshLambertMaterial({ color: '#f3ece0', side: THREE.DoubleSide }));
    counter.position.set(rx, 0.75, rz); g1.add(counter);
    const counterTop = new THREE.Mesh(new THREE.TorusGeometry(2.4, 0.12, 6, 40, Math.PI * 1.7), new THREE.MeshLambertMaterial({ color: WOOD }));
    counterTop.rotation.set(-Math.PI / 2, 0, Math.PI * 0.65); counterTop.position.set(rx, 1.28, rz); g1.add(counterTop);
    this.holo = new THREE.Mesh(new THREE.OctahedronGeometry(0.9), new THREE.MeshBasicMaterial({ color: '#8fd3f4', transparent: true, opacity: 0.55, depthWrite: false }));
    this.holo.position.set(rx, 3.0, rz); g1.add(this.holo);
    const holoEdges = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.OctahedronGeometry(0.92)), new THREE.LineBasicMaterial({ color: '#d6f2ff' }));
    this.holo.add(holoEdges);
    this.holoRing = new THREE.Mesh(new THREE.RingGeometry(1.1, 1.3, 48).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color: '#8fd3f4', transparent: true, opacity: 0.5, side: THREE.DoubleSide, depthWrite: false }));
    this.holoRing.position.set(rx, 1.32, rz); g1.add(this.holoRing);
    const rt = textTexture('AI Agency Office', { color: '#fff', bg: '#3a2a1e', size: 56 });
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(4.2, 4.2 / rt.aspect), new THREE.MeshBasicMaterial({ map: rt.tex }));
    sign.position.set(rx, 0.75, rz + 2.42); g1.add(sign);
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
    if (!this._plantMats) this._plantMats = { pot: new THREE.MeshLambertMaterial({ color: '#f1ece4' }), a: new THREE.MeshLambertMaterial({ color: '#3f7d3b' }), b: new THREE.MeshLambertMaterial({ color: '#5a9b4c' }) };
    const M = this._plantMats;
    const pot = new THREE.Mesh(new THREE.CylinderGeometry(0.38, 0.28, 0.6, 14), M.pot);
    pot.position.y = 0.3; g.add(pot);
    // 幾團葉子疊出蓬鬆的盆栽
    for (const [x, y, z, r, mat] of [[0, 1.05, 0, 0.55, M.a], [0.3, 1.35, 0.1, 0.42, M.b], [-0.28, 1.3, -0.12, 0.4, M.b], [0.05, 1.6, -0.05, 0.36, M.a]]) {
      const leaf = new THREE.Mesh(new THREE.IcosahedronGeometry(r, 1), mat);
      leaf.position.set(x, y, z); g.add(leaf);
    }
    return g;
  }

  sofa() {
    const g = new THREE.Group();
    const fabric = '#5f7a58';
    const seat = box(4, 0.45, 1.4, fabric); seat.position.y = 0.32; g.add(seat);
    const back = box(4, 0.85, 0.35, '#4f6a4a'); back.position.set(0, 0.8, -0.55); g.add(back);
    for (const sx of [-2.05, 2.05]) { const arm = box(0.3, 0.7, 1.4, '#4f6a4a'); arm.position.set(sx, 0.45, 0); g.add(arm); }
    for (const sx of [-1, 1]) { const cush = box(1.6, 0.16, 1.1, '#e9e2d2'); cush.position.set(sx, 0.62, 0.08); g.add(cush); }
    return g;
  }

  chair() {
    const g = new THREE.Group();
    const seat = box(0.6, 0.12, 0.6, '#2c2c2e'); seat.position.y = 0.48; g.add(seat);
    const back = box(0.6, 0.7, 0.1, '#2c2c2e'); back.position.set(0, 0.85, -0.3); g.add(back);
    const leg = box(0.08, 0.42, 0.08, '#8a8f96'); leg.position.y = 0.21; g.add(leg);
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
      // 身體用膠囊形（圓潤的上衣），頭上加頭髮
      body: mk(new THREE.CapsuleGeometry(0.22, 0.24, 4, 12).scale(1.12, 1, 0.72), lambert()),
      head: mk(new THREE.SphereGeometry(0.21, 14, 12), lambert()),
      hair: mk(new THREE.SphereGeometry(0.228, 14, 8, 0, Math.PI * 2, 0, Math.PI * 0.55).translate(0, 0.02, -0.025), lambert()),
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
      desk: mk(new THREE.BoxGeometry(1.4, 0.75, 0.7), new THREE.MeshLambertMaterial({ color: WOOD_LIGHT })),
      chair: mk(new THREE.BoxGeometry(0.55, 0.12, 0.55), new THREE.MeshLambertMaterial({ color: '#2c2c2e' })),
      chairBack: mk(new THREE.BoxGeometry(0.55, 0.65, 0.08), new THREE.MeshLambertMaterial({ color: '#2c2c2e' })),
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
      const parent = k === 'leaf' ? this.parts.book : k === 'pen' ? this.parts.armR : k === 'hair' ? this.parts.head : this.rig;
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
      p.hair.setColorAt(st.idx, new THREE.Color(a.status === 'offline' ? '#8a8f96' : HAIR[Math.floor(hash(a.id + 'h') * HAIR.length)]));
      const mc = STATUS_COLORS[a.status];
      p.marker.setColorAt(st.idx, new THREE.Color(mc || '#ffffff'));
      st.activity = a.activity ? a.activity.id : null;
      const screen = a.status === 'working' && st.activity === 'searching' ? '#b7f0ff' : SCREEN_COLORS[a.status] || SCREEN_COLORS.idle;
      this.furniture.screen.setColorAt(st.idx, new THREE.Color(screen));
    }
    for (const im of [...Object.values(this.people), this.furniture.screen]) if (im.instanceColor) im.instanceColor.needsUpdate = true;

    // 區域名牌上的數字：該部門員工的真實交付件數（待驗收＋已驗收）與目前執行中人數
    const zoneStats = new Map();
    for (const a of agents) {
      const zid = zoneForDept(a.department && a.department.id).id;
      const zs = zoneStats.get(zid) || { delivered: 0, working: 0, staff: 0 };
      zs.staff += 1;
      zs.delivered += (a.taskStats && a.taskStats.delivered) || 0;
      if (a.status === 'working' || a.status === 'meeting') zs.working += 1;
      zoneStats.set(zid, zs);
    }
    for (const zt of this.zoneTags || []) {
      const zs = zoneStats.get(zt.zone.id);
      const text = zt.zone.kind === 'desk' && zs ? `✓${zs.delivered}${zs.working ? ` · 工作中 ${zs.working}` : ''}` : '';
      const sp = zt.el.querySelector('span');
      if (sp.textContent !== text) sp.textContent = text;
      zt.el.title = zs ? `${zt.zone.name}：${zs.staff} 位員工，累計交付 ${zs.delivered} 件（含待驗收），執行中 ${zs.working} 位` : zt.zone.name;
    }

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
    if (this.holo) { this.holo.rotation.y = t * 0.6; this.holo.position.y = 3.0 + Math.sin(t * 1.4) * 0.12; this.holoRing.material.opacity = 0.35 + Math.sin(t * 2) * 0.15; }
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
      const dept = DEPT_SHORT[st.data.department && st.data.department.id] || '';
      if (el.dataset.text !== text) { el.innerHTML = ''; if (dept) { const d = document.createElement('i'); d.textContent = dept; el.appendChild(d); } el.appendChild(document.createTextNode(text)); el.dataset.text = text; }
      el.dataset.status = st.status;
      el.dataset.errand = errandLabel ? st.errand.kind : '';
      el.style.borderLeftColor = errandLabel ? ({ deliver: '#4ade80', summon: '#ffc94d', lounge: '#94d3a2' }[st.errand.kind] || '') : '';
      el.classList.toggle('sel', st.id === this.selectedId);
      v.set(st.pos.x, st.pos.y + 2.45, st.pos.z).project(this.camera);
      el.style.transform = `translate(${((v.x + 1) / 2) * r.width}px, ${((1 - v.y) / 2) * r.height}px) translate(-50%, -100%)`;
      el.hidden = v.z > 1 || v.z < -1;
    }
    for (const [id, el] of this.labelEls) if (!keep.has(id)) { el.remove(); this.labelEls.delete(id); }
    // 區域名牌（只顯示目前樓層的）
    for (const zt of this.zoneTags || []) {
      const show = this.floor === 0 ? false : zt.zone.floor === this.floor;
      if (!show) { zt.el.hidden = true; continue; }
      v.copy(zt.anchor).project(this.camera);
      zt.el.hidden = v.z > 1 || v.z < -1;
      zt.el.style.transform = `translate(${((v.x + 1) / 2) * r.width}px, ${((1 - v.y) / 2) * r.height}px) translate(-50%, -100%)`;
    }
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
