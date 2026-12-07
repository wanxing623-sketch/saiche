#!/usr/bin/env node
/**
 * GYRO RACER —— 局域网双端赛车：手机当方向盘，主机当第一人称显示器
 *
 * 启动: npm start
 * 显示端: http://<局域网IP>:8787/
 * 控制端: 手机扫显示端二维码 → https://<局域网IP>:8787/c?code=XXXX
 *
 * 协议:
 *   控制端 → 显示端 (JSON, ~60Hz, 二进制帧可切换)
 *     { type:'input', steer:-1..1, throttle:0..1, brake:0..1, t:epochMs }
 *   显示端 → 控制端 (~10Hz)
 *     { type:'telemetry', speed, gear, rpm, lap, event, t }
 *   双向心跳 { type:'ping', t } → { type:'pong', t } 用于 RTT 统计
 */
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { WebSocketServer } from 'ws';
import qrcode from 'qrcode-generator';
import { Rooms } from './rooms.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const PUBLIC = path.join(ROOT, 'public');
const CERT_DIR = path.join(ROOT, 'certs');

const PORT = Number(process.env.PORT || 8787);
const USE_TLS = process.env.NO_TLS !== '1';
const DEBUG = process.env.DEBUG === '1';

// ---------------------------------------------------------------- 网络地址
function lanAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const v of list || []) {
      if (v.family === 'IPv4' && !v.internal) out.push({ name, address: v.address });
    }
  }
  // 常见家用/热点网段优先
  const score = (a) =>
    /^192\.168\./.test(a) ? 0 : /^10\./.test(a) ? 1 : /^172\.(1[6-9]|2\d|3[01])\./.test(a) ? 2 : 3;
  return out.sort((a, b) => score(a.address) - score(b.address));
}

const LAN = lanAddresses();
const LAN_IP = LAN[0]?.address || '127.0.0.1';

// ---------------------------------------------------------------- HTTPS 证书
// 手机浏览器只有「安全上下文」才允许访问陀螺仪。局域网 IP 上只能用自签名证书，
// 所以首次访问需要点一次「继续前往」。证书只对本机 + 局域网 IP 生效。
function ensureCert() {
  const keyPath = path.join(CERT_DIR, 'key.pem');
  const crtPath = path.join(CERT_DIR, 'cert.pem');
  if (fs.existsSync(keyPath) && fs.existsSync(crtPath)) {
    // IP 变了就重签
    try {
      const { X509Certificate } = crypto;
      const san = new X509Certificate(fs.readFileSync(crtPath)).subjectAltName || '';
      const ok = [...new Set([LAN_IP, ...LAN.map((l) => l.address)])].every((ip) => san.includes(`IP Address:${ip}`));
      if (ok) return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(crtPath) };
    } catch {
      /* 重新生成 */
    }
  }
  fs.mkdirSync(CERT_DIR, { recursive: true });
  const ips = [...new Set(['127.0.0.1', LAN_IP, ...LAN.map((l) => l.address)])];
  const san = ['DNS:localhost', ...ips.map((ip) => `IP:${ip}`)].join(',');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', crtPath, '-days', '825',
    '-subj', '/CN=gyro-racer.local',
    '-addext', `subjectAltName=${san}`,
    '-addext', 'basicConstraints=critical,CA:FALSE',
    '-addext', 'keyUsage=critical,digitalSignature,keyEncipherment',
    '-addext', 'extendedKeyUsage=serverAuth',
  ], { stdio: 'ignore' });
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(crtPath) };
}

const tlsOptions = USE_TLS ? ensureCert() : null;

// ---------------------------------------------------------------- 房间
const rooms = new Rooms();

// ---------------------------------------------------------------- HTTP
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-cache');
  next();
});
// 页面路由（前端免构建，纯静态）
app.get('/', (req, res) => res.sendFile(path.join(PUBLIC, 'display.html')));
app.get('/c', (req, res) => {
  // 手机页不发缓存头，避免改代码后手机还拿旧的
  res.setHeader('Cache-Control', 'no-store');
  res.sendFile(path.join(PUBLIC, 'controller.html'));
});
app.get('/controller', (req, res) => res.redirect(307, `/c${req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : ''}`));

