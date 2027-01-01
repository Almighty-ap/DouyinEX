import test from "node:test";
import assert from "node:assert/strict";
import {
  USER_PAUSE_WINDOW_MS,
  RESUME_MIN_COOLDOWN_MS,
  RESUME_MAX_COOLDOWN_MS,
  QUALITY_COOKIE_NAME,
  isIntentionalPauseKey,
  classifyPauseCause,
  computeResumeCooldownMs,
  createInitialResumeState,
  evaluateResumeAttempt,
  recordResumeOutcome,
  resetResumeBackoff,
  matchesContinuePromptText,
  scoreContinueButton,
  isLoginGatedText,
  parseQualityTier,
  normalizePreferredQuality,
  rankQualityOptions,
  pickBestQualityOption,
  qualityToCookieValue,
  cookieValueToQuality,
  readQualityFromCookieHeader,
  buildQualityCookieString,
} from "../src/lib/keepalive.js";
import { createRegistry, defineModule } from "../src/core/registry.js";
import { createEventBus, EVENTS } from "../src/core/eventBus.js";
import { parseLiveRoute } from "../src/core/router.js";
import { createStorage, createMemoryBackend } from "../src/core/storage.js";
import { createEarlyHooks } from "../src/core/earlyHooks.js";
import keepaliveModule from "../src/packages/Keepalive/module.js";
import blockP2PModule from "../src/packages/BlockP2P/module.js";
import qualityPrefModule from "../src/packages/QualityPref/module.js";

const legacyQualityStub = defineModule({
  id: "legacy-quality",
  name: "自动最高画质",
  tab: "stream",
  order: 10,
  routes: ["room"],
  settings: {
    autoQuality: { type: "boolean", default: true },
  },
});

// ==================== Layer 4: 用户暂停 vs 自动暂停分类器 ====================

test("classifyPauseCause: 时间窗内的播放器交互严格判定为用户主动暂停（绝不抢播）", () => {
  const base = 1_700_000_000_000;

  const immediate = classifyPauseCause({
    now: base + 120,
    lastUserActionAt: base,
    lastUserActionType: "click",
    documentFocused: true,
  });
  assert.equal(immediate.isUserPause, true);
  assert.equal(immediate.shouldAutoResume, false);
  assert.equal(immediate.reason, "recent-user-action:click");
  assert.equal(immediate.elapsedMs, 120);

  // 恰好在窗口边界上仍视作用户暂停
  const boundary = classifyPauseCause({
    now: base + USER_PAUSE_WINDOW_MS,
    lastUserActionAt: base,
    lastUserActionType: "keydown",
  });
  assert.equal(boundary.isUserPause, true);
  assert.equal(boundary.shouldAutoResume, false);
});

test("classifyPauseCause: 超出时间窗或无人工操作时判定为后台/空闲自动暂停", () => {
  const base = 1_700_000_000_000;

  const bgPause = classifyPauseCause({
    now: base + USER_PAUSE_WINDOW_MS + 500,
    lastUserActionAt: base,
    documentFocused: false,
    visibilityHidden: true,
  });
  assert.equal(bgPause.isUserPause, false);
  assert.equal(bgPause.shouldAutoResume, true);
  assert.equal(bgPause.reason, "background-auto-pause");

  const idlePause = classifyPauseCause({
    now: base + 60_000,
    lastUserActionAt: 0,
    documentFocused: true,
    visibilityHidden: false,
  });
  assert.equal(idlePause.isUserPause, false);
  assert.equal(idlePause.shouldAutoResume, true);
  assert.equal(idlePause.reason, "idle-auto-pause");
});

test("classifyPauseCause: 流已结束或无媒体数据时禁止自动续播", () => {
  const ended = classifyPauseCause({
    now: 50_000,
    lastUserActionAt: 0,
    videoEnded: true,
    readyState: 4,
  });
  assert.equal(ended.shouldAutoResume, false);
  assert.equal(ended.reason, "ended");

  const noMedia = classifyPauseCause({
    now: 50_000,
    lastUserActionAt: 0,
    videoEnded: false,
    readyState: 0,
  });
  assert.equal(noMedia.shouldAutoResume, false);
  assert.equal(noMedia.reason, "no-media");
});

