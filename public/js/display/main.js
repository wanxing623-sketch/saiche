import * as THREE from 'three';
import { Link, $ } from '../shared/link.js';
import { Car, CAR } from './physics.js';
import { Track, TRACK } from './track.js';

/* ================================================================ 基础状态 */
const S = {
  phase: 'lobby', // lobby | countdown | racing
  input: { steer: 0, throttle: 0, brake: 0, handbrake: false },
  lastInputAt: 0,
  inputHz: 0,
  inputCount: 0,
  session: null, // { code, token }
  link: null,
  paired: false,
  best: Number(localStorage.getItem('bestLap') || 0) || null,
  lapStart: 0,
  lapCount: 0,
  video: null,
};

/* ================================================================ 渲染 */
const canvas = $('#scene');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(devicePixelRatio, 1.75));
renderer.setSize(innerWidth, innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b1220);
scene.fog = new THREE.FogExp2(0x0b1220, 0.0022);

const camera = new THREE.PerspectiveCamera(72, innerWidth / innerHeight, 0.1, 900);

// 天空渐变球
{
  const geo = new THREE.SphereGeometry(600, 32, 16);
  const mat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    uniforms: {
      top: { value: new THREE.Color(0x0a1a33) },
      mid: { value: new THREE.Color(0x2b5876) },
      bot: { value: new THREE.Color(0xf0b27a) },
    },
    vertexShader: `varying vec3 vP; void main(){ vP = position; gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }`,
    fragmentShader: `
      uniform vec3 top, mid, bot; varying vec3 vP;
      void main(){
        float h = normalize(vP).y;
        vec3 c = h > 0.0 ? mix(mid, top, pow(clamp(h,0.0,1.0), 0.75)) : mix(mid, bot, pow(clamp(-h*3.0,0.0,1.0), 0.9));
        gl_FragColor = vec4(c, 1.0);
      }`,
  });
  scene.add(new THREE.Mesh(geo, mat));
}

// 光照：黄昏
const hemi = new THREE.HemisphereLight(0x8fb6ff, 0x2a1c12, 0.65);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xffd7a8, 2.1);
sun.position.set(-120, 90, -80);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
const sc = sun.shadow.camera;
sc.left = -60; sc.right = 60; sc.top = 60; sc.bottom = -60; sc.near = 1; sc.far = 400;
sun.shadow.bias = -0.0006;
scene.add(sun);
scene.add(new THREE.AmbientLight(0x334466, 0.35));

// 赛道
const track = new Track();
track.build(scene);

// 车辆
const car = new Car();
const pose = track.startPose();
car.heading = pose.heading;

