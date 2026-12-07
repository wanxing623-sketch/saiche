# GYRO RACER 🏎

**手机当方向盘，主机当第一人称赛车模拟器。** 局域网双端、零安装、扫码即玩。
控制端是移动端浏览器（读陀螺仪 → 转向，屏幕左右两侧 → 刹车/油门），显示端是主机浏览器（Three.js 场景 + 街机物理 + 内嵌 Web 服务器），两端通过 WebSocket 以 30–90 Hz 交换控制数据，回传遥测与震动事件。

> 纯 Web 实现，**前端零构建**（原生 ESM + importmap），后端只有一个 Node 进程。`npm start` 即可。

---

## 1. 快速开始

```bash
npm install
npm start
# → https://192.168.x.x:8787/   显示端（主机浏览器打开）
# → http://192.168.x.x:8788/    自动 302 到 HTTPS
```

1. 主机浏览器打开 `https://<局域网IP>:8787/`（自签名证书，点一次「高级 → 继续前往」）。
2. 页面显示 **二维码 + 4 位配对码**，例如 `7KQ2`。
3. 手机扫二维码（或手动输码）→ iPhone 点「连接并开启体感」时允许「运动与方向」。
4. 手机横持 → 点「归零」→ 点主机上的「开始比赛」→ 出发。

**网络**：两端连同一个 Wi-Fi；没有路由器就用手机开热点，主机连进热点（热点下通常 `192.168.43.x`）。
真机实测局域网 RTT 通常 5–30 ms，输入→画面延迟 = RTT + 一帧渲染，目标 < 80 ms（页面右上角实时显示 RTT / 输入包率 / 端到端包龄）。

### 为什么必须 HTTPS

手机浏览器只在**安全上下文**下暴露 `deviceorientation`。局域网 IP 上唯一可行的方案是本地自签名证书 —— 服务器首启时用 `openssl` 自动签发（SAN 覆盖本机 + 当前局域网 IP，IP 变了会自动重签）。
不信任证书也能玩：页面会自动降级为**触摸方向盘**（在方向盘上左右拖动），这时是「无体感」模式。

如果不想碰证书，也可以把服务放到任意 HTTPS 域名后面（云服务器 / 内网穿透），配对码机制与局域网方案完全一致。

---

## 2. 系统架构（你提的「方案 A」）

```
┌────────────────────┐   Wi-Fi / 热点（局域网）  ┌──────────────────────┐
│  控制端（手机浏览器）│ ◄──────────────────────► │ 显示端（主机浏览器）    │
│                    │      WebSocket 30–90Hz    │                      │
│ · deviceorientation│      6 字节二进制帧        │ · Three.js 第一人称画面 │
│   四元数 → 转向角    │                          │ · 街机车辆物理 60fps    │
│ · 油门/刹车踏板      │                          │ · WebAudio 合成引擎声   │
│ · 振动反馈          │ ◄── 遥测 10Hz + event ──  │ · 圈速 / 挡位 / RPM     │
└────────────────────┘                          └──────────────────────┘
          ▲                                                 ▲
          └────────────── 同一个 Node 进程内嵌 HTTP(S)+WS ───┘
```

**和原方案的两处工程化调整**

| 原方案 | 本项目 | 原因 |
| --- | --- | --- |
| UDP 直发控制包 | WebSocket（TCP）+ 6 字节帧 | 浏览器拿不到 UDP；同一局域网 TCP 单包延迟与 UDP 差异在 1–2 ms 内，帧率 90 Hz 下丢帧成本可控。真要 UDP 就得写原生 App 或 WebTransport（Chrome 已支持，本项目预留了 `sendInput` 抽象） |
| 显示端内嵌 Web 服务器 | 单进程同时服务两端页面 | 仍是「显示端即服务器」，只是把页面静态资源和 WS 都放进同一个 `server/index.mjs`，少一层端口/跨域问题 |

---

## 3. 通信协议