test("isIntentionalPauseKey: 识别 Space/K/媒体键并忽略普通输入键", () => {
  assert.equal(isIntentionalPauseKey(" ", "Space"), true);
  assert.equal(isIntentionalPauseKey("k", "KeyK"), true);
  assert.equal(isIntentionalPauseKey("K", "KeyK"), true);
  assert.equal(isIntentionalPauseKey("MediaPlayPause", ""), true);
  assert.equal(isIntentionalPauseKey("a", "KeyA"), false);
  assert.equal(isIntentionalPauseKey("Enter", "Enter"), false);
});

// ==================== Layer 4: 指数退避冷却与熔断状态机 ====================

test("computeResumeCooldownMs: 指数退避并在上限处封顶", () => {
  assert.equal(computeResumeCooldownMs(0), 0);
  assert.equal(computeResumeCooldownMs(1), RESUME_MIN_COOLDOWN_MS);
  assert.equal(computeResumeCooldownMs(2), RESUME_MIN_COOLDOWN_MS * 2);
  assert.equal(computeResumeCooldownMs(3), RESUME_MIN_COOLDOWN_MS * 4);
  assert.equal(computeResumeCooldownMs(4), RESUME_MIN_COOLDOWN_MS * 8);
  assert.equal(computeResumeCooldownMs(5), RESUME_MIN_COOLDOWN_MS * 16);
  assert.equal(computeResumeCooldownMs(6), RESUME_MAX_COOLDOWN_MS);
  assert.equal(computeResumeCooldownMs(20), RESUME_MAX_COOLDOWN_MS);
});

test("evaluateResumeAttempt & recordResumeOutcome: 冷却拦截、退避递增、失败熔断与稳定重置", () => {
  let state = createInitialResumeState();
  const t0 = 100_000;

  // 首次允许立即恢复
  const r0 = evaluateResumeAttempt(state, t0);
  assert.equal(r0.allowed, true);
  assert.equal(r0.nextAttemptNumber, 1);

  // 第一次失败后需冷却 1500ms
  state = recordResumeOutcome(state, { now: t0, ok: false });
  const r1Blocked = evaluateResumeAttempt(state, t0 + 500);
  assert.equal(r1Blocked.allowed, false);
  assert.equal(r1Blocked.reason, "cooldown");
  assert.equal(r1Blocked.waitMs, 1000);

  const r1Ready = evaluateResumeAttempt(state, t0 + 1500);
  assert.equal(r1Ready.allowed, true);
  assert.equal(r1Ready.nextAttemptNumber, 2);

  // 第二次失败后退避加倍到 3000ms
  state = recordResumeOutcome(state, { now: t0 + 1500, ok: false });
  const r2Blocked = evaluateResumeAttempt(state, t0 + 3500);
  assert.equal(r2Blocked.allowed, false);
  assert.equal(r2Blocked.waitMs, 1000);

  // 连续失败达到阈值（3 次自定义上限）触发熔断
  state = recordResumeOutcome(state, { now: t0 + 5000, ok: false });
  const tripped = evaluateResumeAttempt(state, t0 + 999_999, { maxConsecutiveFailures: 3 });
  assert.equal(tripped.allowed, false);
  assert.equal(tripped.reason, "max-failures-reached");

  // 手动重置退避后恢复可尝试，且成功后清零连续失败数
  state = resetResumeBackoff(state);
  assert.equal(evaluateResumeAttempt(state, t0 + 1_000_000).allowed, true);
  state = recordResumeOutcome(state, { now: t0 + 1_000_000, ok: true });
  assert.equal(state.consecutiveFailures, 0);
  assert.equal(state.totalResumes, 1);

  // 稳定播放超过 15 秒后，退避计数自动归零，下次可立即恢复
  const afterStable = evaluateResumeAttempt(state, t0 + 1_020_000);
  assert.equal(afterStable.allowed, true);
  assert.equal(afterStable.nextAttemptNumber, 1);
});

// ==================== Layer 3: 挂机弹窗语义匹配 ====================

