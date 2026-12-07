/**
 * 赛道生成器 —— 一条闭合的赛车环道
 * 输出中心线（Catmull-Rom 采样）、路面几何、路肩、看台与地形参数。
 */
import * as THREE from 'three';

export const TRACK = {
  halfWidth: 9,       // 半宽（米）
  segments: 900,      // 采样点数量
  wallMargin: 2.2,    // 护栏距离路面边缘
};

/**
 * 闭合控制点：极坐标谐波 + 局部 S 弯
 * 用公式生成而不是手写坐标，保证不自交、曲率半径可控（最小 ~30m，适合 22m 宽的路面）。
 */
export function generateControlPoints({ radius = 210, count = 26 } = {}) {
  const gauss = (th, c, w) => Math.exp(-(((th - c) / w) ** 2));
  const out = [];
  for (let i = 0; i < count; i++) {
    const th = (i / count) * Math.PI * 2;
    let r =
      radius +
      46 * Math.sin(2 * th + 0.7) +
      22 * Math.sin(3 * th + 2.4) +
      9 * Math.sin(5 * th + 1.1);
    // 两个反向鼓包 → 一段连续 S 弯
    r += 34 * gauss(th, 1.15, 0.3) - 34 * gauss(th, 1.62, 0.3);
    out.push([Math.cos(th) * r, Math.sin(th) * r]);
  }
  return out;
}

function catmullRom(p0, p1, p2, p3, t) {
  const t2 = t * t, t3 = t2 * t;
  const f = (a, b, c, d) =>
    0.5 * ((2 * b) + (-a + c) * t + (2 * a - 5 * b + 4 * c - d) * t2 + (-a + 3 * b - 3 * c + d) * t3);
  return [f(p0[0], p1[0], p2[0], p3[0]), f(p0[1], p1[1], p2[1], p3[1])];
}

export class Track {
  constructor() {
    const pts = this.center = [];
    const CP = generateControlPoints();
    const n = CP.length;
    const per = Math.ceil(TRACK.segments / n);
    for (let i = 0; i < n; i++) {
      const p0 = CP[(i - 1 + n) % n];
      const p1 = CP[i];
      const p2 = CP[(i + 1) % n];
      const p3 = CP[(i + 2) % n];
      for (let j = 0; j < per; j++) pts.push(catmullRom(p0, p1, p2, p3, j / per));
    }
    this.count = pts.length;

    // 弧长 & 切线
    this.lengths = new Float32Array(this.count + 1);
    this.tangents = [];
    for (let i = 0; i < this.count; i++) {
      const a = pts[i], b = pts[(i + 1) % this.count];
      const dx = b[0] - a[0], dz = b[1] - a[1];
      const len = Math.hypot(dx, dz) || 1e-6;
      this.tangents.push([dx / len, dz / len]);
      this.lengths[i + 1] = this.lengths[i] + len;
    }
    this.total = this.lengths[this.count];
    this.totalLength = this.total;
    this.wallOffset = TRACK.halfWidth + TRACK.wallMargin;

    // 曲率（单位：1/m），用于 HUD 提示 / 后续 AI 走线
    const ds = this.total / this.count;
    this.curvature = new Float32Array(this.count);
    for (let i = 0; i < this.count; i++) {
      const a = this.tangents[(i - 6 + this.count) % this.count];
      const b = this.tangents[(i + 6) % this.count];
      const da = Math.atan2(b[0], b[1]) - Math.atan2(a[0], a[1]);
      this.curvature[i] = Math.abs(((da + Math.PI * 3) % (Math.PI * 2)) - Math.PI) / (12 * ds);
    }
    this.minRadius = 1 / Math.max(...this.curvature);
  }

  /** 进度 s(0..1) → 中心线上的点与切线 */
  at(progress) {
    const i = ((Math.round(progress * this.count) % this.count) + this.count) % this.count;
    return { x: this.center[i][0], z: this.center[i][1], tx: this.tangents[i][0], tz: this.tangents[i][1], index: i };
  }

  /** 某个进度处、横向偏移 off 米的点 */
  offsetPoint(index, off) {
    const i = ((index % this.count) + this.count) % this.count;
    const nx = -this.tangents[i][1], nz = this.tangents[i][0];
    return [this.center[i][0] + nx * off, this.center[i][1] + nz * off];
  }

