/** 自动重连 + RTT 探测的 WebSocket 客户端（两端共用） */
export class Link extends EventTarget {
  /**
   * @param {object} opts
   * @param {string} opts.token    握手令牌
   * @param {string} [opts.name]   设备名（控制端用）
   * @param {() => void} [opts.onOpen]
   */
  constructor({ token, name = '', path = '/ws' }) {
    super();
    this.token = token;
    this.name = name;
    this.path = path;
    this.ws = null;
    this.rtt = null;
    this.rttSamples = [];
    this.retry = 0;
    this.closedByUs = false;
    this.lastInputSentAt = 0;
    this._pingTimer = null;
  }

  get url() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${proto}//${location.host}${this.path}`;
  }

  connect() {
    this.closedByUs = false;
    this._setState('connecting');
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (e) {
      return this._scheduleReconnect();
    }
    ws.binaryType = 'arraybuffer';
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      this._setState('open');
      this.send({ type: 'hello', token: this.token, name: this.name });
      this._startPing();
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        let msg;
        try { msg = JSON.parse(ev.data); } catch { return; }
        if (msg.type === 'pong') {
          this._addRtt(performance.now() - msg.t);
          return;
        }
        this.dispatchEvent(new CustomEvent(msg.type, { detail: msg }));
        return;
      }
      this.dispatchEvent(new CustomEvent('binary', { detail: ev.data }));
    };
    ws.onclose = (ev) => {
      this._stopPing();
      this._setState('closed', ev);
      if (!this.closedByUs) this._scheduleReconnect();
    };
    ws.onerror = () => {};
  }

  _scheduleReconnect() {
    const delay = Math.min(8000, 400 * 2 ** this.retry++);
    this._setState('reconnecting', { delay });
    clearTimeout(this._reconnectTimer);
    this._reconnectTimer = setTimeout(() => this.connect(), delay);
  }

  _setState(state, extra = {}) {
    this.state = state;
    this.dispatchEvent(new CustomEvent('state', { detail: { state, ...extra } }));
  }

  _addRtt(ms) {
    this.rttSamples.push(ms);
    if (this.rttSamples.length > 20) this.rttSamples.shift();
    const sorted = [...this.rttSamples].sort((a, b) => a - b);
    this.rtt = sorted[Math.floor(sorted.length / 2)];
    this.dispatchEvent(new CustomEvent('rtt', { detail: this.rtt }));
  }

  _startPing() {
    this._stopPing();
    const tick = () => {
      if (this.ws?.readyState === 1) this.send({ type: 'ping', t: performance.now() });
    };
    tick();
    this._pingTimer = setInterval(tick, 1000);
  }

  _stopPing() {
    clearInterval(this._pingTimer);
    this._pingTimer = null;
  }

  send(obj) {
    if (this.ws?.readyState !== 1) return false;
    this.ws.send(typeof obj === 'string' || obj instanceof ArrayBuffer ? obj : JSON.stringify(obj));
    return true;
  }

  /** 6 字节二进制控制帧，比 JSON 小 ~80% */
  sendInput({ steer, throttle, brake, seq }) {
    if (this.ws?.readyState !== 1) return false;
    const buf = new ArrayBuffer(6);
    const dv = new DataView(buf);
    dv.setInt16(0, Math.max(-32767, Math.min(32767, Math.round(steer * 32767))), true);
    dv.setUint8(2, Math.round(Math.max(0, Math.min(1, throttle)) * 255));
    dv.setUint8(3, Math.round(Math.max(0, Math.min(1, brake)) * 255));
    dv.setUint16(4, seq & 0xffff, true);
    this.ws.send(buf);
    this.lastInputSentAt = performance.now();
    return true;
  }

  close() {
    this.closedByUs = true;
    clearTimeout(this._reconnectTimer);
    this._stopPing();
    try { this.ws?.close(1000, 'bye'); } catch {}
  }
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export const clamp = (v, a = -1, b = 1) => Math.min(b, Math.max(a, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const round = (v, n = 1) => Math.round(v * 10 ** n) / 10 ** n;

export function vibrate(pattern) {
  try { navigator.vibrate?.(pattern); } catch {}
}
