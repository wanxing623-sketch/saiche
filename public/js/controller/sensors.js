/**
 * 陀螺仪转向核心（纯 Web，无原生依赖）
 *
 * 设计说明
 * 1. 不自己积分陀螺仪角速度（那是漂移的主因），而是用 `deviceorientation` 的
 *    alpha/beta/gamma —— 它已经过 OS 传感器融合（iOS CoreMotion / Android ROTATION_VECTOR）。
 * 2. 不用 gamma 直接当转向（那会把握持姿势写死）。这里把欧拉角还原成
 *    设备→世界的旋转矩阵，再把重力方向转到设备坐标系，取重力在「屏幕平面」内的方位角。
 *    于是无论竖持/横持/半躺，只要像拧方向盘那样绕屏幕法线旋转，都会线性映射到转向角。
 * 3. 处理链：自适应 EMA → 死区（死区外连续，无跳变）→ 非线性（中心灵敏、大角度渐钝）
 *    → 输出平滑。零位由「归零」按钮标定，换握姿只需再点一次。
 */

const DEG = Math.PI / 180;
const sin = Math.sin;
const cos = Math.cos;

/**
 * W3C DeviceOrientation 的 Z-X'-Y'' 欧拉角 → 设备→世界 旋转矩阵（行优先）
 * R = Rz(alpha) · Rx(beta) · Ry(gamma)
 * 世界坐标系：x 东、y 北、z 上
 */
export function rotationFromEuler(alphaDeg, betaDeg, gammaDeg) {
  const a = alphaDeg * DEG, b = betaDeg * DEG, g = gammaDeg * DEG;
  const ca = cos(a), sa = sin(a), cb = cos(b), sb = sin(b), cg = cos(g), sg = sin(g);
  // Rz(a) * Rx(b) * Ry(g)
  return [
    ca * cg - sa * sb * sg, -sa * cb, ca * sg + sa * sb * cg,
    sa * cg + ca * sb * sg, ca * cb, sa * sg - ca * sb * cg,
    -cb * sg, sb, cb * cg,
  ];
}

/**
 * 重力方向在设备坐标系中的单位向量。
 * 世界重力 = (0, 0, -1)，设备系 = Rᵀ · 世界重力
 */
export function gravityInDevice(alphaDeg, betaDeg, gammaDeg) {
  const R = rotationFromEuler(alphaDeg, betaDeg, gammaDeg);
  // Rᵀ · (0,0,-1) = -(第三行)
  return { x: -R[6], y: -R[7], z: -R[8] };
}

/** 重力投影到屏幕平面后的方位角（度）。0 = 竖直握持、重力朝屏幕下方 */
export function screenAngle(g) {
  return Math.atan2(g.x, -g.y) / DEG;
}

export class SteeringSensor {
  constructor(win = typeof window !== 'undefined' ? window : null) {
    this.win = win;
    this.raw = 0;          // 当前握持角（度，屏幕平面内）
    this.neutral = 0;      // 校准零位
    this.hasSignal = false;
    this.supported = !!win && 'DeviceOrientationEvent' in win;
    this._filtered = 0;
    this._started = false;
    this._out = 0;
    this._lastTs = 0;
    this.listeners = new Set();
    this._handler = (e) => this._onOrientation(e);
  }

  /** iOS 13+：必须在用户手势（click/touch）里调用 */
  async requestPermission() {
    const w = this.win;
    if (!w) return false;
    const D = w.DeviceOrientationEvent;
    if (D && typeof D.requestPermission === 'function') {
      const res = await D.requestPermission();
      if (res !== 'granted') throw new Error('MOTION_DENIED');
    }
    const M = w.DeviceMotionEvent;
    if (M && typeof M.requestPermission === 'function') {
      try { await M.requestPermission(); } catch {}
    }
    return true;
  }

  start() {
    if (!this.win || this._started) return;
    this._started = true;
    this.win.addEventListener('deviceorientation', this._handler, { passive: true });
    setTimeout(() => {
      if (!this.hasSignal) this._emit({ type: 'nosignal' });
    }, 3000);
  }

  stop() {
    this.win?.removeEventListener('deviceorientation', this._handler);
    this._started = false;
  }

  _emit(evt) {
    for (const fn of this.listeners) fn(evt);
  }

  _onOrientation(e) {
    if (e.alpha == null || e.beta == null || e.gamma == null) return;
    const g = gravityInDevice(e.alpha, e.beta, e.gamma);
    let deg = screenAngle(g);
    // 横屏时用户的「左右拧」方向跟着屏幕转
    const so = (this.win?.screen?.orientation?.angle ?? this.win?.orientation ?? 0) || 0;
    deg += so;
    deg = (((deg + 180) % 360) + 360) % 360 - 180;

    this.hasSignal = true;
    this.raw = deg;

    const now = this.win.performance?.now?.() ?? Date.now();
    const dt = this._lastTs ? Math.min(64, now - this._lastTs) : 16;
    this._lastTs = now;
    // 自适应 EMA：采样间隔越大，新数据权重越高（低延迟 + 抗抖）
    const alpha = Math.min(0.92, Math.max(0.25, dt / 30));
    let diff = deg - this._filtered;
    if (diff > 180) diff -= 360;
    if (diff < -180) diff += 360;
    this._filtered += diff * alpha;
    this._filtered = (((this._filtered + 180) % 360) + 360) % 360 - 180;
    this._emit({ type: 'sample' });
  }

  onChange(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  calibrate() {
    this.neutral = this._filtered;
    this._out = 0;
  }

  /** 相对零位的角度差（-180..180，度） */
  delta() {
    let d = this._filtered - this.neutral;
    if (d > 180) d -= 360;
    if (d < -180) d += 360;
    return d;
  }

  /**
   * @param {object} o
   * @param {number} o.range    打满方向需要的转动角度（度）
   * @param {number} o.deadzone 中心死区（度）
   * @param {number} o.curve    0=线性，1=中心最灵敏
   * @param {boolean} o.invert
   * @param {number} o.smooth   0..1 输出平滑
   * @param {number} [o.dt]     帧间隔（秒），用于平滑；缺省用固定 16ms
   */
  steer(o = {}) {
    const { range = 55, deadzone = 2.5, curve = 0.55, invert = false, smooth = 0.45 } = o;
    let d = this.delta();
    const ad = Math.abs(d);
    if (ad < deadzone) d = 0;
    else d = Math.sign(d) * (ad - deadzone); // 死区外连续

    let x = Math.max(-1, Math.min(1, d / Math.max(5, range)));
    const k = 1 - curve * 0.75;
    x = Math.sign(x) * Math.abs(x) ** k;
    if (invert) x = -x;

    const target = x * 0.995;
    this._out += (target - this._out) * (1 - smooth * 0.7);
    return Math.max(-1, Math.min(1, this._out));
  }
}
