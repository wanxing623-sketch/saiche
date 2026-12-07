// 房间管理：显示端(display) 与 控制端(controller) 通过 4 位配对码 + token 握手
import crypto from 'node:crypto';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 去掉易混淆的 I/O/0/1
const CODE_LEN = 4;
const PAIR_TIMEOUT = 60 * 1000; // 配对码 60 秒内必须被扫走
const EMPTY_ROOM_TTL = 5 * 60 * 1000; // 两端都断开后房间保留时间（便于刷新重连）

const rand = (n) => crypto.randomInt(n);
const token = () => crypto.randomBytes(16).toString('hex');

export class Rooms {
  constructor() {
    this.rooms = new Map(); // code -> room
    this.byToken = new Map(); // token -> { code, role }
    this.timer = setInterval(() => this.sweep(), 10 * 1000);
    this.timer.unref?.();
  }

  nextCode() {
    for (let i = 0; i < 200; i++) {
      let code = '';
      for (let j = 0; j < CODE_LEN; j++) code += CODE_ALPHABET[rand(CODE_ALPHABET.length)];
      if (!this.rooms.has(code)) return code;
    }
    throw new Error('no free pairing code');
  }

  createDisplay(meta = {}) {
    const code = this.nextCode();
    const displayToken = token();
    const room = {
      code,
      displayToken,
      controllerToken: null,
      createdAt: Date.now(),
      emptySince: null,
      connectedAt: null,
      display: null, // ws
      controllers: new Map(), // token -> {ws, id, name, lastSeen}
      nextControllerId: 1,
      meta, // {ua, platform}
    };
    this.rooms.set(code, room);
    this.byToken.set(displayToken, { code, role: 'display' });
    return { room, token: displayToken };
  }

  /**
   * 控制端用配对码换取一个短时有效的 join 凭证。
   * 只有房间存在、且控制端位没满时才允许。
   */
  issueJoin(code, meta = {}) {
    const room = this.rooms.get(String(code || '').toUpperCase().trim());
    if (!room) return { ok: false, error: 'PAIR_CODE_NOT_FOUND', message: '配对码不存在或已过期' };
    if (!room.display) return { ok: false, error: 'DISPLAY_OFFLINE', message: '显示端未连接' };
    if (room.controllerToken && room.controllers.has(room.controllerToken)) {
      // 已有手机连上：除非显示端点了「断开手机」，否则不允许抢连
      return { ok: false, error: 'CONTROLLER_TAKEN', message: '已有手机连接此房间' };
    }
    if (!room.controllerToken) room.controllerToken = token();
    this.byToken.set(room.controllerToken, { code: room.code, role: 'controller' });
    return { ok: true, code: room.code, token: room.controllerToken, meta };
  }

  /** 显示端主动踢掉手机，随后可重新配对 */
  kickController(code) {
    const room = this.rooms.get(code);
    if (!room) return;
    if (room.controllerToken) this.byToken.delete(room.controllerToken);
    room.controllerToken = null;
    const ws = room.display;
    if (ws) for (const c of room.controllers.values()) c.ws?.close(4000, 'kicked');
    room.controllers.clear();
    this.broadcastState(room);
  }

  lookupToken(tok) {
    const entry = this.byToken.get(tok);
    if (!entry) return null;
    const room = this.rooms.get(entry.code);
    if (!room) return null;
    return { room, role: entry.role };
  }

  touch(room) {
    room.emptySince = room.display || room.controllers.size ? null : Date.now();
  }

  sweep() {
    const now = Date.now();
    for (const [code, room] of this.rooms) {
      const stale = now - room.createdAt > PAIR_TIMEOUT && !room.connectedAt;
      const empty = room.emptySince && now - room.emptySince > EMPTY_ROOM_TTL;
      if (stale || empty) this.destroy(code);
    }
  }

  destroy(code) {
    const room = this.rooms.get(code);
    if (!room) return;
    this.byToken.delete(room.displayToken);
    if (room.controllerToken) this.byToken.delete(room.controllerToken);
    room.display?.close(4001, 'room closed');
    for (const c of room.controllers.values()) c.ws?.close(4001, 'room closed');
    this.rooms.delete(code);
  }

  controllerList(room) {
    return [...room.controllers.values()].map((c) => ({ id: c.id, name: c.name }));
  }

  broadcastState(room) {
    const payload = JSON.stringify({
      type: 'room',
      paired: room.controllers.size > 0,
      controllers: this.controllerList(room),
    });
    try {
      room.display?.send(payload);
    } catch {}
  }

  stats() {
    return { rooms: this.rooms.size, displays: [...this.rooms.values()].filter((r) => r.display).length };
  }
}