function buildCar() {
  const g = new THREE.Group();
  const paint = new THREE.MeshStandardMaterial({ color: 0x22d3ee, metalness: 0.75, roughness: 0.25 });
  const dark = new THREE.MeshStandardMaterial({ color: 0x0d1117, metalness: 0.5, roughness: 0.5 });
  const glass = new THREE.MeshStandardMaterial({ color: 0x0a1520, metalness: 0.9, roughness: 0.1, transparent: true, opacity: 0.85 });
  const ruby = new THREE.MeshStandardMaterial({ color: 0xff3b5c, emissive: 0xff2244, emissiveIntensity: 1.2 });

  const body = new THREE.Mesh(new THREE.BoxGeometry(1.9, 0.55, 4.3), paint);
  body.position.y = 0.62;
  body.castShadow = true;
  g.add(body);

  const nose = new THREE.Mesh(new THREE.BoxGeometry(1.75, 0.3, 1.3), paint);
  nose.position.set(0, 0.48, 2.45);
  nose.castShadow = true;
  g.add(nose);

  const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.6, 0.52, 1.9), glass);
  cabin.position.set(0, 1.08, -0.2);
  cabin.castShadow = true;
  g.add(cabin);

  const wing = new THREE.Mesh(new THREE.BoxGeometry(1.95, 0.1, 0.55), dark);
  wing.position.set(0, 1.16, -2.1);
  g.add(wing);
  for (const s of [-1, 1]) {
    const stay = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.35, 0.12), dark);
    stay.position.set(s * 0.8, 0.98, -2.05);
    g.add(stay);
  }

  // 尾灯
  const tail = new THREE.Mesh(new THREE.BoxGeometry(1.5, 0.12, 0.06), ruby);
  tail.position.set(0, 0.7, -2.18);
  g.add(tail);

  // 前灯
  const head = new THREE.MeshBasicMaterial({ color: 0xfff4cc });
  for (const s of [-1, 1]) {
    const l = new THREE.Mesh(new THREE.BoxGeometry(0.42, 0.12, 0.06), head);
    l.position.set(s * 0.6, 0.55, 3.08);
    g.add(l);
  }
  // 车底阴影贴片
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.4, 4.8),
    new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.32 })
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.02;
  g.add(shadow);

  const wheels = [];
  const wheelGeo = new THREE.CylinderGeometry(0.36, 0.36, 0.32, 16);
  wheelGeo.rotateZ(Math.PI / 2);
  const wheelMat = new THREE.MeshStandardMaterial({ color: 0x14181f, roughness: 0.85 });
  const rimMat = new THREE.MeshStandardMaterial({ color: 0xc0c8d4, metalness: 0.9, roughness: 0.25 });
  for (const [x, z, front] of [[-0.95, 1.45, true], [0.95, 1.45, true], [-0.95, -1.5, false], [0.95, -1.5, false]]) {
    const pivot = new THREE.Group();
    pivot.position.set(x, 0.36, z);
    const w = new THREE.Mesh(wheelGeo, wheelMat);
    w.castShadow = true;
    const rim = new THREE.Mesh(new THREE.CylinderGeometry(0.19, 0.19, 0.34, 8).rotateZ(Math.PI / 2), rimMat);
    pivot.add(w, rim);
    g.add(pivot);
    wheels.push({ pivot, front });
  }
  scene.add(g);
  return { group: g, wheels, tail };
}
const carMesh = buildCar();

// 刹车灯
const brakeGlow = new THREE.PointLight(0xff2244, 0, 6);
brakeGlow.position.set(0, 0.7, -2.4);
carMesh.group.add(brakeGlow);

// 第三人称备用相机（键盘模式）
const chaseCam = { pos: new THREE.Vector3(), lookAt: new THREE.Vector3() };

/* ================================================================ 音效（WebAudio 合成，无需素材） */
const audio = {
  ctx: null,
  gain: null,
  osc: null,
  noise: null,
  init() {
    if (this.ctx) return;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    this.ctx = new AC();
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.0;
    this.master.connect(this.ctx.destination);

    // 引擎：锯齿波 + 低通
    this.osc = this.ctx.createOscillator();
    this.osc.type = 'sawtooth';
    this.osc.frequency.value = 60;
    this.filter = this.ctx.createBiquadFilter();
    this.filter.type = 'lowpass';
    this.filter.frequency.value = 900;
    this.engineGain = this.ctx.createGain();
    this.engineGain.gain.value = 0.16;
    this.osc.connect(this.filter).connect(this.engineGain).connect(this.master);
    this.osc.start();

    // 风噪
    const buf = this.ctx.createBuffer(1, this.ctx.sampleRate * 2, this.ctx.sampleRate);
    const d = buf.getChannelData(0);
    for (let i = 0; i < d.length; i++) d[i] = (Math.random() * 2 - 1) * 0.5;
    this.noiseSrc = this.ctx.createBufferSource();
    this.noiseSrc.buffer = buf;
    this.noiseSrc.loop = true;
    this.noiseFilter = this.ctx.createBiquadFilter();
    this.noiseFilter.type = 'bandpass';
    this.noiseFilter.frequency.value = 1200;
    this.noiseGain = this.ctx.createGain();
    this.noiseGain.gain.value = 0.0;
    this.noiseSrc.connect(this.noiseFilter).connect(this.noiseGain).connect(this.master);
    this.noiseSrc.start();
    this.master.gain.linearRampToValueAtTime(0.9, this.ctx.currentTime + 1.2);
  },
  update(speed, rpm, throttle) {
    if (!this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    const f = 45 + (rpm / 7000) * 180 + speed * 0.9;
    this.osc.frequency.setTargetAtTime(f, t, 0.05);
    this.filter.frequency.setTargetAtTime(500 + rpm * 0.28 + throttle * 900, t, 0.08);
    this.engineGain.gain.setTargetAtTime(0.1 + throttle * 0.1, t, 0.1);
    this.noiseGain.gain.setTargetAtTime(Math.min(0.12, speed / 900), t, 0.2);
    this.noiseFilter.frequency.setTargetAtTime(600 + speed * 12, t, 0.2);
  },
  thud(strength = 0.5) {
    if (!this.ctx || this.ctx.state !== 'running') return;
    const t = this.ctx.currentTime;
    const o = this.ctx.createOscillator();
    const g = this.ctx.createGain();
    o.type = 'sine';
    o.frequency.setValueAtTime(120 + strength * 90, t);
    o.frequency.exponentialRampToValueAtTime(40, t + 0.22);
    g.gain.setValueAtTime(0.5 * strength + 0.15, t);
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.3);
    o.connect(g).connect(this.master);
    o.start(t);
    o.stop(t + 0.32);
  },
  resume() { this.ctx?.resume?.(); },
};