test("matchesContinuePromptText & scoreContinueButton: 精准识别挂机续播并规避危险按钮", () => {
  assert.equal(matchesContinuePromptText("您已长时间未操作，仍在观看吗？"), true);
  assert.equal(matchesContinuePromptText("已为您暂停播放，点击继续观看"), true);
  assert.equal(matchesContinuePromptText("普通直播间标题与评论"), false);
  assert.equal(matchesContinuePromptText("继续观看".repeat(200)), false); // 超长容器拒绝

  const promptCtx = "您已长时间未操作，是否继续播放？";
  assert.equal(scoreContinueButton("继续观看", promptCtx, { inOverlay: true }), 3);
  assert.equal(scoreContinueButton("确定", promptCtx, { inOverlay: true }), 1);
  assert.equal(scoreContinueButton("确定", "普通确认对话框", { inOverlay: true }), 0);

  // 严禁误点登录/充值/退出/取消类按钮
  assert.equal(scoreContinueButton("登录即享", promptCtx, { inOverlay: true }), 0);
  assert.equal(scoreContinueButton("去登录", promptCtx, { inOverlay: true }), 0);
  assert.equal(scoreContinueButton("取消", promptCtx, { inOverlay: true }), 0);
  assert.equal(scoreContinueButton("退出直播间", promptCtx, { inOverlay: true }), 0);
  assert.equal(scoreContinueButton("立即充值", promptCtx, { inOverlay: true }), 0);
});

// ==================== F029: 画质档位解析、登录即享过滤与回退排序 ====================

test("parseQualityTier & isLoginGatedText: 解析各档位中文/分辨率/SDK 标识", () => {
  assert.equal(parseQualityTier("原画"), "origin");
  assert.equal(parseQualityTier("原画 60帧"), "origin");
  assert.equal(parseQualityTier("FULL_HD1"), "origin");
  assert.equal(parseQualityTier("蓝光"), "uhd");
  assert.equal(parseQualityTier("超清"), "uhd");
  assert.equal(parseQualityTier("HD1"), "uhd");
  assert.equal(parseQualityTier("高清"), "hd");
  assert.equal(parseQualityTier("720P"), "hd");
  assert.equal(parseQualityTier("标清"), "sd");
  assert.equal(parseQualityTier("流畅"), "ld");
  assert.equal(parseQualityTier("自动"), null);
  assert.equal(parseQualityTier("纯音频"), null);
  assert.equal(normalizePreferredQuality("invalid"), "highest");
  assert.equal(normalizePreferredQuality("高清"), "hd");

  assert.equal(isLoginGatedText("登录即享"), true);
  assert.equal(isLoginGatedText("原画 登录即享"), true);
  assert.equal(isLoginGatedText("原画 60帧"), false);
});

test("rankQualityOptions: 严格跳过「登录即享」并按 highest 降序选优", () => {
  const menu = [
    { label: "原画", badgeText: "登录即享" },
    { label: "蓝光", locked: true },
    { label: "超清" },
    { label: "高清" },
    { label: "标清" },
    { label: "流畅" },
    { label: "自动" },
  ];

  const ranked = rankQualityOptions(menu, "highest");
  assert.deepEqual(
    ranked.map((x) => x.label),
    ["超清", "高清", "标清", "流畅"]
  );
  assert.equal(pickBestQualityOption(menu, "highest")?.tier, "uhd");
});

test("rankQualityOptions: 同档位内蓝光优先于超清、60帧原画优先于普通原画", () => {
  const menu = [
    { label: "原画" },
    { label: "原画 60帧" },
    { label: "超清" },
    { label: "蓝光" },
    { label: "高清" },
  ];
  const ranked = rankQualityOptions(menu, "highest");
  assert.deepEqual(
    ranked.map((x) => x.label),
    ["原画 60帧", "原画", "蓝光", "超清", "高清"]
  );
});

