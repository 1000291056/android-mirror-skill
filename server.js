#!/usr/bin/env node
'use strict';

// Android 真机投屏。把 scrcpy-server.jar 推到设备上用 app_process 起，
// 服务端自己开 VirtualDisplay + MediaCodec，H.264 裸流经 adb forward 回本机。
// 跟 Android Studio 的 Device Mirroring 一个路子，adb shell 身份就够，不要 root。

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const net = require('net');
const { spawn, execFile } = require('child_process');

const IS_WIN = process.platform === 'win32';
const PORT = Number(process.env.PORT || 8765);
const BITRATE = Number(process.env.BITRATE || 8000000);
const MAX_SIZE = Number(process.env.MAX_SIZE || 720);     // 长边像素
const MAX_FPS = Number(process.env.MAX_FPS || 0);         // 0 = 不限制
const PUBLIC = path.join(__dirname, 'public');

/* ---------- 工具链探测 ---------- */
function isExec(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (IS_WIN) return true;                  // Windows 没有 X_OK
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch (_) { return false; }
}

function fromPath(bin) {
  for (const raw of (process.env.PATH || '').split(path.delimiter)) {
    const dir = raw.replace(/^"+|"+$/g, '');  // Windows PATH 项可能带引号
    if (!dir) continue;
    const p = path.join(dir, bin);
    if (isExec(p)) return p;
  }
  return null;
}

const ADB_BIN = IS_WIN ? 'adb.exe' : 'adb';
const FFMPEG_BIN = IS_WIN ? 'ffmpeg.exe' : 'ffmpeg';

// 顺序：ADB 环境变量 → ANDROID_HOME/SDK_ROOT → 常见 SDK 位置 → PATH → 兜底
function resolveAdb() {
  const explicit = process.env.ADB;
  if (explicit) {
    if (isExec(explicit)) return explicit;
    console.error(`[adb] ADB=${explicit} 不可执行，继续探测`);
  }
  const sdkRoots = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(os.homedir(), 'Library', 'Android', 'sdk'),                  // macOS
    path.join(os.homedir(), 'Android', 'Sdk'),                            // Linux / Windows 旧路径
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Android', 'Sdk'),  // Windows
    '/usr/lib/android-sdk',
    '/opt/android-sdk',
    '/snap/android-sdk/current',
  ].filter(Boolean);
  for (const root of sdkRoots) {
    const p = path.join(root, 'platform-tools', ADB_BIN);
    if (isExec(p)) return p;
  }
  const onPath = fromPath(ADB_BIN);
  if (onPath) return onPath;
  const fallbacks = IS_WIN
    ? ['C:\\platform-tools\\adb.exe', 'C:\\adb\\adb.exe']
    : ['/opt/homebrew/bin/adb', '/usr/local/bin/adb', '/usr/bin/adb', '/snap/bin/adb'];
  for (const p of fallbacks) if (isExec(p)) return p;
  return null;
}

function resolveFfmpeg() {
  const onPath = fromPath(FFMPEG_BIN);
  if (onPath) return onPath;
  const fallbacks = IS_WIN
    ? ['C:\\ffmpeg\\bin\\ffmpeg.exe', 'C:\\ProgramData\\chocolatey\\bin\\ffmpeg.exe']
    : ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg', '/snap/bin/ffmpeg'];
  for (const p of fallbacks) if (isExec(p)) return p;
  return null;
}

const ADB = resolveAdb();
const FFMPEG = resolveFfmpeg();

const INSTALL_HINT = IS_WIN
  ? '未找到 adb：请安装 Android Platform Tools（winget install Google.PlatformTools）并加入 PATH，或设置 ANDROID_HOME / ADB 环境变量'
  : '未找到 adb：请安装 android-platform-tools（macOS: brew install --cask android-platform-tools；Linux: apt install adb），或设置 ANDROID_HOME / ADB 环境变量';
const ADB_HINT = ADB ? '' : INSTALL_HINT;

if (!ADB) {
  console.error(`[fatal] ${INSTALL_HINT}`);
  console.error('[hint] 装好后重启；也可临时指定 ADB=/path/to/adb');
}

const JAR_LOCAL = path.join(__dirname, 'scrcpy-server.jar');
const JAR_REMOTE = '/data/local/tmp/scrcpy-server.jar';
const SERVER_VERSION = '5.0.1';