/* ================================================================ 配对 / 会话 */
const TOKEN_KEY = 'gyroracer.display.token';
const CODE_KEY = 'gyroracer.display.code';

async function createRoom() {
  try {
    const res = await fetch('/api/room', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    const data = await res.json();
    S.session = { code: data.code, token: data.token };
    sessionStorage.setItem(TOKEN_KEY, data.token);
    sessionStorage.setItem(CODE_KEY, data.code);
    renderLobby(data);
    connectDisplay();
  } catch (e) {
    $('#lobby-status').innerHTML = '<i class="led bad"></i><span>服务器未响应，请确认 npm start 仍在运行</span>';
  }
}

function renderLobby(data) {
  $('#pair-code').textContent = data.code;
  const box = $('#qr-box');
  box.innerHTML = '';
  const img = new Image();
  img.alt = '配对二维码';
  img.src = `/api/qr?text=${encodeURIComponent(data.controllerUrl)}`;
  img.onerror = () => (box.innerHTML = '<div class="qr-skeleton">二维码生成失败</div>');
  box.appendChild(img);

  const lan = $('#lan-list');
  lan.innerHTML = '';
  for (const l of data.lan || []) {
    const c = document.createElement('code');
    c.textContent = `${l.address} · ${l.name}`;
    lan.appendChild(c);
  }
  S.controllerUrl = data.controllerUrl;

  $('#btn-copy').onclick = async () => {
    try {
      await navigator.clipboard.writeText(data.controllerUrl);
      $('#btn-copy').textContent = '已复制';
      setTimeout(() => ($('#btn-copy').textContent = '复制链接'), 1600);
    } catch {
      prompt('手机访问这个地址：', data.controllerUrl);
    }
  };
}

function connectDisplay() {
  const link = new Link({ token: S.session.token, name: 'Display' });
  S.link = link;
  link.addEventListener('hello', () => {});
  link.addEventListener('error', (e) => {
    if (e.detail.code === 'BAD_TOKEN') {
      sessionStorage.removeItem(TOKEN_KEY);
      setTimeout(() => location.reload(), 800);
    }
  });
  link.addEventListener('input', (e) => {
    const d = e.detail;
    S.input.steer = d.steer;
    S.input.throttle = d.throttle;
    S.input.brake = d.brake;
    S.lastInputAt = performance.now();
    S.inputCount++;
  });
  // 二进制帧：steer int16 / throttle u8 / brake u8 / seq
  link.addEventListener('binary', (e) => {
    const dv = new DataView(e.detail);
    if (dv.byteLength < 6) return;
    S.input.steer = dv.getInt16(0, true) / 32767;
    S.input.throttle = dv.getUint8(2) / 255;
    S.input.brake = dv.getUint8(3) / 255;
    S.lastInputAt = performance.now();
    S.inputCount++;
  });

  link.addEventListener('state', (e) => {
    const st = e.detail.state;
    if (st === 'reconnecting') setLobbyStatus('本地服务断开，正在重连…', 'bad');
    if (st === 'open') setLobbyStatus(S.paired ? `${S.controllerName || '手机'} 已连接` : '等待手机扫码…', S.paired ? 'ok' : 'warn');
  });
  link.addEventListener('signal', (e) => video.onSignal(e.detail.data));
  link.addEventListener('room', (e) => handleRoomState(e.detail));
  link.addEventListener('controller-joined', () => {
    if (S.phase === 'paused') resumeGame();
  });
  link.connect();
}

let toastTimer = null;
function toast(text, ms = 2600) {
  let node = $('#toast');
  if (!node) {
    node = document.createElement('div');
    node.id = 'toast';
    node.className = 'toast';
    document.body.appendChild(node);
  }
  node.textContent = text;
  node.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => node.classList.remove('show'), ms);
}