### 3.1 HTTP（配对）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `POST` | `/api/room` | 显示端建房 → `{ code, token, controllerUrl, lan[] }`（`token` 存 sessionStorage，刷新后重连同房间） |
| `POST` | `/api/join` | 手机用 `{ code }` 换 join token；房间满/离线/码错分别返回 `CONTROLLER_TAKEN` / `DISPLAY_OFFLINE` / `PAIR_CODE_NOT_FOUND` |
| `POST` | `/api/kick` | 显示端踢掉手机（需 display token） |
| `GET` | `/api/qr?text=` | 服务端直出 SVG 二维码（无第三方 CDN） |
| `GET` | `/api/info` | 端口、TLS 状态、局域网地址、房间统计 |

配对码为 4 位、去掉了 `I/O/0/1` 的字母数字（32⁴ ≈ 100 万），60 秒内未被扫走自动回收；**手机 token 只在 `POST /api/join` 的响应体里下发，不写进 URL**，避免浏览器历史 / Referer 泄漏。

### 3.2 WebSocket `wss://host:8787/ws`

握手：`{ type:'hello', token, name }` → `{ type:'hello', role, code }`。

**控制端 → 显示端**，每帧一条，二进制 6 字节（约 60 包/秒 ≈ 3.5 KB/s）：

```
offset 0  int16 LE   steer     -32767..32767   (÷32767 → -1..1)
offset 2  uint8      throttle  0..255          (÷255 → 0..1)
offset 3  uint8      brake     0..255
offset 4  uint16 LE  seq       递增序号（可测丢包，预留）
```

调试时也可发 JSON（服务器原样转发）：

```json
{ "type": "input", "steer": -0.65, "throttle": 1.0, "brake": 0.0, "t": 1719900000123 }
```

**显示端 → 控制端**（10 Hz 遥测 + 事件驱动）：

```json
{ "type": "telemetry", "speed": 87, "gear": "D", "rpm": 5400, "lap": 2, "elapsed": 71.4, "t": 1719900001123 }
{ "type": "event", "name": "collision", "strength": 0.8 }   // 手机端 navigator.vibrate()
```

**房间状态广播（服务器 → 显示端）**：`{ type:'room', paired, controllers:[{id,name}] }`
**心跳**：任意方向 `{ type:'ping', t }` → `{ type:'pong', t }`，两端用它算 RTT。
**WebRTC 信令**：`{ type:'signal', data:{kind:'offer'|'answer'|'ice', ...} }`，服务器只做透传（见 §6）。

服务端会做输入钳制（steer∈[-1,1]、throttle/brake∈[0,1]），并校验消息角色 —— 手机无法伪造遥测。

---

## 4. 转向手感：为什么不直接读 gamma

原方案里的「旋转矢量 / 校准 / 死区 + EMA / 非线性曲线」全部实现了，但取角方式换了一种，解决了**握持姿势**问题：

1. `deviceorientation` 的 `alpha/beta/gamma` 已是 OS 传感器融合（iOS CoreMotion、Android `ROTATION_VECTOR`）后的欧拉角，**不要自己积分陀螺仪**，那是漂移的主要来源。
2. 把欧拉角按 W3C 的 Z-X'-Y'' 顺序转成**姿态四元数**，再求世界重力在**设备坐标系**里的向量。
3. 重力在**屏幕平面**内的方位角 `atan2(g.x, -g.y)` 就是「方向盘转角」，再减去 `screen.orientation.angle` 修正横屏。
   → 无论手机是竖持、横持、还是半躺着拿，**像拧方向盘一样左右拧**都会线性映射到转向；换握姿只需点一次「归零」。
4. 处理链：自适应 EMA（`α` 随采样间隔变化，兼顾抗抖与迟滞）→ 死区（死区外**连续**，无跳变）→ 非线性 `sign(x)·|x|^k`（中心灵敏、大角度渐钝）→ 输出平滑。
5. 可调参数（手机端 ⚙）：转向范围 25–110°、死区 0–10°、非线性、平滑、发送频率 20–90 Hz、反向、震动开关，全部存 localStorage。