app.use(express.static(PUBLIC, { extensions: ['html'], etag: false }));

// 前端免构建：直接暴露 three 的 ESM 构建（importmap 指向 /vendor/three/three.module.js）
app.use(
  '/vendor/three',
  express.static(path.join(ROOT, 'node_modules', 'three', 'build'), {
    immutable: true,
    maxAge: '7d',
  })
);

app.get('/api/info', (req, res) => {
  res.json({
    port: PORT,
    tls: USE_TLS,
    lan: LAN,
    ...rooms.stats(),
  });
});

app.get('/api/qr', (req, res) => {
  const text = String(req.query.text || '');
  if (!text) return res.status(400).json({ error: 'text required' });
  try {
    const qr = qrcode(0, 'M');
    qr.addData(text);
    qr.make();
    res.type('image/svg+xml').send(qr.createSvgTag({ cellSize: 6, margin: 2 }));
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// 显示端创建房间 → 拿到配对码 + token（token 存在浏览器的 sessionStorage）
app.post('/api/room', express.json(), (req, res) => {
  const host = String(req.hostname || '').replace(/^\[|\]$/g, '');
  const isLoopback = !host || host === 'localhost' || host.startsWith('127.') || host === '::1';
  // 用户用 localhost 打开时，二维码必须指向局域网 IP，手机才连得上
  const ip = isLoopback ? LAN_IP : host;
  const scheme = USE_TLS ? 'https' : 'http';
  const { room, token } = rooms.createDisplay({ ip, host });
  const base = `${scheme}://${ip.includes(':') ? `[${ip}]` : ip}:${PORT}`;
  res.json({
    code: room.code,
    token,
    displayUrl: `${base}/`,
    controllerUrl: `${base}/c?code=${room.code}`,
    host: ip,
    tls: USE_TLS,
    lan: LAN,
    expiresIn: 60,
  });
});

// 手机扫码后：配对码 → join token（短时、单次用途，避免 token 出现在 URL 历史里）
app.post('/api/join', express.json(), (req, res) => {
  const { code, name, ua } = req.body || {};
  const r = rooms.issueJoin(code, { ua });
  if (!r.ok) return res.status(404).json(r);
  res.json({ ...r, ws: null });
});

// 显示端踢掉当前手机
app.post('/api/kick', express.json(), (req, res) => {
  const { code, token } = req.body || {};
  const entry = rooms.lookupToken(token);
  if (!entry || entry.role !== 'display' || entry.room.code !== code) {
    return res.status(403).json({ error: 'forbidden' });
  }
  rooms.kickController(code);
  res.json({ ok: true });
});

const handler = (req, res) => app(req, res);
const server = tlsOptions ? https.createServer(tlsOptions, handler) : http.createServer(handler);

// 同时开一个 HTTP 端口：用于「跳到 HTTPS」以及不支持 TLS 的场景（触屏兜底）
const httpPort = Number(process.env.HTTP_PORT || (USE_TLS ? PORT + 1 : 0));
let httpServer = null;
if (USE_TLS && httpPort) {
  httpServer = http.createServer((req, res) => {
    if (req.url.startsWith('/api/')) return app(req, res);
    const host = (req.headers.host || '').replace(/:\d+$/, '');
    res.writeHead(302, { Location: `https://${host}:${PORT}${req.url}` });
    res.end();
  });
}

// ---------------------------------------------------------------- WebSocket
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 2 * 1024 });
if (httpServer) new WebSocketServer({ server: httpServer, path: '/ws', maxPayload: 2 * 1024 }).on('connection', (ws) => ws.close(4002, 'use wss'));

/** 每个连接的轻量状态 */
const conns = new Set();

wss.on('connection', (ws, req) => {
  ws.isAlive = true;
  ws.meta = { ip: req.socket.remoteAddress, since: Date.now(), msgs: 0, bytes: 0, dropped: 0 };
  conns.add(ws);
  ws.on('pong', () => (ws.isAlive = true));

  ws.on('message', (buf, isBinary) => {
    if (isBinary) return handleBinary(ws, buf);
    let msg;
    try {
      msg = JSON.parse(buf.toString());
    } catch {
      return;
    }
    handleMessage(ws, msg);
  });

  ws.on('close', () => {
    conns.delete(ws);
    const ctx = ws.ctx;
    if (!ctx) return;
    const { room, role } = ctx;
    if (role === 'display') {
      if (room.display === ws) room.display = null;
      // 手机留着连接，等显示端刷新回来
    } else {
      room.controllers.delete(ctx.controllerToken);
      rooms.broadcastState(room);
    }
    rooms.touch(room);
  });

  ws.on('error', () => {});
});

const aliveTimer = setInterval(() => {
  for (const ws of conns) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, 15000);
aliveTimer.unref?.();

function send(ws, obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

/** 二进制帧：steer(int16 LE) | throttle(uint8) | brake(uint8) | seq(uint16) = 6 字节 */
function handleBinary(ws, buf) {
  const ctx = ws.ctx;
  if (!ctx || ctx.role !== 'controller' || buf.length < 6) return;
  const steer = buf.readInt16LE(0) / 32767;
  const throttle = buf.readUInt8(2) / 255;
  const brake = buf.readUInt8(3) / 255;
  const seq = buf.readUInt16LE(4);
  const room = ctx.room;
  const out = Buffer.allocUnsafe(6);
  out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, steer)) * 32767), 0);
  out.writeUInt8(Math.round(throttle * 255), 2);
  out.writeUInt8(Math.round(brake * 255), 3);
  out.writeUInt16LE(seq, 4);
  const disp = room.display;
  if (disp && disp.readyState === 1) disp.send(out, { binary: true });
  else ws.meta.dropped++;
}