test("rankQualityOptions: 偏好具体档位（uhd/hd/origin/ld）命中与平滑回退顺序", () => {
  const fullMenu = [
    { label: "原画" },
    { label: "超清" },
    { label: "高清" },
    { label: "标清" },
    { label: "流畅" },
  ];

  // 偏好 hd：先 hd，再向下降级 sd -> ld，最后向上回退 uhd -> origin
  assert.deepEqual(
    rankQualityOptions(fullMenu, "hd").map((x) => x.tier),
    ["hd", "sd", "ld", "uhd", "origin"]
  );

  // 偏好 origin 但原画需登录：跳过原画并自然降级 uhd -> hd -> sd -> ld
  const originLockedMenu = [
    { label: "原画", loginGated: true },
    { label: "超清" },
    { label: "高清" },
    { label: "标清" },
  ];
  assert.deepEqual(
    rankQualityOptions(originLockedMenu, "origin").map((x) => x.tier),
    ["uhd", "hd", "sd"]
  );

  // 偏好 ld 但菜单只有高清与标清：向上选择最接近的 sd 再 hd
  assert.deepEqual(
    rankQualityOptions([{ label: "高清" }, { label: "标清" }], "ld").map((x) => x.tier),
    ["sd", "hd"]
  );

  // 全部需登录时返回空数组（绝不绕过鉴权）
  assert.deepEqual(
    rankQualityOptions([{ label: "原画", locked: true }, { label: "蓝光", badgeText: "登录即享" }], "highest"),
    []
  );
});

// ==================== F029: Cookie 值映射 ====================

test("qualityToCookieValue / cookieValueToQuality / Cookie 串读写映射", () => {
  assert.equal(qualityToCookieValue("highest"), "origin");
  assert.equal(qualityToCookieValue("origin"), "origin");
  assert.equal(qualityToCookieValue("uhd"), "uhd");
  assert.equal(qualityToCookieValue("hd"), "hd");
  assert.equal(qualityToCookieValue("sd"), "sd");
  assert.equal(qualityToCookieValue("ld"), "ld");
  assert.equal(qualityToCookieValue("蓝光"), "uhd");
  assert.equal(qualityToCookieValue("高清"), "hd");
  assert.equal(qualityToCookieValue("unknown"), null);

  assert.equal(cookieValueToQuality("uhd"), "uhd");
  assert.equal(cookieValueToQuality("ORIGIN"), "origin");
  assert.equal(cookieValueToQuality("invalid"), null);

  const cookieStr = buildQualityCookieString("uhd", { maxAge: 3600 });
  assert.ok(cookieStr.startsWith(`${QUALITY_COOKIE_NAME}=uhd;`));
  assert.ok(cookieStr.includes("path=/"));
  assert.ok(cookieStr.includes("max-age=3600"));
  assert.equal(buildQualityCookieString("bad-tier"), "");

  assert.equal(
    readQualityFromCookieHeader(`foo=1; ${QUALITY_COOKIE_NAME}=hd; bar=2`),
    "hd"
  );
  assert.equal(readQualityFromCookieHeader("foo=1; bar=2"), null);
});

// ==================== 模块声明契约、取代关系与 BUG-6 握手 ====================

test("模块注册表契约: QualityPref 互斥取代 legacy-quality，Keepalive/BlockP2P 设置键对齐 Stage 1", () => {
  const registry = createRegistry([
    legacyQualityStub,
    keepaliveModule,
    blockP2PModule,
    qualityPrefModule,
  ]);

  assert.equal(registry.isActive("quality-pref"), true);
  assert.equal(registry.isPreempted("legacy-quality"), true);
  assert.equal(registry.isActive("legacy-quality"), false);
  assert.equal(registry.isActive("keepalive"), true);
  assert.equal(registry.isActive("block-p2p"), true);

  const schema = registry.getSettingsSchema();
  assert.equal(schema.keepalive?.default, false);
  assert.equal(schema.blockP2P?.default, false);
  assert.equal(schema.autoQuality?.default, true);
  assert.equal(schema.preferredQuality?.default, "highest");
  assert.equal(schema.rememberManualQuality?.default, true);
  assert.equal(schema.syncQualityCookie?.default, false);

  const toolbarItems = registry.getToolbarItems("room");
  assert.ok(toolbarItems.some((it) => it.moduleId === "quality-pref"));
});