  /** 世界坐标 (x,z) → 最近的赛道参数 { index, offset(横向偏移), progress(0..1) } */
  project(x, z) {
    let best = Infinity, bi = 0;
    // 沿中心线粗扫 + 局部精修（900 点足够快，60Hz 下无压力）
    for (let i = 0; i < this.count; i += 3) {
      const dx = x - this.center[i][0], dz = z - this.center[i][1];
      const d = dx * dx + dz * dz;
      if (d < best) { best = d; bi = i; }
    }
    for (let k = -4; k <= 4; k++) {
      const i = (bi + k + this.count) % this.count;
      const dx = x - this.center[i][0], dz = z - this.center[i][1];
      const d = dx * dx + dz * dz;
      if (d < best) { best = d; bi = i; }
    }
    const [tx, tz] = this.tangents[bi];
    const dx = x - this.center[bi][0], dz = z - this.center[bi][1];
    // 左法向 = (-tz, tx)？
    const offset = dx * -tz + dz * tx;
    return { index: bi, offset, progress: this.lengths[bi] / this.total, dist: Math.sqrt(best) };
  }

  /** 起跑位置：中心线 0 号点，车头指向切线 */
  startPose() {
    const [x, z] = this.center[0];
    const [tx, tz] = this.tangents[0];
    return { x, z, heading: Math.atan2(tx, tz) };
  }