function handleMessage(ws, msg) {
  switch (msg.type) {
    // ---------- 握手 ----------
    case 'hello': {
      const entry = rooms.lookupToken(msg.token);
      if (!entry) return send(ws, { type: 'error', code: 'BAD_TOKEN', message: '会话失效，请重新扫码' });
      const { room, role } = entry;

      if (role === 'display') {
        if (room.display && room.display !== ws) room.display.close(4003, 'replaced');
        room.display = ws;
        ws.ctx = { room, role };
        room.connectedAt ||= Date.now();
        send(ws, { type: 'hello', role, code: room.code });
        rooms.broadcastState(room);
      } else {
        const cid = room.nextControllerId++;
        const c = { ws, id: cid, name: msg.name || 'Phone', lastSeen: Date.now() };
        room.controllers.set(room.controllerToken, c);
        ws.ctx = { room, role, controllerToken: room.controllerToken, controller: c };
        room.connectedAt ||= Date.now();
        send(ws, { type: 'hello', role, code: room.code, controllerId: cid });
        rooms.broadcastState(room);
        send(room.display, { type: 'controller-joined', name: c.name });
      }
      rooms.touch(room);
      break;
    }

    // ---------- 控制输入 ----------
    case 'input': {
      const ctx = ws.ctx;
      if (!ctx || ctx.role !== 'controller') return;
      ws.meta.msgs++;
      const room = ctx.room;
      if (room.display && room.display.readyState === 1) {
        room.display.send(JSON.stringify({ type: 'input', ...clampInput(msg) }), { binary: false });
      } else {
        ws.meta.dropped++;
        if (ws.meta.dropped % 120 === 1) send(ws, { type: 'display-offline' });
      }
      break;
    }

    // ---------- 遥测回传 ----------
    case 'telemetry': {
      const ctx = ws.ctx;
      if (!ctx || ctx.role !== 'display') return;
      const { room } = ctx;
      const payload = JSON.stringify({
        type: 'telemetry',
        speed: num(msg.speed, 0),
        gear: String(msg.gear || 'N').slice(0, 2),
        rpm: num(msg.rpm, 0),
        lap: num(msg.lap, 0),
        elapsed: num(msg.elapsed, 0),
        event: msg.event ? String(msg.event).slice(0, 32) : null,
        t: Date.now(),
      });
      for (const c of room.controllers.values()) if (c.ws.readyState === 1) c.ws.send(payload);
      break;
    }

    // ---------- 事件（碰撞震动 / 提示） ----------
    case 'event': {
      const ctx = ws.ctx;
      if (!ctx || ctx.role !== 'display') return;
      const payload = JSON.stringify({ type: 'event', name: String(msg.name || '').slice(0, 32), strength: num(msg.strength, 0.5) });
      for (const c of ctx.room.controllers.values()) if (c.ws.readyState === 1) c.ws.send(payload);
      break;
    }

    // ---------- WebRTC 信令中转（显示端 ⇄ 控制端，服务端不解析 SDP 内容） ----------
    case 'signal': {
      const ctx = ws.ctx;
      if (!ctx) return;
      const room = ctx.room;
      const payload = JSON.stringify({ type: 'signal', data: msg.data, from: ctx.role });
      if (ctx.role === 'display') {
        for (const c of room.controllers.values()) if (c.ws.readyState === 1) c.ws.send(payload);
      } else {
        if (room.display?.readyState === 1) room.display.send(payload);
      }
      break;
    }

    // ---------- 心跳 ----------
    case 'ping':
      send(ws, { type: 'pong', t: msg.t });
      break;

    case 'bye': {
      const ctx = ws.ctx;
      if (ctx?.role === 'controller') {
        ctx.room.controllers.delete(ctx.controllerToken);
        rooms.broadcastState(ctx.room);
      }
      ws.ctx = null;
      break;
    }
  }
}