test("BUG-6: QualityPref 每次进房必派发 quality:settled（禁用跳过与无 DOM 超时均不阻塞全屏）", async () => {
  const bus = createEventBus();
  const storage = createStorage({
    backend: createMemoryBackend(),
    schema: qualityPrefModule.settings,
  });

  const settledEvents = [];
  bus.on("quality:settled", (payload) => settledEvents.push(payload));

  // 场景 1: autoQuality 关闭 -> skipped: true
  storage.setSetting("autoQuality", false);
  const c1 = new AbortController();
  qualityPrefModule.mount({
    signal: c1.signal,
    roomEpoch: 7,
    eventBus: bus,
    storage,
    getSettings: () => storage.getSettings(),
    setSetting: (k, v) => storage.setSetting(k, v),
    onSettingChange: (fn) => storage.onSettingChange(fn),
    onCleanup: () => {},
    waitFor: async () => null,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(settledEvents.length, 1);
  assert.deepEqual(settledEvents[0], { roomEpoch: 7, ok: false, skipped: true });
  c1.abort();

  // 场景 2: autoQuality 开启但无 DOM/超时 -> ok: false, skipped: false（仍必派发）
  storage.setSetting("autoQuality", true);
  const c2 = new AbortController();
  qualityPrefModule.mount({
    signal: c2.signal,
    roomEpoch: 8,
    eventBus: bus,
    storage,
    getSettings: () => storage.getSettings(),
    setSetting: (k, v) => storage.setSetting(k, v),
    onSettingChange: (fn) => storage.onSettingChange(fn),
    onCleanup: () => {},
    waitFor: async () => null,
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(settledEvents.length, 2);
  assert.deepEqual(settledEvents[1], { roomEpoch: 8, ok: false, skipped: false });
  c2.abort();
});

test("BlockP2P 与 Keepalive 挂载后按配置切换 earlyHooks 开关", () => {
  const fakeWin = {
    RTCPeerConnection: function FakeRTC() {},
    document: {
      hasFocus: () => false,
      addEventListener: () => {},
    },
    Document: { prototype: { hasFocus: () => false } },
    addEventListener: () => {},
  };
  const hooks = createEarlyHooks(fakeWin);
  const storage = createStorage({
    backend: createMemoryBackend(),
    schema: { ...keepaliveModule.settings, ...blockP2PModule.settings },
  });

  const c1 = new AbortController();
  blockP2PModule.mount({
    signal: c1.signal,
    earlyHooks: hooks,
    storage,
    getSettings: () => storage.getSettings(),
    setSetting: (k, v) => storage.setSetting(k, v),
    onSettingChange: (fn) => storage.onSettingChange(fn),
    onCleanup: () => {},
  });
  assert.equal(typeof fakeWin.RTCPeerConnection, "function");
  storage.setSetting("blockP2P", true);
  assert.equal(fakeWin.RTCPeerConnection, undefined);
  storage.setSetting("blockP2P", false);
  assert.equal(typeof fakeWin.RTCPeerConnection, "function");

  keepaliveModule.mount({
    signal: c1.signal,
    earlyHooks: hooks,
    storage,
    getSettings: () => storage.getSettings(),
    setSetting: (k, v) => storage.setSetting(k, v),
    onSettingChange: (fn) => storage.onSettingChange(fn),
    onCleanup: () => {},
  });
  assert.equal(hooks.isKeepaliveEnabled(), false);
  storage.setSetting("keepalive", true);
  assert.equal(hooks.isKeepaliveEnabled(), true);
  // 真实焦点探测不受 Layer 1 伪装污染
  assert.equal(hooks.isRealDocumentFocused(), false);
  assert.equal(fakeWin.document.hasFocus(), true);
  storage.setSetting("keepalive", false);
  assert.equal(hooks.isKeepaliveEnabled(), false);

  c1.abort();
});

test("BlockP2P 在 www.douyin.com 普通短视频页不劫持 RTCPeerConnection，进出直播浮层自动切换", () => {
  const fakeWin = {
    RTCPeerConnection: function FakeRTC() {},
    document: { hasFocus: () => true, addEventListener: () => {} },
    Document: { prototype: { hasFocus: () => true } },
    addEventListener: () => {},
  };
  const hooks = createEarlyHooks(fakeWin);
  const bus = createEventBus();
  const storage = createStorage({
    backend: createMemoryBackend(),
    schema: blockP2PModule.settings,
  });
  storage.setSetting("blockP2P", true);

  let currentRoute = parseLiveRoute("https://www.douyin.com/video/7400123456");
  const router = { getCurrentRoute: () => currentRoute };
  const ac = new AbortController();

  blockP2PModule.mount({
    signal: ac.signal,
    earlyHooks: hooks,
    eventBus: bus,
    router,
    route: currentRoute,
    storage,
    getSettings: () => storage.getSettings(),
    setSetting: (k, v) => storage.setSetting(k, v),
    onSettingChange: (fn) => storage.onSettingChange(fn),
    onCleanup: () => {},
  });

  // 普通短视频页：尽管 blockP2P=true，绝不劫持 RTCPeerConnection
  assert.equal(typeof fakeWin.RTCPeerConnection, "function");

  // SPA 打开直播浮层：自动启用屏蔽
  currentRoute = parseLiveRoute(
    "https://www.douyin.com/search/CS?from_search=true&live_web_rid=269232552752&type=live"
  );
  bus.emit(EVENTS.ROUTE_CHANGE, { route: currentRoute, roomEpoch: 2 });
  assert.equal(fakeWin.RTCPeerConnection, undefined);

  // SPA 关闭直播浮层回到搜索页：自动恢复 RTCPeerConnection
  currentRoute = parseLiveRoute("https://www.douyin.com/search/CS?from_search=true&type=live");
  bus.emit(EVENTS.ROUTE_CHANGE, { route: currentRoute, roomEpoch: 3 });
  assert.equal(typeof fakeWin.RTCPeerConnection, "function");

  ac.abort();
});

test("回归测试(#56): Keepalive Layer 4 <video> pause 与 Layer 2 脉冲不抛 ReferenceError 且精准区分人工/自动暂停", async () => {
  const makeEventTarget = (extra = {}) => {
    const map = new Map();
    return {
      ...extra,
      addEventListener(type, fn, opts) {
        if (opts?.signal?.aborted) return;
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
        opts?.signal?.addEventListener?.("abort", () => map.get(type)?.delete(fn), { once: true });
      },
      removeEventListener(type, fn) {
        map.get(type)?.delete(fn);
      },
      dispatch(type, evt = {}) {
        for (const fn of Array.from(map.get(type) || [])) {
          fn(evt);
        }
      },
    };
  };

  let playCalls = 0;
  const dispatchedPlayerEvents = [];
  const fakeVideo = makeEventTarget({
    nodeType: 1,
    tagName: "VIDEO",
    isConnected: true,
    paused: false,
    ended: false,
    readyState: 4,
    matches: (sel) => sel.includes("video"),
    closest: (sel) => (sel.includes(".douyin-player") ? fakePlayer : null),
    dispatchEvent(evt) {
      dispatchedPlayerEvents.push({ target: "video", type: evt?.type });
      return true;
    },
    play() {
      playCalls += 1;
      this.paused = false;
      return Promise.resolve();
    },
  });

  const fakePlayer = makeEventTarget({
    nodeType: 1,
    tagName: "DIV",
    isConnected: true,
    matches: (sel) => sel.includes("douyin-player"),
    closest: () => null,
    querySelectorAll: () => [],
    dispatchEvent(evt) {
      dispatchedPlayerEvents.push({ target: "player", type: evt?.type });
      return true;
    },
  });

  const fakeDoc = makeEventTarget({
    hasFocus: () => false,
    querySelector: (sel) => (sel.includes("douyin-player") ? fakePlayer : null),
    querySelectorAll: () => [],
    dispatchEvent(evt) {
      dispatchedPlayerEvents.push({ target: "document", type: evt?.type });
      return true;
    },
  });

  const fakeWin = {
    document: fakeDoc,
    Document: { prototype: { hasFocus: () => false } },
    addEventListener: () => {},
  };

  const prevDoc = globalThis.document;
  globalThis.document = fakeDoc;

  const hooks = createEarlyHooks(fakeWin);
  const storage = createStorage({
    backend: createMemoryBackend(),
    schema: keepaliveModule.settings,
  });
  storage.setSetting("keepalive", true);
  storage.setSetting("keepaliveAutoResume", true);
  storage.setSetting("keepaliveClickContinue", false);

  const controller = new AbortController();
  const cleanups = [];
  const intervals = [];
  const timeouts = [];

  try {
    keepaliveModule.mount({
      signal: controller.signal,
      earlyHooks: hooks,
      storage,
      player: {
        getVideo: () => fakeVideo,
        getPlayerContainer: () => fakePlayer,
      },
      getSettings: () => storage.getSettings(),
      setSetting: (k, v) => storage.setSetting(k, v),
      onSettingChange: (fn) => storage.onSettingChange(fn),
      onCleanup: (fn) => cleanups.push(fn),
      setInterval: (fn, ms) => {
        intervals.push({ fn, ms });
        return intervals.length;
      },
      setTimeout: (fn, ms) => {
        const id = setTimeout(fn, Math.min(ms, 20));
        timeouts.push(id);
        return id;
      },
    });

    // 1. 后台自动暂停（无人工交互）：不抛 ReferenceError 且自动调用 video.play()
    fakeVideo.paused = true;
    fakeVideo.dispatch("pause");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(playCalls, 1);
    fakeVideo.dispatch("playing");

    // 2. 人工可信点击播放器后立即暂停：判定为用户主动暂停，绝不抢播
    fakeDoc.dispatch("click", { isTrusted: true, target: fakeVideo });
    fakeVideo.paused = true;
    fakeVideo.dispatch("pause");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(playCalls, 1);

    // 3. Layer 2 周期巡检回调：用户主动暂停态下仍尊重不抢播，且绝不向播放器/video/document 派发合成鼠标或点击事件（Issue #5）
    const pulseEntry = intervals.find((x) => x.ms === 25000);
    assert.ok(pulseEntry, "应注册 Layer 2 周期保活巡检");
    assert.doesNotThrow(() => pulseEntry.fn());
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(playCalls, 1);
    assert.deepEqual(dispatchedPlayerEvents, [], "保活巡检不得向播放器派发任何合成 mousemove/click 事件");

    // 恢复播放后，模拟 25 秒无人工交互的前台/后台空闲与意外暂停，由 Layer 2 巡检兜底唤醒且全程零合成鼠标事件
    fakeVideo.paused = false;
    fakeVideo.dispatch("playing");
    const realDateNow = Date.now;
    try {
      Date.now = () => realDateNow() + 25_000;
      // 正常播放空闲期间执行多次巡检：不派发任何合成事件、不打扰控制栏
      assert.doesNotThrow(() => pulseEntry.fn());
      assert.doesNotThrow(() => pulseEntry.fn());
      assert.deepEqual(dispatchedPlayerEvents, []);

      fakeVideo.paused = true;
      assert.doesNotThrow(() => pulseEntry.fn());
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(playCalls, 2);
      assert.deepEqual(dispatchedPlayerEvents, []);
    } finally {
      Date.now = realDateNow;
    }
  } finally {
    controller.abort();
    while (cleanups.length) cleanups.pop()();
    for (const id of timeouts) clearTimeout(id);
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test("回归测试(Issue #5): Layer 3 挂机弹窗扫描严格排除播放器控制栏，仅点击真实挂机弹窗且保留控制栏人工暂停识别", async () => {
  const makeTarget = (extra = {}) => {
    const map = new Map();
    return {
      ...extra,
      addEventListener(type, fn, opts) {
        if (opts?.signal?.aborted) return;
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
        opts?.signal?.addEventListener?.("abort", () => map.get(type)?.delete(fn), { once: true });
      },
      removeEventListener(type, fn) {
        map.get(type)?.delete(fn);
      },
      dispatch(type, evt = {}) {
        for (const fn of Array.from(map.get(type) || [])) fn(evt);
      },
    };
  };

  let ctrlBtnClicks = 0;
  let modalBtnClicks = 0;
  let playCalls = 0;

  const ctrlContinueBtn = {
    nodeType: 1,
    tagName: "BUTTON",
    textContent: "继续播放",
    children: [],
    parentElement: null,
    matches: () => false,
    getBoundingClientRect: () => ({ width: 40, height: 32 }),
    closest: (sel) => (sel.includes(".douyin-player-controls") || sel.includes(".douyin-player") ? fakeControls : null),
    click() {
      ctrlBtnClicks += 1;
    },
  };
  const fakeControls = {
    nodeType: 1,
    tagName: "DIV",
    textContent: "已为您暂停 继续播放",
    children: [ctrlContinueBtn],
    parentElement: null,
    matches: () => false,
    getBoundingClientRect: () => ({ width: 800, height: 48 }),
    closest: (sel) => (sel.includes(".douyin-player-controls") || sel.includes(".douyin-player") ? fakeControls : null),
    querySelectorAll: () => [ctrlContinueBtn],
  };
  ctrlContinueBtn.parentElement = fakeControls;

  const modalContinueBtn = {
    nodeType: 1,
    tagName: "BUTTON",
    textContent: "继续观看",
    children: [],
    parentElement: null,
    matches: () => false,
    getBoundingClientRect: () => ({ width: 96, height: 36 }),
    closest: () => null,
    click() {
      modalBtnClicks += 1;
    },
  };
  const fakeModal = {
    nodeType: 1,
    tagName: "DIV",
    textContent: "您已长时间未操作，仍在观看吗？ 继续观看",
    children: [modalContinueBtn],
    parentElement: null,
    matches: () => false,
    getBoundingClientRect: () => ({ width: 320, height: 180 }),
    closest: () => null,
    querySelectorAll: () => [modalContinueBtn],
  };
  modalContinueBtn.parentElement = fakeModal;

  const fakeVideo = makeTarget({
    nodeType: 1,
    tagName: "VIDEO",
    isConnected: true,
    paused: false,
    ended: false,
    readyState: 4,
    matches: (sel) => sel.includes("video"),
    closest: (sel) => (sel.includes(".douyin-player") ? fakePlayer : null),
    play() {
      playCalls += 1;
      this.paused = false;
      return Promise.resolve();
    },
  });
  const fakePlayer = makeTarget({
    nodeType: 1,
    tagName: "DIV",
    isConnected: true,
    matches: (sel) => sel.includes("douyin-player"),
    closest: () => null,
    querySelectorAll: () => [ctrlContinueBtn],
  });

  let showIdleModal = false;
  const fakeDoc = makeTarget({
    hasFocus: () => true,
    querySelector: (sel) => (sel.includes("douyin-player") ? fakePlayer : null),
    querySelectorAll: (sel) => {
      if (sel.includes('[role="dialog"]')) {
        return showIdleModal ? [fakeControls, fakeModal] : [fakeControls];
      }
      return [];
    },
  });
  const fakeWin = {
    document: fakeDoc,
    Document: { prototype: { hasFocus: () => true } },
    addEventListener: () => {},
  };

  const prevDoc = globalThis.document;
  globalThis.document = fakeDoc;
  const hooks = createEarlyHooks(fakeWin);
  const storage = createStorage({
    backend: createMemoryBackend(),
    schema: keepaliveModule.settings,
  });
  storage.setSetting("keepalive", true);
  storage.setSetting("keepaliveAutoResume", true);
  storage.setSetting("keepaliveClickContinue", true);

  const ac = new AbortController();
  const intervals = [];
  const cleanups = [];
  try {
    keepaliveModule.mount({
      signal: ac.signal,
      earlyHooks: hooks,
      storage,
      player: { getVideo: () => fakeVideo, getPlayerContainer: () => fakePlayer },
      getSettings: () => storage.getSettings(),
      setSetting: (k, v) => storage.setSetting(k, v),
      onSettingChange: (fn) => storage.onSettingChange(fn),
      onCleanup: (fn) => cleanups.push(fn),
      setInterval: (fn, ms) => {
        intervals.push({ fn, ms });
        return intervals.length;
      },
      setTimeout: (fn, ms) => setTimeout(fn, Math.min(ms, 20)),
    });

    const scanEntry = intervals.find((x) => x.ms === 2000);
    assert.ok(scanEntry);

    // 1. 仅存在位于 .douyin-player-controls 内的按钮：严禁误点
    scanEntry.fn();
    assert.equal(ctrlBtnClicks, 0, "Layer 3 不得点击播放器控制栏内按钮");

    // 2. 用户在控制栏内主动点击暂停按钮：Layer 4 仍必须准确识别为人工暂停、绝不抢播
    fakeDoc.dispatch("click", { isTrusted: true, target: ctrlContinueBtn });
    fakeVideo.paused = true;
    fakeVideo.dispatch("pause");
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(playCalls, 0, "点击播放器控制栏触发的暂停必须被视作人工暂停");

    // 3. 出现真实挂机弹窗后：Layer 3 精准点击弹窗按钮，仍不触碰控制栏按钮
    showIdleModal = true;
    scanEntry.fn();
    assert.equal(modalBtnClicks, 1, "应精准点击真实挂机继续观看弹窗");
    assert.equal(ctrlBtnClicks, 0, "仍不得误点控制栏按钮");
  } finally {
    ac.abort();
    while (cleanups.length) cleanups.pop()();
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});
