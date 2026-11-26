---
name: android-mirror-skill
description: 在 WorkBuddy 内置浏览器面板里实时投屏并操控 Android 真机。当用户要求"看手机屏幕""投屏""真机预览""在 WorkBuddy 里显示手机""像模拟器一样看设备"，或需要在改完 UI 代码后直接观察真机效果、点击/滑动/输入文本验证时使用。取流方案与 Android Studio 的 Device Mirroring 同源（scrcpy-server.jar + app_process），不需要 root。
version: 1.0.0
author: ffw
license: MIT
metadata:
  tags: [android, mirror, scrcpy, adb, screen, device]
---

# Android 真机实时投屏

在 WorkBuddy 面板里开一个实时窗口，显示 USB 连接的 Android 真机画面，并支持鼠标点击、滑动、滚轮、文本输入反控设备。

## 实现原理（与 Android Studio 同源）

1. 把内置的 `scrcpy-server.jar` 推到 `/data/local/tmp/`，用 `app_process` 启动。这一步以 adb 的 **shell 用户**身份运行，**不需要 root**，也不在手机上安装任何 App。
2. 服务端自己创建 `VirtualDisplay` 接 `MediaCodec` 硬件编码出 H.264 裸流，通过 `adb forward tcp:PORT localabstract:scrcpy_<scid>` 回传。
3. 本机 Node 进程解析 scrcpy 私有帧协议（12 字节头 + 帧数据、配置包 / 关键帧标志），转成 `1 字节标志 + Annex-B` 推给浏览器。
4. 浏览器用 WebCodecs `VideoDecoder` 硬解（AVCC + description），canvas 渲染。
5. 输入走同一条 TCP 的控制通道，序列化为 scrcpy ControlMessage，由服务端用 `InputManager.injectInputEvent` 注入。

相比 `screenrecord`：没有 180 秒上限，静止画面不会冻结，输入也不用每次 fork 一个 `adb shell input`。

## 前置条件

- **Node.js 18+**，无第三方依赖（只用内置 `http` / `child_process` / `net`）
- **`adb`**：服务**不写死任何本机路径**，启动时按平台自动探测（见下节）。找不到会在日志和面板上直接给出安装指引。
- **设备**：USB 连接且 `adb devices` 显示 `device`，已授权调试；Android 5.0 及以上。
- **`ffmpeg`**（可选）：仅 `/frame.jpg` 快照兜底用。同样自动探测；缺失时自动退回设备端 `screencap -p` 出 PNG，功能不中断，只是慢一些。

### 支持平台

macOS / Linux / Windows 三端同一份代码，差异只在工具链位置和进程回收方式，都已处理：

| 平台 | adb 常见位置 | 进程回收 |
|---|---|---|
| macOS | `~/Library/Android/sdk/platform-tools/adb`、`/opt/homebrew/bin/adb` | `SIGKILL` |
| Linux | `~/Android/Sdk/platform-tools/adb`、`/usr/lib/android-sdk/...`、`/snap/bin/adb` | `SIGKILL` |
| Windows | `%LOCALAPPDATA%\Android\Sdk\platform-tools\adb.exe`、`C:\platform-tools\adb.exe` | `taskkill /T /F`（连子进程一起收） |

远程命令一律拆成**无空格的多个 argv** 交给 adb（由 adb 用空格拼成一条设备端 shell 命令），避免 Windows `cmd` 与 POSIX 引号规则不一致导致的启动失败。

### adb 自动探测顺序

1. 环境变量 `ADB`（显式指定完整路径，优先级最高；指向不可执行文件时会告警并继续探测）
2. `ANDROID_HOME` / `ANDROID_SDK_ROOT` + `/platform-tools/adb`
3. 各平台常见 SDK 位置：`~/Library/Android/sdk`、`~/Android/Sdk`、`%LOCALAPPDATA%\Android\Sdk`、`/usr/lib/android-sdk`、`/opt/android-sdk`、`/snap/android-sdk/current`
4. `PATH` 上的 `adb` / `adb.exe`
5. 兜底：`/opt/homebrew/bin`、`/usr/local/bin`、`/usr/bin`、`/snap/bin`、`C:\platform-tools`

都找不到时，**不要猜路径**，按下述方式引导用户安装或指定：

```bash
# macOS
brew install --cask android-platform-tools
# Linux
sudo apt install adb        # 或 dnf install android-tools
# Windows
winget install Google.PlatformTools

# 通用：装过 Android Studio 的话直接指向 SDK
export ANDROID_HOME="$HOME/Library/Android/sdk"     # Windows: set ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk
# 或临时指定
ADB=/path/to/adb node server.js     # Windows: set ADB=C:\path\adb.exe && node server.js
```

