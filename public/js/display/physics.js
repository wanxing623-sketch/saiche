/**
 * 街机式车辆物理 —— 单车模型 + 侧向抓地力钳制
 * 目标是「好开」而不是「拟真」：低速转向快、高速稳定、漂移可控。
 */
export const CAR = {
  mass: 1200,
  wheelBase: 2.7,
  maxSteer: 0.52,        // 方向盘满打时前轮角（rad）
  engineForce: 9200,     // N
  brakeForce: 15000,
  reverseForce: 4200,
  dragCoef: 0.45,
  rollResist: 12,
  maxGripLat: 13500,     // 侧向抓地上限（N）
  gripSmooth: 7.5,
  driftGripScale: 0.42,  // 手刹/大侧滑时的抓地衰减
  maxSpeed: 78,          // m/s ≈ 280 km/h
  engineCurve: 0.62,     // 越高高速乏力越明显
};

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));

export class Car {
  constructor() {
    this.reset(0, -14);
  }

  reset(x = 0, z = -14) {
    this.x = x;
    this.z = z;
    this.heading = 0;     // 车头朝向（0 = +z 方向? 见下方约定）
    this.vx = 0;          // 世界速度
    this.vz = 0;
    this.speed = 0;       // 沿车头方向速度（m/s，前进为正）
    this.lateral = 0;     // 侧向速度
    this.yawRate = 0;
    this.steer = 0;       // 当前实际转向角（-1..1）
    this.wheelAngle = 0;
    this.gear = 1;
    this.rpm = 800;
    this.slip = 0;
    this.offTrack = false;
    this.wallHit = 0;
    this.distance = 0;
  }

  /** 转向输入 -1..1，speedFactor 由调用方提供（方向盘输入本身已做过曲线） */
  step(dt, input) {
    const { throttle = 0, brake = 0, handbrake = false } = input;
    // 输入平滑 + 高速自动收紧转向
    const speedKmh = Math.abs(this.speed) * 3.6;
    const steerLimit = 1 - clamp(speedKmh / 260, 0, 0.55) * 0.55;
    const targetSteer = clamp(input.steer ?? 0, -1, 1) * steerLimit;
    this.steer += (targetSteer - this.steer) * Math.min(1, dt * 14);

    const v = this.speed;
    this.slip = Math.abs(Math.atan2(this.lateral, Math.max(2, Math.abs(v))));

    // ---- 纵向力 ----
    let force = 0;
    if (throttle > 0) {
      const fade = 1 - Math.pow(clamp(Math.abs(v) / CAR.maxSpeed, 0, 1), 2);
      force += throttle * CAR.engineForce * (CAR.engineCurve + (1 - CAR.engineCurve) * fade) * (v < -0.5 ? 1.8 : 1);
    }
    if (brake > 0) {
      if (v > 0.4) force -= brake * CAR.brakeForce;
      else if (v > -8) force -= brake * CAR.reverseForce; // 停稳后倒车
      else force -= brake * CAR.reverseForce * 0.3;
    }
    if (handbrake) force -= Math.sign(v) * 6000;
    const drag = -CAR.dragCoef * v * Math.abs(v);
    const roll = -CAR.rollResist * v;
    if (Math.abs(v) < 0.25 && throttle === 0 && brake === 0) force = 0;
    const aLong = (force + drag + roll) / CAR.mass;
    this.speed = clamp(v + aLong * dt, -12, CAR.maxSpeed);

    // ---- 转向几何（运动学 + 侧向抓地力钳制） ----
    const steerAngle = this.steer * CAR.maxSteer;
    const yawKinematic = (this.speed / CAR.wheelBase) * Math.tan(steerAngle);
    const latAccelDemand = Math.abs(this.speed * yawKinematic);
    // 抓地上限对应的最大转向角速度
    const gripScale = handbrake ? CAR.driftGripScale : 1 - clamp(this.slip * 1.4, 0, 0.55);
    const maxLat = (CAR.maxGripLat * gripScale) / CAR.mass;
    const yawMax = Math.abs(this.speed) > 0.6 ? maxLat / Math.max(6, Math.abs(this.speed)) : 6;
    let yaw = clamp(yawKinematic, -yawMax, yawMax);
    if (latAccelDemand > maxLat * 1.02 && Math.abs(this.speed) > 6) {
      this.lateral += Math.sign(yawKinematic) * -Math.min(0.9, (latAccelDemand - maxLat) * 0.02);
    }
    this.yawRate += (yaw - this.yawRate) * Math.min(1, dt * (handbrake ? 3.5 : CAR.gripSmooth));
    this.yawRate *= 1 - Math.min(0.5, dt * (handbrake ? 1.2 : 6));
    this.heading += this.yawRate * dt;

    // 侧向速度慢慢被轮胎吸收
    const latRetain = handbrake ? 0.995 : Math.max(0.86, 1 - dt * 9);
    this.lateral *= latRetain;

    // ---- 积分到世界坐标 ----
    const sin = Math.sin(this.heading), cos = Math.cos(this.heading);
    // 车头方向 = (sin, cos)：heading=0 指向 +z
    this.vx = sin * this.speed + cos * this.lateral;
    this.vz = cos * this.speed - sin * this.lateral;
    this.x += this.vx * dt;
    this.z += this.vz * dt;
    this.distance += Math.abs(this.speed) * dt;

    // ---- 挡位 / 转速（用于 HUD 与模拟声浪） ----
    const kmh = Math.abs(this.speed * 3.6);
    const ratios = [0, 55, 95, 140, 185, 240, 300];
    let g = 1;
    for (let i = 1; i < ratios.length; i++) if (kmh > ratios[i]) g = i + 1;
    this.gear = this.speed < -0.5 ? 'R' : this.speed < 0.5 && throttle === 0 ? 'N' : String(g);
    const lo = ratios[g - 1] ?? 0, hi = ratios[g] ?? 300;
    const frac = clamp((kmh - lo) / Math.max(1, hi - lo), 0, 1);
    this.rpm = 800 + frac * 6200 + throttle * 900;
    this.wheelAngle += this.speed * dt;

    return this;
  }

  get kmh() { return Math.abs(this.speed) * 3.6; }
  get drifted() { return Math.abs(this.lateral) > 2.2; }
}