function num(v, d) {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}
function clampInput(m) {
  const clamp = (v, a, b) => Math.max(a, Math.min(b, num(v, 0)));
  return { steer: clamp(m.steer, -1, 1), throttle: clamp(m.throttle, 0, 1), brake: clamp(m.brake, 0, 1), t: num(m.t, Date.now()) };
}

// ---------------------------------------------------------------- 启动
function listen(srv, port) {
  return new Promise((resolve) => srv.listen(port, '0.0.0.0', () => resolve(srv.address().port)));
}

const actual = await listen(server, PORT);
if (httpServer) {
  const wanted = httpPort;
  try { await listen(httpServer, wanted); } catch { await listen(httpServer, 0); }
}

const scheme = USE_TLS ? 'https' : 'http';
const ctrlUrl = `${scheme}://${LAN_IP}:${actual}/c`;
console.log('');
console.log('  🏎  GYRO RACER  ready');
console.log(`  ├ 显示端  ${scheme}://${LAN_IP}:${actual}/`);
if (USE_TLS) console.log(`  ├ HTTP    http://${LAN_IP}:${httpServer.address().port}/  (自动跳转 HTTPS)`);
console.log(`  └ 控制端  ${ctrlUrl}   ← 手机扫显示端上的二维码`);
console.log('');
console.log(`  其他地址: ${LAN.map((l) => `${l.address} (${l.name})`).join(', ') || '无'}`);
console.log(`  自签名证书首次访问需要在手机上点「继续前往」。${USE_TLS ? '' : ' NO_TLS=1 已禁用 HTTPS，手机将无法读取陀螺仪。'}`);
console.log('');

const report = setInterval(() => {
  if (!DEBUG) return;
  for (const ws of conns) {
    const ctx = ws.ctx;
    const room = ctx?.room;
    const lag = ws.ctx?.controller ? Date.now() - ws.ctx.controller.lastSeen : 0;
    console.log(`[conn] ${ctx?.role || '?'} room=${room?.code || '-'} msgs=${ws.meta.msgs} dropped=${ws.meta.dropped} lag=${lag}ms`);
  }
}, 5000);
report.unref?.();

process.on('SIGINT', () => {
  for (const ws of conns) ws.close(1001, 'server shutdown');
  setTimeout(() => process.exit(0), 100);
});
