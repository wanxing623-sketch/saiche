import { Link, $, clamp, vibrate } from '../shared/link.js';
import { SteeringSensor } from './sensors.js';

/* ------------------------------------------------------------------ 设置持久化 */
const DEFAULTS = { range: 55, deadzone: 2.5, curve: 0.55, smooth: 0.45, rate: 60, haptics: true, invert: false };
const settings = { ...DEFAULTS, ...read('settings') };
function read(k, d = {}) { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch { return d; } }
function save() { try { localStorage.setItem('settings', JSON.stringify(settings)); } catch {} }

/* ------------------------------------------------------------------ DOM */
const el = {
  gate: $('#gate'),
  codeRow: $('#code-row'),
  codeInput: $('#code-input'),
  btnConnect: $('#btn-connect'),
  secureWarn: $('#secure-warn'),
  gateError: $('#gate-error'),
  cockpit: $('#cockpit'),
  wheel: $('#wheel'),
  wheelSvg: $('.wheel-svg'),
  wheelGlow: $('#wheel-glow'),
  steerValue: $('#steer-value'),
  brake: $('#pedal-brake'),
  throttle: $('#pedal-throttle'),
  statusChip: $('#status-chip'),
  statusText: $('#status-text'),
  rtt: $('#rtt'),
  rate: $('#rate'),
  speed: $('#tele-speed'),
  gear: $('#tele-gear'),
  toast: $('#toast'),
  gyroBadge: $('#gyro-badge'),
  sheet: $('#sheet'),
};

el.codeInput.value = (new URLSearchParams(location.search).get('code') || '').toUpperCase().slice(0, 4);

const secure = window.isSecureContext && location.protocol === 'https:';
if (!secure) {
  el.secureWarn.classList.remove('hidden');
  el.btnConnect.querySelector('.btn-label').textContent = '触摸模式连接';
}

/* ------------------------------------------------------------------ 陀螺仪 */
const sensor = new SteeringSensor();
let gyroOn = false;
let touchSteer = 0;      // 兜底：拖动方向盘
let tiltSteer = 0;
let steer = 0;
let throttleVal = 0;   // 最终发给显示端
let brakeVal = 0;
let pedalGas = 0;      // 触摸踏板
let pedalBrake = 0;
const kb = { steer: 0, gas: false, brake: false };

function showToast(msg, ms = 2200) {
  el.toast.textContent = msg;
  el.toast.classList.remove('hidden');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.toast.classList.add('hidden'), ms);
}

async function enableGyro() {
  if (gyroOn) return true;
  if (!sensor.supported || !secure) return false;
  try {
    await sensor.requestPermission();
    sensor.start();
    gyroOn = true;
    return true;
  } catch (e) {
    if (String(e.message).includes('DENIED')) showToast('体感权限被拒绝，可使用触摸方向盘');
    return false;
  }
}

/* ------------------------------------------------------------------ 连接流程 */
const TOKEN_KEY = 'gyroracer.token';
const CODE_KEY = 'gyroracer.code';
let link = null;
let sendSeq = 0;
const sendTimes = [];

function setStatus(text, kind = '') {
  el.statusText.textContent = text;
  el.statusChip.querySelector('.led').className = `led ${kind}`;
}

/** 配对：code -> join token -> ws */
async function pair(code) {
  el.gateError.classList.add('hidden');
  el.btnConnect.disabled = true;
  try {
    const res = await fetch('/api/join', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, name: deviceName(), ua: navigator.userAgent }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.message || '配对失败');
    sessionStorage.setItem(TOKEN_KEY, data.token);
    sessionStorage.setItem(CODE_KEY, data.code);
    return data.token;
  } finally {
    el.btnConnect.disabled = false;
  }
}

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return 'iPhone';
  if (/iPad/.test(ua)) return 'iPad';
  const m = ua.match(/Android[^;]*;\s*([^)]+?)(?:\s+Build|\))/);
  if (m) return m[1].trim().slice(0, 20);
  return 'Controller';
}

async function start() {
  const code = (el.codeInput.value || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{4}$/.test(code)) {
    el.gateError.textContent = '请输入显示端屏幕上的 4 位配对码';
    el.gateError.classList.remove('hidden');
    return;
  }

  // 必须在用户手势里请求传感器权限（iOS）
  const gyro = await enableGyro();

  let token = sessionStorage.getItem(TOKEN_KEY);
  if (!token || sessionStorage.getItem(CODE_KEY) !== code) {
    try {
      token = await pair(code);
    } catch (e) {
      el.gateError.textContent = e.message;
      el.gateError.classList.remove('hidden');
      return;
    }
  }
  enterCockpit(gyro);
  connect(token);
}