踏板手感：按住是 **220 ms 线性踩到底**（有真实「踩」的感觉），轻点则给出一次「点刹」式脉冲。

---

## 5. 目录

```
server/
  index.mjs      HTTP(S) + 静态页 + 二维码 + WebSocket 路由 + 心跳/角色校验
  rooms.mjs      房间、配对码、token 生命周期、踢人、过期回收
public/
  display.html   显示端：大厅（二维码/配对码）→ 比赛（HUD）
  controller.html 控制端：配对 → 座舱（方向盘 + 双踏板）→ 设置
  js/display/
    main.js      渲染循环、输入→物理→相机、圈速、遥测、WebRTC 推流
    physics.js   街机车辆模型（纵向力 + 运动学转向 + 侧向抓地钳制）
    track.js     闭合环道生成（Catmull-Rom）、路面/路肩/护栏/看台几何、投影定位
  js/controller/
    main.js      配对流程、发送循环、UI、震动、设置
    sensors.js   四元数取角、EMA、死区、非线性、iOS 权限
  js/shared/link.js  双端共用的 WS 客户端（自动重连、RTT、二进制打包）
tests/integration.test.mjs   HTTP + 端到端双端链路 + 物理/赛道几何
```

---

## 6. 当前实现范围 / 已知限制

- ✅ 配对（二维码 + 4 位码 + token）、单手机、踢出重连、断线自动恢复（手机掉线自动松油门并暂停，手机回来点继续）
- ✅ 第一人称引擎盖视角、街机物理、圈速/最佳圈、护栏碰撞、刹车灯、引擎/风噪（WebAudio 合成，无素材依赖）、碰撞/过圈震动
- ✅ 键盘兜底（单人也能玩：WASD / 方向键 / 空格手刹）
- ⚠️ **视频回传**（`视频回传` 按钮）：显示端用 `canvas.captureStream()` + WebRTC 推给手机，让你最初设想的「手机当屏幕」也能跑。局域网内可用，但手机端播放器 UI 尚未做（当前只有信令与推流链路），适合作为下一步。
- ⚠️ 车辆只有单车、无 AI 对手；赛道是程序生成的一条环道，没有贴图/模型资源。
- ⚠️ 自签名证书需要每台手机首次点一次「继续前往」；iOS 上 `wss` 到自签名证书同样要点信任。
- ⚠️ UDP / WebTransport 未接入（浏览器侧限制），`Link.sendInput` 已抽象，方便后续换成 WebTransport 数据报。

## 7. 下一步（可选）

- **视频回传手机端播放器**：显示端推流（`canvas.captureStream` → WebRTC）已完成，手机端只差 `<video autoplay playsinline muted>` + `ontrack` 绑定，约 20 行。
- **UDP / WebTransport**：`Link.sendInput()` 已抽象，换成 `WebTransport` 数据报可再压 5–10 ms（需 Chromium + HTTP/3 证书）。
- **多人**：房间已是 `controllers: Map` + per-room 广播，扩到 2–4 台手机只需给每台手机一个物理实例和一台车。
- **AI 对手 / 更多赛道**：`track.js` 的 `generateControlPoints()` 只要换参数（`radius/count` 谐波系数）就是新赛道。

## 8. 开发

```bash
npm run dev            # node --watch
npm test               # 需先启动服务器：TEST_BASE=http://127.0.0.1:8787 npm test
npm run http           # NO_TLS=1，纯 HTTP（手机端只能触摸模式，适合桌面调试）
DEBUG=1 npm start      # 打印每连接的消息数/丢包
```

相关开源参考：`123ChessyMadhav/pocket-gyro-game`（WebSocket + DeviceOrientation 配对范式）、`Tarunika31/Anything-but-a-Game-Controller`（房间/二维码/遥测）、`ihavenoenemies171/PhoneWheel`（模拟赛车方向盘的手感参数）、`Het2239/OpenStear`（私有网段证书方案）。
