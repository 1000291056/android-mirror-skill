# android-mirror-skill

在浏览器里实时看、实时操作 USB 连接的 Android 真机。**不需要 root，不用在手机上装任何 App**。

打开一个网页就是你的手机屏幕：点击、滑动、滚轮、键盘打字都能反控设备，延迟约 50–150ms。

- **和 Android Studio 的 Device Mirroring 同源**：`scrcpy-server.jar` + `app_process`，以 adb 的 shell 用户身份跑
- **真实时**：设备端 `VirtualDisplay` + `MediaCodec` 硬编 H.264，浏览器 WebCodecs 硬解，不是截图轮询
- **零依赖**：一个 Node 进程，不用 `npm install`
- **三端通用**：macOS / Linux / Windows 同一份代码，`adb` 和 `ffmpeg` 全部自动探测
- **可反控**：触摸、滑动、滚动、按键、中英文输入

## 环境要求

| 项目 | 要求 |
|---|---|
| Node.js | 18 或更高 |
| adb | 任意版本，能 `adb devices` 看到设备即可 |
| 设备 | Android 5.0+，已开启「USB 调试」并授权 |
| 浏览器 | Chrome / Edge 94+（依赖 WebCodecs）。Safari 未做适配验证 |

没装 adb？

```bash
brew install --cask android-platform-tools     # macOS
sudo apt install adb                           # Debian / Ubuntu
sudo dnf install android-tools                 # Fedora
winget install Google.PlatformTools            # Windows
```

装过 Android Studio 的话不用另装，服务会自动找到 SDK 里的 adb。

## 快速开始

```bash
git clone https://github.com/1000291056/android-mirror-skill.git
cd android-mirror-skill
node server.js
```

然后用浏览器打开 <http://localhost:8765>（Chrome / Edge，或者 WorkBuddy 的内置浏览器面板）。

首次启动会把 `scrcpy-server.jar`（717KB，已随仓库附带）推到设备的 `/data/local/tmp/`，约 1 秒；之后按大小校验，不会重复推送。拔插数据线或重新授权后，服务会在 3 秒内自动重连，页面不用刷新。

## 在 WorkBuddy 里用

把仓库地址直接发给 WorkBuddy 就行，不用自己 clone：

```
https://github.com/1000291056/android-mirror-skill
```

说一句「把这个仓库装成 skill」，它会克隆到 `~/.workbuddy/skills/android-mirror-skill/` 并启用。之后说「投屏」就会触发这个 skill，启动服务、并用**内置浏览器面板**把画面嵌在对话旁边打开 —— 不用切到外部浏览器。

手动装也可以，clone 到上面那个目录，效果一样。

注意面板里是内嵌 webview，`localhost` 可能被解析成 IPv6 的 `::1`；服务已做双栈监听，两种地址都能连。

## 操作

| 动作 | 效果 |
|---|---|
| 单击画面 | 触摸点按 |
| 按住拖动 | 滑动（按拖动时长插值中间点） |
| 滚轮 | 滚动 |
| 直接敲键盘 | 文字实时进入手机；回车 / 退格 / Tab / Esc / 方向键走按键事件 |
| Ctrl/Cmd + A/C/V/X/Z | 全选 / 复制 / 粘贴 / 剪切 / 撤销 |
| 底部输入框 + 回车 | 一次送一整段文字，适合贴长文本 |
| ← / ⌂ | 返回键 / Home 键 |
| ⟳ | 真正旋转设备屏幕（不是显示层旋转） |

**中文输入**：在电脑输入法里正常打字、选词，候选词上屏后才整段送进手机，拼音过程不会漏到设备上。这是通过「写设备剪贴板 + 粘贴」实现的，所以**手机剪贴板会被覆盖**。

## 配置

用环境变量调整，全部可选：

| 变量 | 默认值 | 说明 |
|---|---|---|
| `PORT` | `8765` | HTTP 服务端口 |
| `ADB` | 自动探测 | 指定 adb 完整路径 |
| `MAX_SIZE` | `720` | 视频长边像素，调低更流畅 |
| `BITRATE` | `8M` | 编码码率 |
| `MAX_FPS` | `0` | 帧率上限，0 为不限 |

```bash
PORT=9000 MAX_SIZE=1080 BITRATE=16M node server.js      # macOS / Linux
set PORT=9000 && node server.js                          # Windows cmd
$env:PORT=9000; node server.js                           # Windows PowerShell
```

运行时状态可以随时查：`curl -s http://localhost:8765/api/meta`，`adb` / `ffmpeg` 字段是本次实际解析到的路径。

## 它是怎么工作的

1. 把 `scrcpy-server.jar` 推到设备，用 `app_process` 启动，运行身份是 adb 的 shell 用户 —— 所以不需要 root，也没有安装 App。
2. 设备端创建 `VirtualDisplay`，接 `MediaCodec` 硬件编码出 H.264 裸流。
3. 通过 `adb forward tcp:8765 localabstract:scrcpy_<scid>` 回传到本机。
4. Node 解析 scrcpy 私有帧协议（12 字节帧头 + 配置包 / 关键帧标志），转成 Annex-B 推给浏览器。
5. 浏览器用 WebCodecs 解码，canvas 渲染；输入沿同一条 TCP 的控制通道回传，由 `InputManager.injectInputEvent` 注入。

比 `adb shell screenrecord` 好在三点：没有 180 秒录制上限、静止画面不会冻结、输入不需要每次 fork 一个 `adb shell input`。

## 常见问题

**画面全黑** —— 支付、密码、DRM 保护类界面会录成黑屏（Secure flag），任何投屏方案都绕不过。普通界面黑屏请检查是否锁屏。

**画面卡住不动，但状态显示在线** —— 参考帧断裂，前端会自动等下一个关键帧恢复。如果一直不动，刷新页面；仍不行就看服务端日志有没有 `[scrcpy] stopped` 循环。

**「未找到 adb」** —— 按上面的方式装好，或者用 `ADB=/path/to/adb node server.js` 临时指定。不需要改代码。

**能看不能点** —— 确认点的是画面本身（不是页面空白处）。点击坐标按视频像素映射回设备，设备旋转后会自动重建解码器，不需要刷新。

**中文进不去或出现一串拼音** —— 只有在手机上已聚焦输入框时才能输入；如果出现拼音字母，说明当时输入法组字被打断，清空重打即可，并在输入法里正常选词上屏。

**端口被占用** —— macOS / Linux: `lsof -ti:8765 | xargs kill`；Windows: `netstat -ano | findstr 8765` 找到 PID 后 `taskkill /PID <pid> /F`。

**静止时只有 10fps** —— 这是刻意的：编码器每 100ms 重复上一帧，保证画面不冻结。有变化时会升到 30–60fps。

## 已知限制

- **只能用单台设备**：服务判断在线用的是 `adb get-state`，同时连两台会报 `more than one device`，需要只插一台
- 服务只监听本机回环地址，并做了 loopback 白名单，不对外网开放
- 中文输入依赖设备侧已聚焦输入框，且会覆盖手机剪贴板
- iOS 和 HarmonyOS NEXT 不在支持范围（协议不同，需另做传输层）

## 许可

`server.js`、`public/index.html` 等自研部分采用 MIT，见 [LICENSE](LICENSE)。

随仓库分发的 `scrcpy-server.jar` 来自 [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy)，Apache License 2.0，构建自上游 commit `dc8a55a`。再分发时请保留 jar 内 `META-INF/version-control-info.textproto` 与本节说明。