/* ---------- device meta ---------- */
let meta = { width: 1080, height: 2376, density: 480, model: '', sdk: '' };

function adbOut(args, timeout = 5000) {
  if (!ADB) return Promise.resolve('');
  return new Promise((res) => {
    execFile(ADB, args, { timeout }, (err, stdout) => res(err ? '' : String(stdout).trim()));
  });
}

// Windows 上 proc.kill 只杀 adb.exe 自己，得 taskkill /T 把子进程一起收
function killProc(proc) {
  if (!proc || proc.killed || !proc.pid) return;
  try {
    if (IS_WIN) spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
    else proc.kill('SIGKILL');
  } catch (_) {
    try { proc.kill(); } catch (_) {}
  }
}

async function loadMeta() {
  const [size, density, model, sdk] = await Promise.all([
    adbOut(['shell', 'wm', 'size']),
    adbOut(['shell', 'wm', 'density']),
    adbOut(['shell', 'getprop', 'ro.product.model']),
    adbOut(['shell', 'getprop', 'ro.build.version.sdk']),
  ]);
  const m = /(\d+)\s*x\s*(\d+)/.exec(size);
  if (m) { meta.width = +m[1]; meta.height = +m[2]; }
  const ov = /Override size:\s*(\d+)x(\d+)/.exec(size);
  if (ov) { meta.width = +ov[1]; meta.height = +ov[2]; }
  const d = /(\d+)/.exec(density);
  if (d) meta.density = +d[1];
  meta.model = model;
  meta.sdk = sdk;
}

let deviceOnline = false;
async function pollDevice() {
  const st = await adbOut(['get-state']);
  const online = st === 'device';
  if (online === deviceOnline) return;
  deviceOnline = online;
  console.log(`[dev] ${online ? 'online' : 'offline'}`);
  if (!online) stopSession();
  else { await loadMeta(); if (clients.size) startSession(); }
}
setInterval(pollDevice, 3000);

/* ---------- websocket ---------- */
const clients = new Set();

function wsSend(client, payload, opcode = 0x2) {
  if (client.sock.destroyed || !client.sock.writable) return false;
  const len = payload.length;
  let hdr;
  if (len < 126) { hdr = Buffer.alloc(2); hdr[1] = len; }
  else if (len < 65536) { hdr = Buffer.alloc(4); hdr[1] = 126; hdr.writeUInt16BE(len, 2); }
  else { hdr = Buffer.alloc(10); hdr[1] = 127; hdr.writeBigUInt64BE(BigInt(len), 2); }
  hdr[0] = 0x80 | opcode;
  return client.sock.write(Buffer.concat([hdr, payload]));
}

function wsJSON(obj) {
  const buf = Buffer.from(JSON.stringify(obj));
  for (const c of clients) wsSend(c, buf, 0x1);
}

function wsBinary(buf, isKey) {
  for (const c of clients) {
    if (c.sock.writableLength > 8_000_000) continue;   // 积压太多就丢，保延迟
    if (c.waitKey && !isKey) continue;                 // 等关键帧期间丢掉增量帧
    if (isKey) c.waitKey = false;
    wsSend(c, buf);
  }
}

function onUpgrade(req, sock) {
  if (!isLoopback(req.socket.remoteAddress)) { sock.destroy(); return; }
  const key = req.headers['sec-websocket-key'];
  if (!key) { sock.destroy(); return; }
  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
  );
  sock.setNoDelay(true);

  const client = { sock, buf: Buffer.alloc(0) };
  clients.add(client);
  wsSend(client, Buffer.from(JSON.stringify({ type: 'meta', ...meta, online: deviceOnline })), 0x1);
  if (video.w) wsSend(client, Buffer.from(JSON.stringify({ type: 'video', ...video })), 0x1);
  // 后加入的客户端：补 SPS/PPS 和一个完整 GOP，参考帧链不能断
  if (lastConfig) wsSend(client, lastConfig);
  for (const p of gop) wsSend(client, p);
  client.waitKey = !(gop.length && (gop[0][0] & 1));
  startSession();

  sock.on('data', (d) => handleClientData(client, d));
  const drop = () => { clients.delete(client); if (!clients.size) stopSession(); };
  sock.on('close', drop);
  sock.on('error', drop);
}

