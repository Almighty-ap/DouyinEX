# <div align="center">DouyinEX · 抖音直播间增强</div>

<p align="center">
  抖音网页直播间增强油猴脚本。<br />
  补齐画质、播放控制、弹幕治理、公屏互动和页面净化功能。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Tampermonkey-✔-499C3B?style=for-the-badge&logo=tampermonkey&logoColor=white" />
  <img src="https://img.shields.io/badge/version-0.2.2-fe2c55?style=for-the-badge" />
  <img src="https://img.shields.io/badge/UserScript-ES2020-fe2c55?style=for-the-badge" />
  <img src="https://img.shields.io/badge/抖音直播-live.douyin.com_%7C_www.douyin.com-000000?style=for-the-badge&logo=tiktok&logoColor=white" />
  <img src="https://img.shields.io/badge/License-MIT-2ea44f?style=for-the-badge" />
</p>

<p align="center">
  <img src="https://img.shields.io/github/stars/Almighty-ap/DouyinEX?style=flat-square" />
  <img src="https://img.shields.io/github/issues/Almighty-ap/DouyinEX?style=flat-square" />
  <img src="https://img.shields.io/github/last-commit/Almighty-ap/DouyinEX?style=flat-square" />
  <img src="https://img.shields.io/github/repo-size/Almighty-ap/DouyinEX?style=flat-square" />
</p>

<p align="center">
  <a href="#安装">安装</a> ·
  <a href="#功能一览">功能一览</a> ·
  <a href="#使用说明">使用说明</a> ·
  <a href="#快捷键">快捷键</a> ·
  <a href="#开发与构建">开发与构建</a> ·
  <a href="#已知限制">已知限制</a>
</p>

---

## 项目简介