function enterCockpit(gyro) {
  el.gate.classList.add('hidden');
  el.cockpit.classList.remove('hidden');
  document.body.classList.add('in-game');
  if (!gyro) {
    el.gyroBadge.classList.remove('hidden');
    el.gyroBadge.textContent = secure
      ? '无陀螺仪数据 · 拖动方向盘转向'
      : '触摸模式（HTTP 下浏览器禁止读传感器）· 拖动方向盘转向';
  }

  let calibrated = false;
  sensor.onChange((e) => {
    if (e.type === 'nosignal' && gyro) {
      el.gyroBadge.classList.remove('hidden');
      el.gyroBadge.textContent = '未收到陀螺仪数据 · 请确认已允许「运动与方向」权限';
    }
    if (e.type === 'sample') {
      el.gyroBadge.classList.add('hidden');
      if (!calibrated) {
        // 第一帧数据到来时再标定零位（此刻用户已经握好手机）
        sensor.calibrate();
        calibrated = true;
      }
      tiltSteer = sensor.steer(settings);
    }
  });
  if (gyro) sensor.start();

  buildTicks();
  requestAnimationFrame(loop);
  startSending();
}

function connect(token) {
  link?.close();
  link = new Link({ token, name: deviceName() });
  link.addEventListener('state', (e) => {
    const { state } = e.detail;
    if (state === 'open') setStatus('已连接', 'ok');
    else if (state === 'connecting') setStatus('连接中', '');
    else if (state === 'reconnecting') { setStatus('重连中', 'bad'); el.cockpit.classList.add('dim'); }
    if (state === 'open') el.cockpit.classList.remove('dim');
  });
  link.addEventListener('rtt', (e) => { el.rtt.textContent = e.detail.toFixed(0); });
  link.addEventListener('error', (e) => {
    const d = e.detail;
    showToast(d.message || '会话失效，请重新扫码', 4000);
    if (d.code === 'BAD_TOKEN') {
      sessionStorage.removeItem(TOKEN_KEY);
      setTimeout(() => location.reload(), 1200);
    }
  });
  link.addEventListener('event', (e) => {
    const { name, strength } = e.detail;
    if (!settings.haptics) return;
    if (name === 'collision') vibrate(Math.round(40 + 140 * strength));
    else if (name === 'offtrack') vibrate([12, 40, 12]);
    else if (name === 'shift') vibrate(8);
    else if (name === 'lap') vibrate([20, 60, 20]);
  });
  link.addEventListener('telemetry', (e) => {
    const d = e.detail;
    el.speed.textContent = Math.max(0, Math.round(d.speed));
    el.gear.textContent = d.gear || 'N';
  });
  link.addEventListener('display-offline', () => setStatus('显示端离线', 'bad'));
  link.addEventListener('signal', (e) => receiveVideo(e.detail.data));
  link.addEventListener('hello', () => setStatus('已连接', 'ok'));
  link.connect();
}

/* ------------------------------------------------------------------ 发送循环 */
function startSending() {
  const tick = () => {
    const hz = Math.max(20, Math.min(90, settings.rate));
    const now = performance.now();
    if (link?.ws?.readyState === 1) {
      link.sendInput({ steer, throttle: throttleVal, brake: brakeVal, seq: sendSeq++ });
      sendTimes.push(now);
      while (sendTimes.length && now - sendTimes[0] > 1000) sendTimes.shift();
    }
    el.rate.textContent = sendTimes.length;
    setTimeout(tick, 1000 / hz);
  };
  tick();
}

/* ------------------------------------------------------------------ 渲染 */
const MAX_WHEEL = 130; // 视觉最大转角（度）
let lastFrame = performance.now();

function loop(now) {
  const dt = Math.min(64, now - lastFrame);
  lastFrame = now;
  mergeInputs();

  let target = gyroOn && sensor.hasSignal ? tiltSteer : touchSteer;
  if (kb.steer !== 0) target = kb.steer;
  steer = steer + (target - steer) * Math.min(1, dt / 40);
  steer = clamp(steer);

  el.wheelSvg.style.transform = `rotate(${(steer * MAX_WHEEL).toFixed(2)}deg)`;
  el.wheelGlow.style.opacity = String(Math.min(1, Math.abs(steer) * 1.2));
  el.steerValue.textContent = steer.toFixed(2);

  setFill(el.brake.querySelector('.pedal-fill'), brakeVal);
  setFill(el.throttle.querySelector('.pedal-fill'), throttleVal);
  el.brake.classList.toggle('active', brakeVal > 0.02);
  el.throttle.classList.toggle('active', throttleVal > 0.02);

  requestAnimationFrame(loop);
}
function setFill(node, v) { node.style.height = `${Math.round(v * 100)}%`; }