function setLobbyStatus(text, kind = 'warn') {
  const box = $('#lobby-status');
  if (!box) return;
  box.innerHTML = `<i class="led ${kind}"></i><span>${text}</span>`;
}

// 手机连上 / 断开 → 来自服务端 state 广播
function handleRoomState(msg) {
  S.paired = msg.paired;
  const label = msg.controllers?.[0]?.name || '手机';
  if (msg.paired) S.controllerName = label;
  const startBtn = $('#btn-start');
  if (S.phase === 'lobby') {
    if (msg.paired) {
      setLobbyStatus(`${label} 已连接 · 可以开始比赛`, 'ok');
      startBtn.disabled = false;
      startBtn.textContent = `开始比赛（${label} 已就绪）`;
    } else {
      setLobbyStatus('等待手机扫码…', 'warn');
      startBtn.disabled = true;
      startBtn.textContent = '等待手机连接';
    }
  }
  if (S.phase === 'racing' && !msg.paired) {
    pauseGame('手机连接断开', '重新打开手机页面会自动重连；也可以点「断开手机并重新配对」再扫一次。');
  }
  updateNetBadge();
}

function updateNetBadge() {
  const net = $('#net');
  if (!S.paired) { net.classList.add('hidden'); return; }
  net.classList.remove('hidden');
  const led = net.querySelector('.led');
  led.className = 'led ok';
  $('#net-text').textContent = '手机已连接';
}

let lagTimer = setInterval(() => {
  if (!S.paired) return;
  const lag = S.lastInputAt ? Math.round(performance.now() - S.lastInputAt) : null;
  $('#net-lag').textContent = lag == null ? '– ms' : `${lag} ms`;
  const now = performance.now();
  $('#net-input').textContent = `${Math.round((S.inputCount - (lagTimer._prev || 0)) )} Hz`;
  lagTimer._prev = S.inputCount;
}, 1000);

/* ================================================================ 游戏流程 */
function startRace() {
  S.wasSolo = !S.paired;
  audio.init();
  audio.resume();
  $('#lobby').classList.add('hidden');
  $('#hud').classList.remove('hidden');
  if (S.paired) $('#net').classList.remove('hidden');
  const p = track.startPose();
  car.reset(p.x, p.z);
  car.heading = p.heading;
  S.phase = 'countdown';
  S.lapCount = 0;
  S.lapStart = performance.now();
  S.armed = true;
  $('#hud-best').textContent = S.best ? fmtLap(S.best) : '–';
  countdown(3);
}

let countdownTimer = null;
function countdown(n) {
  clearInterval(countdownTimer);
  let v = n;
  showBigCount(v === 0 ? 'GO!' : String(v));
  countdownTimer = setInterval(() => {
    v--;
    if (v > 0) showBigCount(String(v));
    else if (v === 0) showBigCount('GO!');
    else {
      clearInterval(countdownTimer);
      hideBigCount();
      S.phase = 'racing';
      S.lapStart = performance.now();
    }
  }, 900);
}