实测位置可随时用 `curl -s http://localhost:8765/api/meta` 查看：`adb` / `ffmpeg` 字段是本次解析到的路径，`platform` 是运行平台，`hint` 是未找到时的提示文案。

## 启动

进入 skill 目录后执行 `node server.js`：

```bash
cd android-mirror-skill
node server.js          # macOS / Linux / Windows 命令一致
```

服务是常驻进程，要在后台运行（挂到终端里会随会话结束被回收）。启动后用浏览器打开 `http://localhost:8765`；在 WorkBuddy 会话里优先用内置浏览器面板打开，画面会嵌在对话旁边而不是弹到外部浏览器。

首次启动会把 `scrcpy-server.jar`（717KB，已随 skill 打包）推到设备，约 1 秒；之后按文件大小校验，不会重复推送。

环境变量：`PORT`（默认 8765）、`ADB`、`MAX_SIZE`（长边像素，默认 720）、`BITRATE`（默认 8M）、`MAX_FPS`（默认 0 不限）。Windows 下用 `set VAR=value` 或 PowerShell 的 `$env:VAR="value"`。

## 操作

| 动作 | 效果 |
|---|---|
| 单击画面 | 触摸 DOWN/UP |
| 按住拖动 | 触摸滑动（按拖动时长插值 MOVE） |
| 滚轮 | 滚动事件 |
| 直接敲键盘 | 打字直通：ASCII 走 `INJECT_TEXT`，回车/退格/方向键走 keycode，Ctrl/Cmd+A/C/V/X/Z 带 metaState；中文输入法在本机组字，上屏后才送到手机 |
| Ctrl/Cmd+V 粘贴 | 把本机剪贴板文本送进手机 |
| 底部输入框回车 | 同上，适合一次贴长段文字 |
| ← / ⌂ 按钮 | 返回键 / Home 键 |
| ⟳ 按钮 | 真正旋转设备（`TYPE_ROTATE_DEVICE`），不是显示层旋转 |

中文输入需要在设备上有已聚焦的输入框；服务端检测到非 ASCII 字符时改走「写设备剪贴板 + 粘贴」，因为 `INJECT_TEXT` 依赖 `KeyCharacterMap`，CJK 字符转换不出按键事件会被整段丢弃。副作用是手机剪贴板会被覆盖。

## 已知行为与限制

- **静止画面约 10fps**：编码器设了 `KEY_REPEAT_PREVIOUS_FRAME_AFTER=100ms`，画面不动时重复上一帧，所以帧率不会归零，只是维持在 ~10fps；有变化时升到 30–60fps。
- **后加入的客户端**：服务端缓存「最近一个关键帧起的整个 GOP」，新连接补齐后即可解码，不会黑屏等 IDR。
- **DRM / 支付类界面**会录成黑屏（Secure flag，任何投屏方案都绕不过）。
- **坐标一律用视频像素**：点击位置先按 canvas 归一化，再乘视频尺寸（如 326×720），由服务端映射回设备像素；不要用设备分辨率，否则 scrcpy 会丢弃事件。
- **编码尺寸固定**：设备旋转时 scrcpy 会重启采集，服务端收到新的 session meta 后前端重建解码器。
- **延迟**：本地 USB 下约 50–150ms。

## 排障

- 面板提示「未找到 adb」→ 按上面「adb 自动探测顺序」安装或指定路径，无需改代码；`/api/meta` 的 `adb` 字段显示当前实际使用的路径。
- 画面显示「设备已断开」→ 设备掉线或未授权，检查 USB / 调试授权弹窗；服务每 3 秒探测，恢复后自动重建会话。
- Windows 上 `adb devices` 出现在 `unauthorized` → 在手机上确认调试授权，必要时 `adb kill-server && adb start-server`。
- Windows 上端口被占 / 旧进程残留 → `netstat -ano | findstr 8765` 找 PID 后 `taskkill /PID <pid> /F`（服务本身用 `taskkill /T /F` 收子进程）。
- 日志出现 `video connect failed` → 服务端 jar 起不来。查 `adb shell "CLASSPATH=/data/local/tmp/scrcpy-server.jar app_process / com.genymobile.scrcpy.Server 5.0.1"` 的输出，常见原因是 scid 用了十进制（必须十六进制）。
- 画面卡住但状态是 `configured` → 参考帧断裂，前端会等下一个关键帧自动恢复；日志里 `[scrcpy] stopped` 循环说明会话反复重启。
- 端口占用（macOS / Linux）→ `lsof -ti:8765 | xargs kill` 后重启。

## 许可

本仓库的 `server.js`、`public/index.html` 等自研部分采用 MIT，见 `LICENSE`。

随包分发的 `scrcpy-server.jar` 来自 [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy)，Apache License 2.0，构建自上游 commit `dc8a55a`；其构建元数据保留在 jar 内 `META-INF/version-control-info.textproto`。再分发时请保留该文件与本节说明。