function handleClientData(client, d) {
  client.buf = Buffer.concat([client.buf, d]);
  while (client.buf.length >= 2) {
    const b1 = client.buf[1];
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let off = 2;
    if (len === 126) { if (client.buf.length < 4) return; len = client.buf.readUInt16BE(2); off = 4; }
    else if (len === 127) { if (client.buf.length < 10) return; len = Number(client.buf.readBigUInt64BE(2)); off = 10; }
    const need = off + (masked ? 4 : 0) + len;
    if (client.buf.length < need) return;
    let payload = client.buf.subarray(off + (masked ? 4 : 0), need);
    if (masked) {
      const mask = client.buf.subarray(off, off + 4);
      const out = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) out[i] = payload[i] ^ mask[i & 3];
      payload = out;
    }
    client.buf = client.buf.subarray(need);
    try { handleCommand(JSON.parse(payload.toString('utf8'))); } catch (e) { console.log('[cmd] error:', e.message); }
  }
}

/* ---------- scrcpy session ---------- */
const video = { w: 0, h: 0 };
let lastConfig = null;      // 最近一包 SPS/PPS
let gop = [];               // 从最近的关键帧开始缓存，后连入的客户端在这重放
let gopBytes = 0;
const GOP_MAX = 6 * 1024 * 1024;
let session = null;                       // { scid, port, proc, videoSock, ctrlSock }
let restartTimer = null;

const PACKET_FLAG_SESSION = 1n << 63n;
const PACKET_FLAG_CONFIG = 1n << 62n;
const PACKET_FLAG_KEY = 1n << 61n;
const PTS_MASK = (1n << 61n) - 1n;

const ANDROID_KEYS = { back: 4, home: 3, app_switch: 187, enter: 66, del: 67 };

function freePort() {
  return 27183 + Math.floor(Math.random() * 900);
}

async function ensureJar() {
  const localSize = fs.existsSync(JAR_LOCAL) ? fs.statSync(JAR_LOCAL).size : 0;
  if (!localSize) throw new Error(`缺少 ${JAR_LOCAL}`);
  const remoteSize = Number(await adbOut(['shell', `wc -c < ${JAR_REMOTE}`])) || 0;
  if (remoteSize === localSize) return;
  console.log('[jar] push to device ...');
  await new Promise((res, rej) => {
    execFile(ADB, ['push', JAR_LOCAL, JAR_REMOTE], { timeout: 30000 }, (e) => e ? rej(e) : res());
  });
}