function showBigCount(txt) {
  let node = $('#bigcount');
  if (!node) {
    node = document.createElement('div');
    node.id = 'bigcount';
    node.className = 'bigcount';
    document.body.appendChild(node);
  }
  node.textContent = txt;
  node.classList.remove('pop');
  void node.offsetWidth;
  node.classList.add('pop');
}
function hideBigCount() { $('#bigcount')?.remove(); }

function pauseGame(title, text) {
  S.phase = 'paused';
  S.input.throttle = 0;
  S.input.brake = 0;
  $('#paused-title').textContent = title;
  $('#paused-text').textContent = text;
  $('#paused').classList.remove('hidden');
}

function resumeGame() {
  $('#paused').classList.add('hidden');
  S.phase = 'racing';
  S.lapStart = performance.now();
}

/* ================================================================ 主循环 */
let last = performance.now();
let frameAcc = 0;

function loop(now) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;

  // ---- 输入：手机断开时自动松油门，避免"幽灵加速" ----
  const inputFresh = now - S.lastInputAt < 400;
  const input = {
    steer: inputFresh ? S.input.steer : S.input.steer * 0.9,
    throttle: inputFresh ? S.input.throttle : 0,
    brake: inputFresh ? S.input.brake : 0.15,
    handbrake: false,
  };
  if (keys.size) {
    const kb = keyboardInput();
    input.steer = kb.steer || input.steer;
    input.throttle = Math.max(input.throttle, kb.throttle);
    input.brake = Math.max(input.brake, kb.brake);
    input.handbrake = kb.handbrake || input.handbrake;
  }

  if (S.phase === 'racing') {
    car.step(dt, input);
    handleTrackLimits();
    updateLap();
  } else {
    car.step(dt, { steer: 0, throttle: 0, brake: 1 });
  }

  updateCarMesh(dt, input);
  updateCamera(dt);
  updateLights();
  audio.update(car.speed, car.rpm, input.throttle);

  // 遥测回传（10Hz）
  frameAcc += dt;
  if (frameAcc > 0.1) {
    frameAcc = 0;
    S.link?.send({
      type: 'telemetry',
      speed: car.kmh,
      gear: car.gear,
      rpm: Math.round(car.rpm),
      lap: S.lapCount,
      elapsed: (now - S.lapStart) / 1000,
    });
  }

  updateHud();
  renderer.render(scene, camera);
  requestAnimationFrame(loop);
}

let lastProj = null;
function handleTrackLimits() {
  const proj = track.project(car.x, car.z);
  lastProj = proj;
  car.offTrack = Math.abs(proj.offset) > TRACK.halfWidth + 1.6;

  // 护栏碰撞：把车推回并衰减速度
  const wall = track.wallOffset;
  if (Math.abs(proj.offset) > wall) {
    const i = proj.index;
    const [cx, cz] = track.center[i];
    const [tx, tz] = track.tangents[i];
    const nx = -tz, nz = tx;
    const sign = Math.sign(proj.offset);
    const target = wall * sign * 0.985;
    car.x = cx + nx * target;
    car.z = cz + nz * target;
    const impact = Math.abs(car.speed) + Math.abs(car.lateral);
    car.speed *= 0.42;
    car.lateral *= -0.25;
    car.yawRate *= 0.3;
    if (impact > 6 && performance.now() - car.wallHit > 260) {
      car.wallHit = performance.now();
      audio.thud(Math.min(1, impact / 40));
      S.link?.send({ type: 'event', name: 'collision', strength: Math.min(1, impact / 40) });
    }
  }
}

function updateLap() {
  const proj = lastProj || track.project(car.x, car.z);
  // 用 progress 的追踪判断过线（从 >0.97 跳到 <0.03）
  const p = proj.progress;
  if (S.prevProgress != null) {
    if (S.prevProgress > 0.94 && p < 0.06 && car.speed > 0) {
      const lapMs = performance.now() - S.lapStart;
      S.lapCount++;
      if (!S.best || lapMs < S.best) {
        S.best = lapMs;
        localStorage.setItem('bestLap', String(lapMs));
        S.link?.send({ type: 'event', name: 'lap', strength: 1 });
      } else {
        S.link?.send({ type: 'event', name: 'lap', strength: 0.4 });
      }
      S.lapStart = performance.now();
    }
  }
  S.prevProgress = p;
}

