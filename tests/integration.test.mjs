import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { Car } from '../public/js/display/physics.js';
import { Track, TRACK } from '../public/js/display/track.js';

const BASE = process.env.TEST_BASE || 'http://127.0.0.1:8799';

async function post(p, body) {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return { status: r.status, body: await r.json() };
}

function openWs() {
  const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws`);
  const inbox = [];
  ws.on('message', (d, bin) => inbox.push(bin ? d : JSON.parse(d.toString())));
  return new Promise((res) => ws.on('open', () => res({ ws, inbox, wait: (type, ms = 1500) => waitFor(inbox, type, ms) })));
}

function waitFor(inbox, type, ms) {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      const i = inbox.findIndex((m) => m.type === type);
      if (i >= 0) return resolve(inbox.splice(i, 1)[0]);
      if (Date.now() - start > ms) return reject(new Error(`timeout waiting ${type}`));
      setTimeout(tick, 15);
    };
    tick();
  });
}

/* ------------------------------------------------------------ HTTP 层 */
test('静态页面与资源可访问', async () => {
  for (const [p, needle] of [['/', 'GYRO RACER'], ['/c', '手机方向盘']]) {
    const r = await fetch(BASE + p);
    assert.equal(r.status, 200, p);
    assert.match(await r.text(), new RegExp(needle));
  }
  const three = await fetch(BASE + '/vendor/three/three.module.js');
  assert.equal(three.status, 200);
  assert.ok((await three.text()).length > 100000);
  const qr = await fetch(BASE + '/api/qr?text=abc');
  assert.equal(qr.status, 200);
  assert.match(qr.headers.get('content-type'), /svg/);
});

test('配对码格式与不可预测性', async () => {
  const codes = new Set();
  for (let i = 0; i < 12; i++) {
    const r = await post('/api/room');
    assert.equal(r.status, 200);
    assert.match(r.body.code, /^[A-HJ-NP-Z2-9]{4}$/);
    assert.equal(r.body.token.length, 32);
    codes.add(r.body.code);
  }
  assert.ok(codes.size >= 11, '配对码应基本不重复');
});

test('未知配对码被拒绝', async () => {
  const r = await post('/api/join', { code: 'ZZZZ' });
  assert.equal(r.status, 404);
  assert.equal(r.body.error, 'PAIR_CODE_NOT_FOUND');
});

test('显示端未连接时不能配对', async () => {
  const room = (await post('/api/room')).body;
  const r = await post('/api/join', { code: room.code });
  assert.equal(r.body.error, 'DISPLAY_OFFLINE');
});

/* ------------------------------------------------------------ 端到端链路 */
test('显示端 + 手机端：配对、输入转发、遥测回传、踢出', async () => {
  const room = (await post('/api/room')).body;

  const display = await openWs();
  display.ws.send(JSON.stringify({ type: 'hello', token: room.token }));
  const dHello = await display.wait('hello');
  assert.equal(dHello.role, 'display');
  assert.equal(dHello.code, room.code);

  const join = await post('/api/join', { code: room.code, name: 'TestPhone' });
  assert.equal(join.body.ok, true);

  const phone = await openWs();
  phone.ws.send(JSON.stringify({ type: 'hello', token: join.body.token, name: 'TestPhone' }));
  assert.equal((await phone.wait('hello')).role, 'controller');

  // 第一帧 room 广播来自显示端自己的 login（paired=false），之后才是手机上线
  let st = await display.wait('room');
  if (!st.paired) st = await display.wait('room');
  assert.equal(st.paired, true);
  assert.equal(st.controllers[0].name, 'TestPhone');

  // 同一房间不允许第二台手机抢连
  assert.equal((await post('/api/join', { code: room.code })).body.error, 'CONTROLLER_TAKEN');

  // JSON 输入 → 显示端
  phone.ws.send(JSON.stringify({ type: 'input', steer: -0.65, throttle: 1, brake: 0, t: Date.now() }));
  const got = await display.wait('input');
  assert.equal(got.steer, -0.65);
  assert.equal(got.throttle, 1);

  // 二进制输入 → 显示端（6 字节，byteLength 断言）
  const buf = Buffer.alloc(6);
  buf.writeInt16LE(Math.round(0.5 * 32767), 0);
  buf.writeUInt8(200, 2);
  buf.writeUInt8(0, 3);
  buf.writeUInt16LE(7, 4);
  phone.ws.send(buf, { binary: true });
  const binMsg = await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error('no binary')), 1500);
    const h = (d, isBin) => {
      if (!isBin) return;
      clearTimeout(t);
      display.ws.off('message', h);
      res(d);
    };
    display.ws.on('message', h);
  });
  assert.equal(binMsg.length, 6);
  assert.ok(Math.abs(binMsg.readInt16LE(0) / 32767 - 0.5) < 0.001);
  assert.equal(binMsg.readUInt8(2), 200);

  // 显示端 → 手机遥测
  display.ws.send(JSON.stringify({ type: 'telemetry', speed: 87, gear: 'D', rpm: 5400 }));
  const tele = await phone.wait('telemetry');
  assert.equal(tele.speed, 87);
  assert.equal(tele.gear, 'D');

  // 显示端 → 手机事件（震动）
  display.ws.send(JSON.stringify({ type: 'event', name: 'collision', strength: 0.8 }));
  assert.equal((await phone.wait('event')).name, 'collision');

  // RTT 心跳
  phone.ws.send(JSON.stringify({ type: 'ping', t: 12345 }));
  assert.equal((await phone.wait('pong')).t, 12345);

  // 输入方向校验：手机不能冒充显示端发遥测
  phone.ws.send(JSON.stringify({ type: 'telemetry', speed: 999 }));
  await assert.rejects(display.wait('input', 200));

  // 踢出
  const kick = await post('/api/kick', { code: room.code, token: room.token });
  assert.equal(kick.body.ok, true);
  const st2 = await display.wait('room');
  assert.equal(st2.paired, false);

  phone.ws.terminate();
  display.ws.terminate();
});

test('越权踢出被拒绝', async () => {
  const room = (await post('/api/room')).body;
  const r = await post('/api/kick', { code: room.code, token: 'deadbeef'.repeat(4) });
  assert.equal(r.status, 403);
});

/* ------------------------------------------------------------ 物理与赛道（纯逻辑） */
test('赛车物理：加速、刹车、倒车、转向、极速上限', () => {
  const car = new Car();
  for (let i = 0; i < 180; i++) car.step(1 / 60, { throttle: 1 });
  assert.ok(car.kmh > 60, `3 秒后应明显加速，实际 ${car.kmh.toFixed(1)}`);
  const fast = car.speed;

  for (let i = 0; i < 60; i++) car.step(1 / 60, { brake: 1 });
  assert.ok(car.speed < fast, '刹车应降速');

  for (let i = 0; i < 240; i++) car.step(1 / 60, { brake: 1 });
  assert.ok(car.speed < 0, '停稳后应能倒车');
  assert.equal(car.gear, 'R');

  const turn = new Car();
  for (let i = 0; i < 240; i++) turn.step(1 / 60, { throttle: 1, steer: 1 });
  assert.ok(turn.heading > 0.3, '转向应改变车头朝向');

  const flat = new Car();
  for (let i = 0; i < 60 * 60; i++) flat.step(1 / 60, { throttle: 1 });
  assert.ok(flat.speed <= 78.01, '速度不应超过上限');
});

test('赛道几何：闭合、起跑姿态朝向切线、投影横向偏移正确', () => {
  const t = new Track();
  assert.ok(t.total > 500, `赛道长度 ${t.total}`);
  const a = t.center[0], b = t.center[t.count - 1];
  const gap = Math.hypot(a[0] - b[0], a[1] - b[1]);
  assert.ok(gap < 25, '首尾应闭合');

  const pose = t.startPose();
  assert.ok(Math.abs(pose.heading) < 1.5);

  // 在中心线上偏移 10 米 → |offset| ≈ 10（用中点避开闭合接缝）
  const mid = Math.floor(t.count / 2);
  const [x, z] = t.center[mid];
  const [tx, tz] = t.tangents[mid];
  const nx = -tz, nz = tx;
  const p = t.project(x + nx * 10, z + nz * 10);
  assert.ok(Math.abs(Math.abs(p.offset) - 10) < 1.5, `offset=${p.offset}`);
  assert.ok(Math.abs(p.index - mid) <= 3, `index=${p.index}`);
  assert.equal(TRACK.wallMargin, 2.2);
});

/* ------------------------------------------------------------ 传感器数学（纯逻辑） */
test('陀螺仪取角：绕屏幕法线旋转才是转向，握持姿势不敏感', async () => {
  const { rotationFromEuler, gravityInDevice, screenAngle, SteeringSensor } = await import('../public/js/controller/sensors.js');
  const mul = (A, B) => {
    const C = new Array(9).fill(0);
    for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) for (let k = 0; k < 3; k++) C[i * 3 + j] += A[i * 3 + k] * B[k * 3 + j];
    return C;
  };
  const Rz = (t) => [Math.cos(t), -Math.sin(t), 0, Math.sin(t), Math.cos(t), 0, 0, 0, 1];
  const angleOf = (R) => screenAngle({ x: -R[6], y: -R[7], z: -R[8] });

  // 绕屏幕法线旋转 θ → 屏幕平面方位角就是 -θ（符号无所谓，另有「反向」开关）
  for (const pose of [[0, 90, 0], [0, 60, 0], [0, 90, 90], [0, 30, 0]]) {
    const R0 = rotationFromEuler(...pose);
    for (const th of [-40, -15, 0, 15, 40]) {
      const got = angleOf(mul(R0, Rz((th * Math.PI) / 180)));
      const expected = -th;
      const diff = Math.abs(((got - expected + 540) % 360) - 180);
      assert.ok(diff < 0.5, `pose=${pose} θ=${th} got=${got.toFixed(2)}`);
    }
  }

  // 重力向量是单位向量
  const g = gravityInDevice(12, 74, -33);
  assert.ok(Math.abs(Math.hypot(g.x, g.y, g.z) - 1) < 1e-9);

  // 处理链：死区内为 0，超出线性增长，极值钳制在 ±1
  const s = new SteeringSensor(null);
  s.hasSignal = true;
  s._filtered = 0;
  s.neutral = 0;
  const opts = { range: 50, deadzone: 3, curve: 0.6, smooth: 0 };
  s._filtered = 2;
  assert.equal(s.steer(opts), 0);
  s._out = 0;
  s._filtered = 10;
  const small = Math.abs(s.steer(opts));
  s._out = 0;
  s._filtered = 40;
  const big = Math.abs(s.steer(opts));
  assert.ok(big > small + 0.3, `big=${big} small=${small}`);
  s._out = 0;
  s._filtered = 170;
  assert.ok(Math.abs(s.steer(opts)) <= 1);

  // 归零后立刻回中
  s._filtered = 33;
  s.calibrate();
  assert.equal(s.delta(), 0);
  assert.equal(s.steer(opts), 0);
});