DouyinEX 参考了斗鱼增强脚本 [**DouyuEx**](https://github.com/qianjiachun/douyuEx) 的模块划分和交互思路，用在抖音网页直播间（支持 `live.douyin.com` 和 `www.douyin.com` 内嵌直播浮层，非直播页面不拦截热键、不轮询）。

v0.2.0 重构了底层架构：使用 `src/core/` 模块注册表（支持 `replaces` 机制替代旧模块）、v2 分片存储、房间生命周期管理（`AbortController` + `roomEpoch`），以及挂载在 Open Shadow DOM 中的 5-Tab 设置面板（支持全屏 Top Layer 显示，不污染页面样式）。

---

## 安装

1. 浏览器安装 [Tampermonkey](https://www.tampermonkey.net/)（Violentmonkey 也可）。
2. 点击安装：

   **[安装 DouyinEX](https://raw.githubusercontent.com/Almighty-ap/DouyinEX/main/dist/douyinex.user.js)**

   备用地址（jsDelivr CDN）：

   ```text
   https://cdn.jsdelivr.net/gh/Almighty-ap/DouyinEX@main/dist/douyinex.user.js
   ```

3. 打开任意抖音直播间（`https://live.douyin.com/<房间号>` 或 `www.douyin.com` 内嵌直播浮层），右下角出现悬浮球即安装成功。

脚本头部带 `@updateURL` / `@downloadURL`，指向 `main` 分支构建产物，可在 Tampermonkey 中直接检查更新。

**运行环境**：Chrome / Edge / Firefox + Tampermonkey 或 Violentmonkey。脚本依赖 `unsafeWindow`，不支持 Safari 等缺少该能力的环境。

---

## 功能一览

设置面板按 5 个页签分组，与 `src/core/registry.js` 的 `PANEL_TABS` 一一对应：

### 1. 播放与画面（`player`）

- **播放器快捷工具栏**：在播放器控制栏注入 DouyinEX 图标，悬停或点击快速调用各模块功能。
- **全屏与布局**：支持进房自动网页全屏 / 自动完全全屏（互斥；无用户手势时先进入软全屏，首次点击或按键自动升级为真全屏，带 8 秒看门狗）、全屏自动折叠评论区、隐藏底部礼物栏。
- **播放控制**：播放器内滚轮调音量（拦截上下切房，向上滚可自动取消静音）、倍速控制（0.5x–2.0x）、直播缓冲 ±3s 回看（保留 0.3s 尾部余量）、调节时显示中央胶囊 OSD。
- **画面与滤镜**：缩放（1.0x–5.0x）、平移、镜像、顺时针旋转 90°、亮度/对比度/饱和度/色相及滤镜预设，默认保护竖屏比例。
- **同步时间与延迟监控**：控制栏刷新按钮旁增加同步按钮；在 MSE 缓冲流下，延迟 > 3.0s 可自动以 1.25× 追帧，降至 < 1.0s 恢复 1.0×。
- **音量增强与均衡器**：基于 Web Audio API，音量增益 100%–400%（最高 +12.0 dB），带防削波压限器和 EQ 预设。
- **截图与短视频录制**：按直播源原画分辨率截图（可选写入剪贴板或下载）、原生 `MediaRecorder` 录制 WebM 短视频；默认启用 `preserveDrawingBuffer` 以兼容 H.265 WASM 画布。
- **简洁模式与净化**：隐藏礼物特效、送礼栏与充值入口、氛围动效、PK 进度条、小黄车、小时榜、未读红点等；可选关闭被动登录引导浮窗；开启自动抢福袋时保留福袋入口。

### 2. 流与画质（`stream`）

- **画质控制与偏好**：进房自动切最高或偏好画质，跳过「登录即享」档位；目标档位不可用时降级匹配；手动切换会更新偏好并写入 `webcast_local_quality`。
- **直播流与外置播放**：从页面数据中解析 FLV / HLS 直播流地址并按档位复制，方便粘贴到 PotPlayer、VLC、OBS 等播放器；SPA 切房后自动重新解析。
- **纯音频听播**：切换纯音频 / 省电隐画面模式。

### 3. 弹幕与公屏（`danmaku`）

- **画面悬浮弹幕**：接管抖音原生 `canvas` 渲染，用 DOM 复刻悬浮弹幕（保留轨道与颜色），失败时自动回退原生 `canvas`。外观默认跟随抖音自带「弹幕设置」面板（不透明度、显示区域、字号、移动速度），也可由「弹幕样式」模块覆盖。
- **弹幕与公屏屏蔽**：支持关键词（一行一条，支持 `/正则/`）、用户等级下限、10 秒内重复弹幕去重、进场消息（「xxx 来了」）过滤。
- **公屏悬浮操作条与黑名单**：Shadow DOM 单实例悬浮操作条，支持 `+1`（800ms 冷却）、收藏、`@回复`、复制、屏蔽、拉黑（支持「当前房间」和「全局」两种作用域）；悬停时可暂停公屏自动滚底，滚轮仍可上下翻看。
- **公屏深度净化**：隐藏财富等级/粉丝团/房管等前缀图标（保留正文表情）、顶部观众榜与活动横幅、底部独立进场飘条、点赞/分享/关注等系统提示行；高流速直播间可切换占位隐藏以减少列表抖动。
- **弹幕样式与去炫彩底框**：去掉悬浮弹幕和右侧公屏的炫彩/渐变气泡底框，或自定义覆盖原生悬浮弹幕外观。
- **重复弹幕聚合（×N）**：合并相似弹幕并显示计数，忽略大小写、全半角、空格与标点差异，字号按对数曲线增长且上限 40px。

### 4. 互动与场控（`interact`）

- **弹幕收藏**：悬停画面弹幕或公屏条目即可收藏；默认折叠显示条数，支持搜索、手动添加、填充到发送框、单条删除和清空。
- **发送历史（`↑` / `↓`）**：右侧聊天输入框为空时按 `↑` 往前翻、`↓` 往回翻自己发过的弹幕（只填不发），长按约 150ms 一步，本地保留最近 50 条。
- **多预设循环发送**：支持多套预设文本，顺序或随机发送，可设置间隔抖动和总时长（需登录）。
- **弹幕小尾巴**：发送弹幕时自动拼接前缀或后缀（按 50 字码点截断）；默认仅对手动发送生效，`+1` 跟发和福袋口令始终跳过。
- **自动抢免费福袋（默认关闭）**：检测左上角福袋并解析参与条件，支持口令/无门槛/老粉粉丝团/看播时长达标，跳过付费与粉丝团门槛；可单独勾选是否允许自动关注主播。

### 5. 系统与配置（`system`）

- **设置面板与悬浮球**：悬浮球可拖拽并记住位置，支持点击右上角关闭按钮隐藏（点击播放器底栏 DouyinEX 图标重新显示），进入全屏时自动隐藏。
- **全局快捷键**：集中管理所有快捷键，支持重新录制、冲突检测和恢复默认。
- **禁止下播自动跳房**：检测到下播跳房倒计时浮层时自动点击取消。
- **P2P 与 WebRTC 防护**：在启动早期拦截 `RTCPeerConnection`（默认关闭；目前网页端实测未发现 PCDN / WebRTC P2P 上传特征，仅作预防性开关，变更后建议刷新页面）。
- **防卡顿后台保活**：防止切标签后台降帧或自动暂停；识别挂机暂停提示并自动续播，跳过登录/充值按钮。
- **配置备份与重置**：导入/导出配置 JSON 备份，支持重置参数时保留弹幕收藏与发言历史，并显示当前版本信息。

---

## 使用说明

### 打开设置面板

- 点击直播间右下角悬浮球（拖拽可移动位置；点击右上角关闭按钮可隐藏，点击播放器底栏 DouyinEX 图标重新显示）。
- 按 `Alt+P`（可在任意直播间或非房间页打开/关闭）。
- 点击浏览器 Tampermonkey 图标 →「打开/关闭设置面板」。

所有设置即时生效并保存在本地（`GM_setValue`，无 GM 环境时回落 `localStorage`）。

### 油猴脚本菜单

Tampermonkey 菜单里提供 3 个快捷项：

- **打开/关闭设置面板**
- **导出配置备份**
- **前往 GitHub Releases 检查更新**

---

## 快捷键

内置快捷键默认使用 `Alt+*`，避开抖音原生单键（如 `Space`、`H`、`Y`、`B`、`M`、方向键）。全部可在「系统与配置 → 全局快捷键」中修改（录制时 `Esc` 取消，`Backspace` 清除禁用）：

| 默认快捷键 | 作用 | 作用域 |
|---|---|---|
| `Alt+P` | 打开 / 关闭设置面板 | 全局 |
| `Alt+W` | 切换网页全屏 | 直播间 |
| `Alt+F` | 切换完全全屏 | 直播间 |
| `Alt+Q` | 立即切最高 / 偏好画质 | 直播间 |
| `Alt+R` | 同步直播流时间 | 直播间 |
| `Alt+M` | 静音 / 取消静音 | 直播间 |
| `Alt+D` | 切换简洁模式 | 直播间 |
| `Alt+S` | 原画截图 | 直播间 |
| `Alt+←` | 直播缓冲后退（默认 3 秒） | 直播间 |
| `Alt+→` | 直播缓冲前进（默认 3 秒） | 直播间 |

---

## 项目结构

```text
DouyinEX/
├── build.js                 # esbuild 打包，自动发现模块并拼接 UserScript 头部
├── package.json
├── src/
│   ├── header.txt           # UserScript 元数据（@name / @match / @updateURL / @icon 等）
│   ├── main.js              # 双阶段入口：document-start earlyHooks + DOM 就绪启动
│   ├── core/                # 内核：模块注册表、v2 分片存储、路由、生命周期、热键、事件总线、桥接层
│   ├── common/              # 环境适配、DOM 工具、设置适配
│   ├── lib/                 # 纯函数逻辑：流解析、过滤、弹幕轨道/合并/尾缀、音频增益、截帧、画面变换、备份等
│   └── packages/            # 功能模块目录（Panel、PlaybackControl、VideoVisual、AudioBoost、CameraCapture、ChatOverlayBar 等）
├── tests/                   # node:test 单元测试（24 个测试文件）
└── dist/douyinex.user.js    # 构建产物（安装使用的文件）
```

模块声明在各自的 `src/packages/<Name>/module.js` 中，由 `build.js` 通过 `virtual:dyex-modules` 自动收集；新模块可通过 `replaces: ["旧模块id"]` 替换旧实现，同时保留旧配置键不丢失。

---

## 开发与构建

需要 Node.js 18+。

```bash
npm install
npm run build
```

构建产物输出到 `dist/douyinex.user.js`，版本号读取自 `package.json`。本地调试可直接拖入 Tampermonkey 或选择「从文件安装」。

### 单元测试

运行全部测试：

```bash
npm test
```

或运行单个测试文件：

```bash
node --test tests/filter.test.js
node --test tests/core-registry.test.js
```

---

## 已知限制

- **WebCodecs `MediaStream` 限制**：抖音网页端默认使用 WebCodecs FLV Worker 输出 `MediaStream` 时，Chromium 不支持修改 `playbackRate` 且 `video.buffered` 为空；倍速与 ±3s 回看会自动回退到 `1.0x` 并提示当前为实时流，自动追帧也仅在 MSE 缓冲流生效。
- **依赖页面结构**：弹幕接管、画质切换、简洁模式和自动福袋依赖抖音页面组件结构与属性。抖音前端改版可能导致部分功能失效，需要跟进适配。
- **数据仅存本地**：设置、收藏、黑名单和发送历史保存在本地油猴存储（无 GM 环境回落 `localStorage`），不随账号同步，清缓存或换浏览器会丢失。
- **发送类功能需要登录**：未登录或输入框不可用时，`+1`、循环发送和收藏发送会提示失败。完全全屏下评论区被隐藏时，`+1` 会尝试走播放器底部自带输入条发送。
- **浏览器 `Ctrl+F` 的范围**：抖音右侧聊天列表是虚拟列表，DOM 中只保留可视窗口附近约 15 条消息，更早的消息需要往上滚动加载后才能选中或查找。
- **接管失败自动回退**：关闭「接管悬浮弹幕」或包装插件失败时，画面弹幕回到原生 `canvas`，此时屏蔽、`+1`、收藏等仅作用于右侧公屏。
- **发送历史误差**：发消息被平台风控/限流拦截时，抖音同样会清空输入框，这类未实际发出的内容也可能被记入历史。
- 脚本不修改、不代理抖音接口请求，只处理页面自身已加载的数据。

---

## 更新日志

### v0.2.2（2026-12-27）

- 悬浮球右上角新增关闭按钮：点击后隐藏悬浮球并持久化记住状态（刷新页面、切房或进退全屏均不自动弹出），点击播放器底栏 DouyinEX 图标可重新显示。
- 加固悬浮球拖拽释放处理，监听 `window` 级释放/失焦与 `lostpointercapture`，避免拖拽移出窗口或失去指针捕获时残留拖拽态。

### v0.2.1（2026-12-22）

- 修复主播开启 PK / 连线时直播画面反复缩放抖动（类似横竖屏比例来回切换）的问题：为 `core/player.js` 与 `VideoVisual` 补齐按元素维度的行内样式归属追踪（`transform` / `transformOrigin` / `filter` / `clipPath`），默认空闲状态下不再覆写抖音播放器自身的 PK 缩放变换。
- 优化 `VideoVisual` 对播放器容器的 DOM 变化监听，仅在媒体节点（`<video>` / `<canvas>`）增删或挂载容器变化时同步，避免弹幕与 PK 浮层高频刷新引发无效重算。
- 优化 `getVideo()` 多视频节点选择策略，过滤背景/隐藏视频并优先匹配可见活跃主画面。

### v0.2.0（2026-12-20）

- 重构内核 `src/core/`：引入模块注册表与 `replaces` 机制、v2 分片存储、`live.douyin.com` + `www.douyin.com` 双域名路由、房间生命周期管理、`earlyHooks`、Shadow DOM 安全热键与事件总线。
- 升级为 5-Tab Open Shadow DOM 设置面板，支持全屏 Top Layer 挂载，并新增播放器快捷工具栏。
- 新增与升级画面与滤镜、倍速与 ±3s 回看、中央胶囊 OSD、音量增强与 EQ、截图与短视频录制、纯音频听播、画质偏好记忆、延迟同步与追帧、公屏悬浮操作条与双作用域黑名单、公屏深度净化、弹幕样式与去炫彩底框、重复弹幕聚合、弹幕小尾巴、多预设循环发送、防卡顿保活、P2P/WebRTC 防护、禁下播跳房、全局快捷键与配置备份导入导出。
- 自动抢免费福袋重构并改为默认关闭，修复与简洁模式的冲突。
- 适配 WebCodecs `MediaStream` 播放管线，修复录制停止或刷新后黑屏、滑块与音量 OSD 进度条不显示、`www.douyin.com` 内嵌直播浮层不加载等问题。

### 更早版本（v0.1.1 – v0.1.6）

- **v0.1.6**：修复画面弹幕两端 `+1`/收藏点不到、完全全屏下 `+1` 误选整页文字、悬停弹幕偶发卡住以及聊天列表按钮被复用清掉的问题。
- **v0.1.5**：`+1`/收藏改为文字下方一行并增加约 180ms 悬停宽限，新增「密集时优先减少重叠」开关。
- **v0.1.4**：新增输入框 `↑`/`↓` 调取历史弹幕与长按限速，修复连按串字与复用节点取错正文。
- **v0.1.3**：新增同步时间与弹幕收藏，弹幕外观改为跟随抖音原生「弹幕设置」面板，修正弹幕移动速度换算并调整轨道策略。
- **v0.1.2**：新增进房自动完全全屏（含手势升级真全屏）与隐藏底部礼物栏。
- **v0.1.1**：新增自动抢免费福袋、全屏净化、悬浮球拖拽与全屏隐藏，修复竖屏全屏误判与沙箱点击失效。

---

## 免责声明

本项目仅供个人学习与研究使用，与抖音官方无任何关联。使用本脚本可能违反平台用户协议，后果由使用者自行承担。请勿用于商业用途、批量操作或破坏平台正常秩序的场景。

---

## License

[MIT](LICENSE)