function updateCarMesh(dt, input) {
  carMesh.group.position.set(car.x, 0, car.z);
  carMesh.group.rotation.y = car.heading;
  // 车身侧倾 + 俯仰
  const roll = -car.steer * Math.min(0.09, Math.abs(car.speed) * 0.0028);
  const pitch = (input.brake - input.throttle) * 0.025;
  carMesh.group.rotation.z = THREE.MathUtils.lerp(carMesh.group.rotation.z, roll, dt * 8);
  carMesh.group.children[0].rotation.x = THREE.MathUtils.lerp(carMesh.group.children[0].rotation.x, pitch, dt * 6);
  for (const w of carMesh.wheels) {
    w.pivot.rotation.y = w.front ? car.steer * CAR.maxSteer : 0;
    w.pivot.children[0].rotation.x = car.wheelAngle;
    w.pivot.children[1].rotation.x = car.wheelAngle;
  }
  carMesh.tail.material.emissiveIntensity = input.brake > 0.05 ? 3.2 : 1.1;
  brakeGlow.intensity = input.brake > 0.05 ? 2.2 : 0;
}

function updateCamera(dt) {
  // 第一人称：引擎盖视角（赛道体验最好，且能看到车头）
  const fwd = new THREE.Vector3(Math.sin(car.heading), 0, Math.cos(car.heading));
  const right = new THREE.Vector3(fwd.z, 0, -fwd.x);
  const speedShake = Math.min(1, car.kmh / 240);
  const t = performance.now() / 1000;
  const shakeY = Math.sin(t * 31) * 0.006 * speedShake + Math.sin(t * 17.3) * 0.004 * speedShake;
  const shakeX = Math.cos(t * 23.7) * 0.005 * speedShake;

  const camPos = new THREE.Vector3(car.x, 0, car.z)
    .add(fwd.clone().multiplyScalar(0.55))
    .add(new THREE.Vector3(0, 1.02 + shakeY, 0))
    .add(right.clone().multiplyScalar(shakeX + car.steer * -0.05));

  const lookAhead = new THREE.Vector3(car.x, 1.0, car.z)
    .add(fwd.clone().multiplyScalar(24))
    .add(right.clone().multiplyScalar(car.steer * 5.5))
    .add(new THREE.Vector3(0, -Math.min(0.4, speedShake * 0.35), 0));

  camera.position.lerp(camPos, Math.min(1, dt * 22));
  chaseCam.lookAt.lerp(lookAhead, Math.min(1, dt * 9));
  camera.lookAt(chaseCam.lookAt);

  // FOV 随速度变化（速度感）
  const targetFov = 68 + speedShake * 16;
  camera.fov += (targetFov - camera.fov) * Math.min(1, dt * 4);
  camera.updateProjectionMatrix();

  // 影子相机跟随
  sun.target.position.set(car.x, 0, car.z);
  sun.position.set(car.x - 60, 90, car.z - 70);
}
scene.add(sun.target);

function updateLights() {
  hemi.intensity = 0.62;
}

/* ================================================================ HUD */
const arc = $('#arc');
$('#dial').setAttribute('transform', 'rotate(135 90 90)');
function updateHud() {
  const kmh = car.kmh;
  $('#hud-speed').textContent = Math.round(kmh);
  $('#hud-gear').textContent = car.gear;
  $('#rpm-fill').style.width = `${Math.min(100, (car.rpm / 7200) * 100)}%`;
  $('#hud-lap').textContent = S.lapCount || '–';
  const cur = S.phase === 'racing' ? (performance.now() - S.lapStart) / 1000 : 0;
  $('#hud-time').textContent = cur ? fmtLap(cur * 1000) : '0.0';
  const frac = Math.min(1, kmh / 280);
  const R = 78, C = 2 * Math.PI * R, span = C * 0.75;
  const dash = Math.max(0.001, frac * span);
  arc.setAttribute('stroke-dasharray', `${dash.toFixed(1)} 490`);
}
function fmtLap(ms) {
  const s = ms / 1000;
  const m = Math.floor(s / 60);
  return `${m}:${(s % 60).toFixed(2).padStart(5, '0')}`;
}