  /** 生成路面 / 路肩 / 护栏 / 草地 几何体 */
  build(scene) {
    const { halfWidth } = TRACK;
    const group = new THREE.Group();

    // ---------- 路面 ----------
    const roadPos = [], roadUv = [], roadIdx = [];
    const curbPos = [], curbCol = [], curbIdx = [];
    const lanePos = [], laneIdx = [];

    for (let i = 0; i < this.count; i++) {
      const [x, z] = this.center[i];
      const [tx, tz] = this.tangents[i];
      const nx = -tz, nz = tx; // 左法向
      const p = (o) => [x + nx * o, z + nz * o];
      const L = p(halfWidth), R = p(-halfWidth);
      roadPos.push(L[0], 0, L[1], R[0], 0, R[1]);
      const v = this.lengths[i] / 18;
      roadUv.push(0, v, 1, v);

      // 路肩（红白相间）
      const cL = p(halfWidth + 1.4), cR = p(-halfWidth - 1.4);
      const stripe = Math.floor(this.lengths[i] / 6) % 2;
      const colA = new THREE.Color(stripe ? 0xe11d48 : 0xf8fafc);
      const colB = new THREE.Color(stripe ? 0xf8fafc : 0xe11d48);
      curbPos.push(L[0], 0.02, L[1], cL[0], 0.02, cL[1]);
      curbPos.push(R[0], 0.02, R[1], cR[0], 0.02, cR[1]);
      curbCol.push(colA.r, colA.g, colA.b, colA.r, colA.g, colA.b);
      curbCol.push(colB.r, colB.g, colB.b, colB.r, colB.g, colB.b);

      // 中心虚线
      if (Math.floor(this.lengths[i] / 8) % 2 === 0) {
        const lw = p(0.24), rw = p(-0.24);
        lanePos.push(lw[0], 0.012, lw[1], rw[0], 0.012, rw[1]);
      }
    }

    const N = this.count;
    const idx = (a, b, c) => (a < N && b < N && c < N ? [a, b, c] : [a % N, b % N, c % N]);
    for (let i = 0; i < N; i++) {
      const j = (i + 1) % N;
      const a = i * 2, b = i * 2 + 1, c = j * 2, d = j * 2 + 1;
      roadIdx.push(...idx(a, c, b), ...idx(b, c, d));
      const ca = i * 4, cb = i * 4 + 1, cc = i * 4 + 2, cd = i * 4 + 3;
      const ea = j * 4, eb = j * 4 + 1, ec = j * 4 + 2, ed = j * 4 + 3;
      curbIdx.push(ca, ea, cb, cb, ea, eb); // 左
      curbIdx.push(cc, cd, ec, cd, ed, ec); // 右
    }
    const laneSegs = lanePos.length / 6;
    for (let i = 0; i < laneSegs - 1; i++) {
      if (Math.floor(i / 2) % 2 !== 0) continue;
      const a = i * 2, b = i * 2 + 1, c = (i + 1) * 2, d = (i + 1) * 2 + 1;
      laneIdx.push(a, c, b, b, c, d);
    }

    const roadGeo = new THREE.BufferGeometry();
    roadGeo.setAttribute('position', new THREE.Float32BufferAttribute(roadPos, 3));
    roadGeo.setAttribute('uv', new THREE.Float32BufferAttribute(roadUv, 2));
    roadGeo.setIndex(roadIdx);
    roadGeo.computeVertexNormals();
    const asphalt = new THREE.MeshStandardMaterial({ color: 0x2b2f36, roughness: 0.92, metalness: 0.04 });
    const road = new THREE.Mesh(roadGeo, asphalt);
    road.receiveShadow = true;
    group.add(road);

    const curbGeo = new THREE.BufferGeometry();
    curbGeo.setAttribute('position', new THREE.Float32BufferAttribute(curbPos, 3));
    curbGeo.setAttribute('color', new THREE.Float32BufferAttribute(curbCol, 3));
    curbGeo.setIndex(curbIdx);
    curbGeo.computeVertexNormals();
    const curbs = new THREE.Mesh(curbGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.75 }));
    group.add(curbs);

    // 整块地面（圆形），避免沿中心线铺条带在弯道内侧自交
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(760, 64),
      new THREE.MeshStandardMaterial({ color: 0x16321f, roughness: 1 })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.08;
    ground.receiveShadow = true;
    group.add(ground);

    if (laneIdx.length) {
      const laneGeo = new THREE.BufferGeometry();
      laneGeo.setAttribute('position', new THREE.Float32BufferAttribute(lanePos, 3));
      laneGeo.setIndex(laneIdx);
      const lane = new THREE.Mesh(laneGeo, new THREE.MeshBasicMaterial({ color: 0x9aa4b2, transparent: true, opacity: 0.5 }));
      group.add(lane);
    }

    // ---------- 护栏（实例化柱子 + 连续带） ----------
    const barrierPos = [], barrierIdx = [];
    const wallOff = halfWidth + TRACK.wallMargin;
    for (let i = 0; i < N; i += 2) {
      const [x, z] = this.center[i];
      const [tx, tz] = this.tangents[i];
      const nx = -tz, nz = tx;
      for (const off of [wallOff, -wallOff]) {
        barrierPos.push(x + nx * off, 0, z + nz * off);
      }
    }
    const rows = barrierPos.length / 3 / 2;
    for (let i = 0; i < rows; i++) {
      const j = (i + 1) % rows;
      const a = i * 2, b = i * 2 + 1, c = j * 2, d = j * 2 + 1;
      barrierIdx.push(a, c, b, b, c, d);
    }
    const bGeo = new THREE.BufferGeometry();
    bGeo.setAttribute('position', new THREE.Float32BufferAttribute(barrierPos, 3));
    bGeo.setIndex(barrierIdx);
    bGeo.computeVertexNormals();
    const barrier = new THREE.Mesh(
      bGeo,
      new THREE.MeshStandardMaterial({ color: 0x39424f, roughness: 0.4, metalness: 0.6, side: THREE.DoubleSide })
    );
    barrier.position.y = 0.9;
    group.add(barrier);
    // 上下两条发光边
    for (const y of [0.15, 1.7]) {
      const cap = barrier.clone();
      cap.material = new THREE.MeshBasicMaterial({ color: y > 1 ? 0x22d3ee : 0x0e1620, side: THREE.DoubleSide });
      cap.position.y = y;
      cap.scale.y = 1;
      group.add(cap);
    }
    // ---------- 起点线 ----------
    const [sx, sz] = this.center[0];
    const [stx, stz] = this.tangents[0];
    const startLine = new THREE.Mesh(
      new THREE.PlaneGeometry(halfWidth * 2, 3),
      new THREE.MeshBasicMaterial({ color: 0xf8fafc })
    );
    startLine.rotation.x = -Math.PI / 2;
    startLine.rotation.z = -Math.atan2(stx, stz);
    startLine.position.set(sx, 0.015, sz);
    group.add(startLine);

    // 起跑门架
    const gantry = new THREE.Group();
    const postGeo = new THREE.BoxGeometry(0.7, 8, 0.7);
    const postMat = new THREE.MeshStandardMaterial({ color: 0x1b2430, metalness: 0.7, roughness: 0.35 });
    for (const s of [-1, 1]) {
      const post = new THREE.Mesh(postGeo, postMat);
      post.position.set(s * (halfWidth + 1), 4, 0);
      gantry.add(post);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry((halfWidth + 1) * 2, 1.5, 1), postMat);
    beam.position.y = 7.6;
    gantry.add(beam);
    const banner = new THREE.Mesh(
      new THREE.PlaneGeometry((halfWidth + 1) * 2 - 1.4, 1.1),
      new THREE.MeshBasicMaterial({ color: 0x22d3ee })
    );
    banner.position.set(0, 7.6, 0.52);
    gantry.add(banner);
    gantry.position.set(sx, 0, sz);
    gantry.rotation.y = Math.atan2(stx, stz);
    group.add(gantry);

    // ---------- 看台 + 广告牌 ----------
    const stands = new THREE.Group();
    const stepGeo = new THREE.BoxGeometry(44, 1.2, 3);
    const stepMat = new THREE.MeshStandardMaterial({ color: 0x1d2632, roughness: 0.8 });
    const standAt = new THREE.Vector3(sx + 30, 0, sz + 24);
    for (let k = 0; k < 7; k++) {
      const step = new THREE.Mesh(stepGeo, stepMat);
      step.position.set(0, 0.6 + k * 1.2, -k * 3);
      stands.add(step);
    }
    const crowdGeo = new THREE.BoxGeometry(0.7, 0.9, 0.7);
    const crowdMat = new THREE.MeshStandardMaterial({ color: 0xffb86b, roughness: 0.9 });
    const crowd = new THREE.InstancedMesh(crowdGeo, crowdMat, 260);
    const m4 = new THREE.Matrix4();
    for (let k = 0; k < 260; k++) {
      const row = k % 7, col = Math.floor(k / 7);
      m4.makeTranslation(-21 + col * 1.1, 1.35 + row * 1.2, -row * 3 - 0.6 + (Math.random() - 0.5) * 0.5);
      crowd.setMatrixAt(k, m4);
    }
    crowd.instanceMatrix.needsUpdate = true;
    stands.add(crowd);
    stands.position.copy(standAt);
    stands.rotation.y = -0.5;
    group.add(stands);

    // ---------- 路灯 / 树（实例化） ----------
    const treeGeo = new THREE.ConeGeometry(2.4, 8, 6);
    const treeMat = new THREE.MeshStandardMaterial({ color: 0x0f3b25, roughness: 1 });
    const treeCount = 160;
    const trees = new THREE.InstancedMesh(treeGeo, treeMat, treeCount);
    for (let k = 0; k < treeCount; k++) {
      const t = (k / treeCount) * this.count;
      const i = Math.floor(t) % N;
      const [x, z] = this.center[i];
      const [tx, tz] = this.tangents[i];
      const nx = -tz, nz = tx;
      const side = k % 2 ? 1 : -1;
      const off = (wallOff + 12 + Math.random() * 40) * side;
      const s = 0.7 + Math.random() * 0.9;
      m4.compose(
        new THREE.Vector3(x + nx * off, 4 * s, z + nz * off),
        new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.random() * 6.28),
        new THREE.Vector3(s, s, s)
      );
      trees.setMatrixAt(k, m4);
    }
    trees.instanceMatrix.needsUpdate = true;
    group.add(trees);

    // ---------- 远山 ----------
    const hillGeo = new THREE.ConeGeometry(120, 70, 5);
    const hillMat = new THREE.MeshStandardMaterial({ color: 0x1a2530, roughness: 1, flatShading: true });
    for (let k = 0; k < 16; k++) {
      const a = (k / 16) * Math.PI * 2;
      const d = 420 + Math.random() * 160;
      const h = new THREE.Mesh(hillGeo, hillMat);
      h.position.set(Math.cos(a) * d + 140, -8, Math.sin(a) * d + 160);
      h.scale.setScalar(0.7 + Math.random() * 0.9);
      h.rotation.y = Math.random();
      group.add(h);
    }

    scene.add(group);
    this.group = group;
    return group;
  }
}