function buildTicks() {
  const g = $('#ticks');
  if (!g || g.childElementCount) return;
  const ns = 'http://www.w3.org/2000/svg';
  for (let i = 0; i <= 20; i++) {
    const a = (-135 + i * 13.5) * (Math.PI / 180);
    const major = i % 5 === 0;
    const r1 = major ? 62 : 70, r2 = 78;
    const cx = 100, cy = 100;
    const l = document.createElementNS(ns, 'line');
    l.setAttribute('x1', cx + Math.cos(a - Math.PI / 2) * r1);
    l.setAttribute('y1', cy + Math.sin(a - Math.PI / 2) * r1);
    l.setAttribute('x2', cx + Math.cos(a - Math.PI / 2) * r2);
    l.setAttribute('y2', cy + Math.sin(a - Math.PI / 2) * r2);
    if (major) l.setAttribute('class', 'major');
    g.appendChild(l);
  }
}

/* ------------------------------------------------------------------ 踏板：点按=满，按住=线性 */
function bindPedal(node, set) {
  let raf = null;
  let pressedAt = 0;
  let value = 0;
  const update = (v) => { value = v; set(v); };
  const start = (e) => {
    e.preventDefault();
    pressedAt = performance.now();
    node.setPointerCapture?.(e.pointerId);
    const ramp = () => {
      const t = (performance.now() - pressedAt) / 240; // 240ms 踩到底
      update(Math.min(1, 0.35 + t * 0.65));
      raf = requestAnimationFrame(ramp);
    };
    update(0.35);
    raf = requestAnimationFrame(ramp);
  };
  const end = () => {
    cancelAnimationFrame(raf);
    const hold = performance.now() - pressedAt;
    // 轻点 → 立刻满值再回位（键盘式响应），长按 → 松手即回 0
    if (hold < 120) update(1);
    const release = () => {
      update(Math.max(0, value - 0.18));
      if (value > 0.01) requestAnimationFrame(release);
      else update(0);
    };
    if (hold < 120) setTimeout(() => requestAnimationFrame(release), 90);
    else requestAnimationFrame(release);
  };
  node.addEventListener('pointerdown', start);
  node.addEventListener('pointerup', end);
  node.addEventListener('pointercancel', end);
  node.addEventListener('pointerleave', (e) => { if (e.buttons) end(); });
  node.addEventListener('contextmenu', (e) => e.preventDefault());
}
bindPedal(el.brake, (v) => (pedalBrake = v));
bindPedal(el.throttle, (v) => (pedalGas = v));

// 键盘（台式机调试用；不影响手机触控）
const keyDown = new Set();
addEventListener('keydown', (e) => {
  const k = e.key.toLowerCase();
  keyDown.add(k);
  if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' '].includes(k)) e.preventDefault();
});
addEventListener('keyup', (e) => keyDown.delete(e.key.toLowerCase()));
addEventListener('blur', () => keyDown.clear());

function mergeInputs() {
  const left = keyDown.has('arrowleft') || keyDown.has('a');
  const right = keyDown.has('arrowright') || keyDown.has('d');
  const wantSteer = (right ? 1 : 0) - (left ? 1 : 0);
  if (wantSteer !== 0) kb.steer = clamp(kb.steer + wantSteer * 0.12);
  else kb.steer *= 0.82;
  if (Math.abs(kb.steer) < 0.004) kb.steer = 0;

  const gas = Math.max(pedalGas, keyDown.has('arrowup') || keyDown.has('w') ? 1 : 0);
  const brake = Math.max(pedalBrake, keyDown.has('arrowdown') || keyDown.has('s') ? 1 : 0);
  throttleVal = gas;
  brakeVal = brake;
}

/* ------------------------------------------------------------------ 触摸兜底：在方向盘上拖动 */
let dragStartX = null;
let dragStartSteer = 0;
el.wheel.addEventListener('pointerdown', (e) => {
  if (gyroOn && sensor.hasSignal) return; // 体感优先
  dragStartX = e.clientX;
  dragStartSteer = touchSteer;
  el.wheel.setPointerCapture(e.pointerId);
});
el.wheel.addEventListener('pointermove', (e) => {
  if (dragStartX == null) return;
  const dx = e.clientX - dragStartX;
  touchSteer = clamp(dragStartSteer + dx / (el.wheel.clientWidth * 0.32));
});
const endDrag = () => {
  if (dragStartX == null) return;
  dragStartX = null;
  // 回中
  const recenter = () => { touchSteer *= 0.85; if (Math.abs(touchSteer) > 0.01) requestAnimationFrame(recenter); else touchSteer = 0; };
  recenter();
};
el.wheel.addEventListener('pointerup', endDrag);
el.wheel.addEventListener('pointercancel', endDrag);