/* ================================================================ 键盘兜底 */
const keys = new Set();
addEventListener('keydown', (e) => {
  keys.add(e.key.toLowerCase());
  if (e.key === 'Escape' && S.phase === 'racing') pauseGame('已暂停', '按 Enter 继续');
  if (e.key === 'Enter' && S.phase === 'paused') resumeGame();
});
addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
addEventListener('blur', () => keys.clear());

function keyboardInput() {
  const left = keys.has('arrowleft') || keys.has('a');
  const right = keys.has('arrowright') || keys.has('d');
  const up = keys.has('arrowup') || keys.has('w');
  const down = keys.has('arrowdown') || keys.has('s');
  return {
    steer: (right ? 1 : 0) - (left ? 1 : 0),
    throttle: up ? 1 : 0,
    brake: down ? 1 : 0,
    handbrake: keys.has(' '),
  };
}

/* ================================================================ WebRTC 视频回传（实验性） */
const video = {
  pc: null,
  canvas: null,
  ctx: null,
  stream: null,
  async start() {
    if (!S.link) return;
    try {
      const stream = canvas.captureStream(30);
      this.stream = stream;
      const pc = new RTCPeerConnection({ iceServers: [] });
      this.pc = pc;
      stream.getTracks().forEach((t) => pc.addTrack(t, stream));
      pc.onicecandidate = (e) => {
        if (e.candidate) S.link.send({ type: 'signal', data: { kind: 'ice', candidate: e.candidate } });
      };
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      S.link.send({ type: 'signal', data: { kind: 'offer', sdp: pc.localDescription } });
      S.video = this;
      $('#btn-toggle-video').classList.add('on');
    } catch (e) {
      console.warn('WebRTC 失败', e);
      toast('当前浏览器不支持视频回传，画面仍显示在主机上');
    }
  },
  stop() {
    this.pc?.close();
    this.pc = null;
    S.video = null;
    $('#btn-toggle-video').classList.remove('on');
  },
  async onSignal(data) {
    if (!this.pc) return;
    if (data.kind === 'answer') await this.pc.setRemoteDescription(data.sdp);
    else if (data.kind === 'ice') { try { await this.pc.addIceCandidate(data.candidate); } catch {} }
  },
};
$('#btn-toggle-video').addEventListener('click', () => {
  if (S.video) { video.stop(); return; }
  video.start();
});

/* ================================================================ UI 绑定 */
$('#btn-start').addEventListener('click', () => { audio.init(); audio.resume(); startRace(); });
$('#btn-solo').addEventListener('click', () => { audio.init(); audio.resume(); startRace(); });
$('#btn-unpair').addEventListener('click', async () => {
  if (!S.session) return;
  await fetch('/api/kick', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(S.session),
  }).catch(() => {});
  $('#paused').classList.add('hidden');
  S.phase = 'lobby';
  $('#lobby').classList.remove('hidden');
  $('#hud').classList.add('hidden');
  setLobbyStatus('等待手机扫码…', 'warn');
});
$('#btn-resume-solo').addEventListener('click', () => { S.paired = false; resumeGame(); $('#net').classList.add('hidden'); });
addEventListener('resize', () => {
  renderer.setSize(innerWidth, innerHeight);
  camera.aspect = innerWidth / innerHeight;
  camera.updateProjectionMatrix();
});
addEventListener('pointerdown', () => audio.resume(), { once: true });
addEventListener('keydown', () => audio.resume(), { once: true });

/* ================================================================ 启动 */
requestAnimationFrame(loop);
createRoom();

// 暴露给调试
window.__racer = { car, track, S, scene, camera };