function startSession() {
  if (session || !clients.size || !deviceOnline || !ADB) return;
  // scid 要传十六进制：服务端 parseInt 后按 %08x 拼 abstract socket 名，十进制会溢出
  const scidNum = Math.floor(Math.random() * 0x7fffffff) || 1;
  const scidHex = scidNum.toString(16).padStart(8, '0');
  const port = freePort();
  const cur = { scid: scidHex, port, proc: null, videoSock: null, ctrlSock: null, dead: false };
  session = cur;
  console.log(`[scrcpy] start socket=scrcpy_${scidHex} port=${port}`);

  (async () => {
    try {
      await ensureJar();
      if (cur.dead) return;
      await new Promise((res, rej) => {
        execFile(ADB, ['forward', `tcp:${port}`, `localabstract:scrcpy_${scidHex}`], { timeout: 8000 },
          (e) => e ? rej(e) : res());
      });
      if (cur.dead) return;

      const optArgs = [
        `scid=${scidHex}`, 'log_level=info',
        'video=true', 'audio=false', 'control=true',
        'video_codec=h264',
        `max_size=${MAX_SIZE}`, `max_fps=${MAX_FPS}`, `video_bit_rate=${BITRATE}`,
        'tunnel_forward=true',
        'send_device_meta=true', 'send_frame_meta=true', 'send_dummy_byte=true', 'send_stream_meta=true',
        'clipboard_autosync=false', 'power_on=false', 'cleanup=true',
      ];

      // 拆成无空格的 argv，由 adb 自己拼成设备端 shell 命令，省得处理三端引号差异
      const proc = spawn(ADB, [
        'shell', `CLASSPATH=${JAR_REMOTE}`, 'app_process', '/',
        'com.genymobile.scrcpy.Server', SERVER_VERSION, ...optArgs,
      ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      cur.proc = proc;
      proc.stdout.on('data', (d) => {
        const s = String(d).trim();
        if (s) console.log('[srv] ' + s);
      });
      proc.stderr.on('data', (d) => {
        const s = String(d).trim();
        if (s) console.log('[srv] ' + s);
      });
      proc.on('exit', (code) => {
        console.log(`[scrcpy] server exit code=${code}`);
        if (session === cur) { stopSession(); scheduleRestart(); }
      });

      // 服务端按 video -> control 顺序 accept。JVM 起得慢，这期间 adb forward
      // 会先接上本地连接、发现设备侧没人监听再立刻断开，所以要重试到真拿到数据。
      const vs = await openVideo(cur, port);
      if (!vs) { console.log('[scrcpy] video connect failed'); throw new Error('video socket not ready'); }
      if (cur.dead) return;
      const cs = await connectLocal(port, 6000);
      cur.ctrlSock = cs;
      cs.on('data', () => { /* 设备侧消息（剪贴板之类）丢掉 */ });
      cs.on('error', () => {});
      console.log('[scrcpy] control connected');
    } catch (e) {
      console.log('[scrcpy] start failed:', e.message);
      if (session === cur) { stopSession(); scheduleRestart(); }
    }
  })();
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function connectLocal(port, timeout) {
  return new Promise((res, rej) => {
    const s = net.connect(port, '127.0.0.1');
    const t = setTimeout(() => { s.destroy(); rej(new Error('connect timeout')); }, timeout);
    s.once('connect', () => { clearTimeout(t); s.setNoDelay(true); res(s); });
    s.once('error', (e) => { clearTimeout(t); rej(e); });
  });
}

// 连上不代表通了：设备端还没监听时 adb forward 会接一下再断，反复试到出数据为止
async function openVideo(cur, port) {
  if (cur.dead) return null;
  await sleep(800);
  for (let i = 0; i < 20; i++) {
    if (cur.dead) return null;
    let s;
    try { s = await connectLocal(port, 2000); } catch (_) { await sleep(300); continue; }
    cur.gotData = false;
    attachVideo(cur, s);
    const ok = await new Promise((res) => {
      const t = setTimeout(() => res(false), 1800);
      const iv = setInterval(() => {
        if (cur.gotData) { clearInterval(iv); clearTimeout(t); res(true); }
      }, 25);
      s.once('close', () => { clearInterval(iv); clearTimeout(t); res(false); });
      s.once('error', () => { clearInterval(iv); clearTimeout(t); res(false); });
    });
    if (ok) { cur.videoSock = s; return s; }
    try { s.destroy(); } catch (_) {}
    await sleep(250);
  }
  return null;
}

// 流格式：dummy(1) + 设备名(64) + codecId(4) + session meta(12) + [12B 头 + 帧数据]*
function attachVideo(cur, sock) {
  let buf = Buffer.alloc(0);
  let stage = 'dummy';

  sock.on('data', (d) => {
    cur.gotData = true;
    buf = Buffer.concat([buf, d]);

    if (stage === 'dummy') {
      if (buf.length < 1) return;
      buf = buf.subarray(1);
      stage = 'name';
    }
    if (stage === 'name') {
      if (buf.length < 64) return;
      const name = buf.subarray(0, 64).toString('utf8').replace(/\0+$/, '');
      if (name && name !== meta.model) { meta.model = name; wsJSON({ type: 'meta', ...meta, online: true }); }
      buf = buf.subarray(64);
      stage = 'codec';
    }
    if (stage === 'codec') {
      if (buf.length < 4) return;
      const codecId = buf.readUInt32BE(0).toString(16);
      console.log(`[video] codec=0x${codecId}`);
      buf = buf.subarray(4);
      stage = 'session';
    }
    if (stage === 'session') {
      if (buf.length < 12) return;
      const flags = buf.readUInt32BE(0);
      if ((flags & 0x80000000) !== 0) {
        const w = buf.readUInt32BE(4), h = buf.readUInt32BE(8);
        if (w !== video.w || h !== video.h) {
          video.w = w; video.h = h;
          console.log(`[video] size ${w}x${h}`);
          wsJSON({ type: 'video', ...video });
        }
        buf = buf.subarray(12);
        stage = 'packets';
      } else {
        // 没有流元数据时直接进入包循环
        stage = 'packets';
      }
    }
    if (stage === 'packets') {
      while (buf.length >= 12) {
        const ptsFlags = buf.readBigUInt64BE(0);
        const size = buf.readUInt32BE(8);
        if (buf.length < 12 + size) break;
        const payload = buf.subarray(12, 12 + size);
        buf = buf.subarray(12 + size);

        const isConfig = (ptsFlags & PACKET_FLAG_CONFIG) !== 0n;
        const isKey = (ptsFlags & PACKET_FLAG_KEY) !== 0n;
        const isSession = (ptsFlags & PACKET_FLAG_SESSION) !== 0n;
        if (isSession) continue;

        // 转给前端：1 字节标志 + 原始 Annex-B
        const out = Buffer.allocUnsafe(payload.length + 1);
        out[0] = (isConfig ? 2 : 0) | (isKey ? 1 : 0);
        payload.copy(out, 1);
        if (isConfig) {
          lastConfig = out;
        } else {
          if (isKey) { gop = [out]; gopBytes = out.length; }
          else if (gop.length) { gop.push(out); gopBytes += out.length; }
          if (gopBytes > GOP_MAX) { gop = []; gopBytes = 0; }   // 超了就不要了，等下一个关键帧
        }
        wsBinary(out, isKey);
      }
    }
  });

  sock.on('error', () => {});
  sock.on('close', () => {
    if (session === cur && cur.videoSock === sock) { stopSession(); scheduleRestart(); }
  });
  // 背压：浏览器端积压就暂停读设备流，靠 TCP 反压，不丢帧
  const backpressure = setInterval(() => {
    if (session !== cur) return;
    let busy = false;
    for (const c of clients) if (c.sock.writableLength > 4_000_000) busy = true;
    if (busy && !sock.isPaused()) sock.pause();
    else if (!busy && sock.isPaused()) sock.resume();
  }, 60);
  sock.on('close', () => clearInterval(backpressure));
}

function scheduleRestart() {
  if (restartTimer) return;
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (clients.size && deviceOnline) startSession();
  }, 800);
}

function stopSession() {
  const cur = session;
  session = null;
  if (!cur) return;
  cur.dead = true;
  lastConfig = null; gop = []; gopBytes = 0;
  // 先断 socket：scrcpy-server 发现对端关了会自己退，设备上不留进程
  try { cur.videoSock && cur.videoSock.destroy(); } catch (_) {}
  try { cur.ctrlSock && cur.ctrlSock.destroy(); } catch (_) {}
  killProc(cur.proc);
  if (ADB) execFile(ADB, ['forward', '--remove', `tcp:${cur.port}`], () => {});
  console.log('[scrcpy] stopped');
}

/* ---------- 输入注入 ---------- */
function ctl(payload) {
  const s = session && session.ctrlSock;
  if (s && !s.destroyed) s.write(payload);
}

const TOUCH_DOWN = 0, TOUCH_UP = 1, TOUCH_MOVE = 2;
const BUTTON_PRIMARY = 1;

function touch(action, x, y, pressed) {
  const b = Buffer.alloc(32);
  let o = 0;
  b.writeUInt8(2, o); o += 1;                      // TYPE_INJECT_TOUCH_EVENT
  b.writeUInt8(action, o); o += 1;
  b.writeBigInt64BE(1n, o); o += 8;                // pointerId
  b.writeInt32BE(Math.round(x), o); o += 4;
  b.writeInt32BE(Math.round(y), o); o += 4;
  b.writeUInt16BE(video.w, o); o += 2;             // 得用视频尺寸，不是设备分辨率
  b.writeUInt16BE(video.h, o); o += 2;
  b.writeUInt16BE(0xffff, o); o += 2;              // pressure = 1.0
  b.writeInt32BE(action === TOUCH_DOWN ? BUTTON_PRIMARY : 0, o); o += 4;
  b.writeInt32BE(pressed ? BUTTON_PRIMARY : 0, o); o += 4;
  ctl(b);
}

function scroll(x, y, vScroll) {
  // 协议顺序：type(1) + position(12) + hScroll(2) + vScroll(2) + buttons(4)
  const out = Buffer.alloc(21);
  out.writeUInt8(3, 0);
  out.writeInt32BE(Math.round(x), 1);
  out.writeInt32BE(Math.round(y), 5);
  out.writeUInt16BE(video.w, 9);
  out.writeUInt16BE(video.h, 11);
  out.writeInt16BE(0, 13);                                        // hScroll
  out.writeInt16BE(Math.max(-32768, Math.min(32767, Math.round(vScroll * 2048))), 15);
  out.writeInt32BE(0, 17);
  ctl(out);
}

function keycode(code, meta = 0) {
  // type(1) + action(1) + keycode(4) + repeat(4) + metaState(4) = 14
  const b = Buffer.alloc(14);
  b.writeUInt8(0, 0);                              // TYPE_INJECT_KEYCODE
  b.writeUInt8(0, 1);                              // ACTION_DOWN
  b.writeInt32BE(code, 2);
  b.writeInt32BE(0, 6);
  b.writeInt32BE(meta, 10);                        // META_CTRL_ON=0x1000，META_META_ON=0x10000
  ctl(b);
  const up = Buffer.from(b);
  up.writeUInt8(1, 1);                             // ACTION_UP
  ctl(up);
}

let clipSeq = 0;

function setClipboard(text, paste) {
  const data = Buffer.from(text, 'utf8');
  const b = Buffer.alloc(14 + data.length);
  let o = 0;
  b.writeUInt8(9, o); o += 1;                      // TYPE_SET_CLIPBOARD
  b.writeBigInt64BE(BigInt(++clipSeq), o); o += 8; // 必须递增，服务端会丢掉旧的
  b.writeUInt8(paste ? 1 : 0, o); o += 1;
  b.writeUInt32BE(data.length, o); o += 4;
  data.copy(b, o);
  ctl(b);
}

function sendText(text) {
  const s = String(text);
  // INJECT_TEXT 走 KeyCharacterMap，中文这类字符它转不成按键事件，会整段丢掉。
  // 非 ASCII 改用剪贴板 + 粘贴。
  if (/[^\x20-\x7e\n\r\t]/.test(s)) {
    setClipboard(s, true);
    return;
  }
  let chunk = '', bytes = 0;
  const flush = () => {
    if (!chunk) return;
    const data = Buffer.from(chunk, 'utf8');
    const b = Buffer.alloc(5 + data.length);
    b.writeUInt8(1, 0);                            // TYPE_INJECT_TEXT
    b.writeUInt32BE(data.length, 1);
    data.copy(b, 5);
    ctl(b);
    chunk = ''; bytes = 0;
  };
  // 按字符累加到 200 字节再发，避免把多字节字符切断
  for (const ch of s) {
    const n = Buffer.byteLength(ch, 'utf8');
    if (bytes + n > 200) flush();
    chunk += ch; bytes += n;
  }
  flush();
}

async function handleCommand(c) {
  if (!c || typeof c !== 'object') return;
  switch (c.t) {
    case 'tap': {
      touch(TOUCH_DOWN, c.x, c.y, true);
      setTimeout(() => touch(TOUCH_UP, c.x, c.y, false), 40);
      break;
    }
    case 'swipe': {
      const dur = Math.max(60, Math.min(2000, c.dur || 200));
      const steps = Math.max(8, Math.round(dur / 16));
      touch(TOUCH_DOWN, c.x1, c.y1, true);
      for (let i = 1; i <= steps; i++) {
        const k = i / steps;
        setTimeout(() => {
          const x = c.x1 + (c.x2 - c.x1) * k;
          const y = c.y1 + (c.y2 - c.y1) * k;
          if (i === steps) touch(TOUCH_UP, x, y, false);
          else touch(TOUCH_MOVE, x, y, true);
        }, Math.round(dur * k));
      }
      break;
    }
    case 'scroll': scroll(c.x, c.y, c.v || 0); break;
    case 'text': sendText(c.text); break;
    case 'key': {
      const code = ANDROID_KEYS[c.name] || parseInt(c.code, 10) || 4;
      keycode(code, parseInt(c.meta, 10) || 0);
      break;
    }
    case 'back': keycode(ANDROID_KEYS.back); break;
    case 'home': keycode(ANDROID_KEYS.home); break;
    case 'rotate': ctl(Buffer.from([11])); break;    // TYPE_ROTATE_DEVICE
  }
}

/* ---------- 单帧快照（兜底） ---------- */
let frameBusy = false;
function grabFrame(res) {
  if (!ADB) { res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end(ADB_HINT); return; }
  if (frameBusy) { res.writeHead(503); res.end(); return; }
  frameBusy = true;

  // 没 ffmpeg 就让设备自己出 PNG，慢点但能用
  if (!FFMPEG) {
    const p = spawn(ADB, ['exec-out', 'screencap', '-p'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
    const chunks = [];
    p.stdout.on('data', (d) => chunks.push(d));
    p.on('close', () => {
      frameBusy = false;
      const b = Buffer.concat(chunks);
      if (!b.length) { res.writeHead(503); res.end(); return; }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store', 'Content-Length': b.length });
      res.end(b);
    });
    p.on('error', () => { frameBusy = false; res.writeHead(503); res.end(); });
    return;
  }

  const cap = spawn(ADB, ['exec-out', 'screencap'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  const bufs = [];
  let ff = null, done = false, header = Buffer.alloc(0);

  const finish = () => {
    if (done) return;
    done = true; frameBusy = false;
    const b = Buffer.concat(bufs);
    if (!b.length) { res.writeHead(503); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store', 'Content-Length': b.length });
    res.end(b);
  };

  const startFfmpeg = (w, h) => {
    ff = spawn(FFMPEG, ['-hide_banner', '-loglevel', 'error',
      '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${w}x${h}`, '-i', 'pipe:0',
      '-vf', 'scale=540:-2', '-q:v', '6', '-f', 'mjpeg', 'pipe:1'],
      { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    ff.stdout.on('data', (d) => bufs.push(d));
    ff.on('close', finish);
    ff.on('error', finish);
  };

  cap.stdout.on('data', (chunk) => {
    if (!ff) {
      header = Buffer.concat([header, chunk]);
      if (header.length < 12) return;
      const w = header.readUInt32LE(0) || meta.width;
      const h = header.readUInt32LE(4) || meta.height;
      startFfmpeg(w, h);
      chunk = header.subarray(12);
      if (!chunk.length) return;
    }
    if (ff && ff.stdin.writable) ff.stdin.write(chunk);
  });
  cap.on('close', () => { if (ff) ff.stdin.end(); else finish(); });
  cap.on('error', finish);
}

/* ---------- static ---------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.png': 'image/png' };

// 双栈监听，但要挡住非本机访问：面板 webview 可能把 localhost 解析成 ::1
function isLoopback(addr) {
  if (!addr) return false;
  const a = String(addr).replace(/^::ffff:/, '');
  return a === '127.0.0.1' || a === '::1';
}

const server = http.createServer((req, res) => {
  if (!isLoopback(req.socket.remoteAddress)) { res.writeHead(403); return res.end('forbidden'); }
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/frame.png' || url.pathname === '/frame.jpg') return grabFrame(res);
  if (url.pathname === '/api/meta') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({
      ...meta, video, enc: video.w ? `${video.w}x${video.h}` : '',
      online: deviceOnline, clients: clients.size, streaming: !!session,
      platform: process.platform, adb: ADB || null, ffmpeg: FFMPEG || null, hint: ADB_HINT,
    }));
  }
  const rel = url.pathname === '/' ? '/index.html' : url.pathname;
  const file = path.join(PUBLIC, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  fs.readFile(file, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    res.end(data);
  });
});

server.on('upgrade', (req, sock) => onUpgrade(req, sock));

pollDevice().then(() => loadMeta()).then(() => {
  server.listen(PORT, () => {
    console.log(`[android-mirror] http://localhost:${PORT}  ${meta.model} ${meta.width}x${meta.height} max=${MAX_SIZE}`);
    console.log(`[env] platform=${process.platform} adb=${ADB || '(未找到)'} ffmpeg=${FFMPEG || '(未找到，快照降级为 PNG)'}`);
    if (ADB && !deviceOnline) console.log('[env] 设备未连接：插好 USB 并允许调试授权后会自动连接');
  });
});

process.on('uncaughtException', (e) => console.log('[fatal]', e.message));
process.on('unhandledRejection', (e) => console.log('[reject]', e && e.message));

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => { stopSession(); process.exit(0); });
}