/* ------------------------------------------------------------------ 按钮 */
$('#btn-connect').addEventListener('click', start);
el.codeInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') start(); });
el.codeInput.addEventListener('input', () => {
  el.codeInput.value = el.codeInput.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
});

$('#btn-calibrate').addEventListener('click', () => {
  sensor.calibrate();
  vibrate(20);
  showToast('已归零，保持当前握姿');
});
$('#btn-invert').addEventListener('click', () => {
  settings.invert = !settings.invert;
  save();
  $('#c-invert').checked = settings.invert;
  showToast(settings.invert ? '转向已反向' : '转向已恢复');
});
$('#btn-grip').addEventListener('click', async () => {
  if (!gyroOn) {
    const ok = await enableGyro();
    if (!ok) return showToast('此设备/页面无法读取陀螺仪');
  }
  sensor.calibrate();
  showToast('已重新校准握姿');
});

/* ------------------------------------------------------------------ 设置面板 */
function syncSheet() {
  $('#s-range').value = settings.range;
  $('#s-dead').value = settings.deadzone;
  $('#s-curve').value = settings.curve;
  $('#s-smooth').value = settings.smooth;
  $('#s-rate').value = settings.rate;
  $('#c-haptics').checked = settings.haptics;
  $('#c-invert').checked = settings.invert;
  renderSheetLabels();
}
function renderSheetLabels() {
  $('#v-range').textContent = `${settings.range}°`;
  $('#v-dead').textContent = `${settings.deadzone}°`;
  $('#v-curve').textContent = settings.curve.toFixed(2);
  $('#v-smooth').textContent = settings.smooth.toFixed(2);
  $('#v-rate').textContent = `${settings.rate} Hz`;
}
$('#btn-settings').addEventListener('click', () => { syncSheet(); el.sheet.classList.remove('hidden'); });
$('#btn-close-sheet').addEventListener('click', () => el.sheet.classList.add('hidden'));
el.sheet.addEventListener('click', (e) => { if (e.target === el.sheet) el.sheet.classList.add('hidden'); });

const sliders = [
  ['#s-range', 'range', Number],
  ['#s-dead', 'deadzone', Number],
  ['#s-curve', 'curve', Number],
  ['#s-smooth', 'smooth', Number],
  ['#s-rate', 'rate', Number],
];
for (const [sel, key, cast] of sliders) {
  $(sel).addEventListener('input', (e) => {
    settings[key] = cast(e.target.value);
    save();
    renderSheetLabels();
  });
}
$('#c-haptics').addEventListener('change', (e) => { settings.haptics = e.target.checked; save(); });
$('#c-invert').addEventListener('change', (e) => { settings.invert = e.target.checked; save(); });

$('#btn-disconnect').addEventListener('click', async () => {
  link?.close();
  try {
    await fetch('/api/kick', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: sessionStorage.getItem(CODE_KEY), token: sessionStorage.getItem(TOKEN_KEY) }),
    });
  } catch {}
  sessionStorage.removeItem(TOKEN_KEY);
  location.reload();
});

/* ------------------------------------------------------------------ 视频回传接收（WebRTC） */
let videoPc = null;
async function receiveVideo(signal) {
  const panel = $('#video-panel');
  const vid = $('#remote-video');
  if (signal.kind === 'offer') {
    videoPc?.close();
    videoPc = new RTCPeerConnection({ iceServers: [] });
    videoPc.ontrack = (e) => {
      vid.srcObject = e.streams[0];
      panel.classList.remove('hidden');
      vid.play().catch(() => {});
    };
    videoPc.onicecandidate = (e) => {
      if (e.candidate) link?.send({ type: 'signal', data: { kind: 'ice', candidate: e.candidate } });
    };
    await videoPc.setRemoteDescription(signal.sdp);
    const answer = await videoPc.createAnswer();
    await videoPc.setLocalDescription(answer);
    link.send({ type: 'signal', data: { kind: 'answer', sdp: videoPc.localDescription } });
  } else if (signal.kind === 'ice' && videoPc) {
    try { await videoPc.addIceCandidate(signal.candidate); } catch {}
  }
}
$('#btn-close-video').addEventListener('click', () => {
  $('#video-panel').classList.add('hidden');
  videoPc?.close();
  videoPc = null;
});

/* ------------------------------------------------------------------ 杂项 */
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('dblclick', (e) => e.preventDefault());
addEventListener('orientationchange', () => { if (gyroOn) sensor.calibrate(); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) link?.send({ type: 'input', steer: 0, throttle: 0, brake: 0 });
});
