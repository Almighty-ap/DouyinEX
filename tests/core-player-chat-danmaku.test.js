import test from "node:test";
import assert from "node:assert/strict";
import {
  isElement,
  detectStreamMode,
  composeTransform,
  composeFilter,
  createPlayerController,
} from "../src/core/player.js";
import { createChatSender, createTokenBucket } from "../src/core/chatSender.js";
import { createDanmakuBridge } from "../src/core/danmakuBridge.js";
import { createEventBus, EVENTS } from "../src/core/eventBus.js";

test("player: BUG-4 跨 realm isElement、MSE/WASM 表面探测、统一 transform/filter 合成与音频流插槽", () => {
  assert.equal(isElement({ nodeType: 1, matches: () => true }), true);
  assert.equal(isElement({ nodeType: 3 }), false);
  assert.equal(isElement(null), false);

  // 模拟 WASM 软解 <canvas>（排除弹幕 canvas）vs MSE <video>
  const danmakuCanvas = {
    nodeType: 1,
    width: 1280,
    matches: (sel) => sel.includes("CanvasDanmakuPlugin"),
  };
  const renderCanvas = {
    nodeType: 1,
    width: 1280,
    style: { transform: "", transformOrigin: "", filter: "" },
    matches: () => false,
  };
  const fakeVideo = {
    nodeType: 1,
    videoWidth: 0,
    src: "",
    srcObject: null,
    readyState: 0,
    style: { transform: "", transformOrigin: "", filter: "" },
    matches: () => false,
  };
  const fakeContainer = {
    querySelectorAll: () => [danmakuCanvas, renderCanvas],
  };
  const fakeDoc = {
    fullscreenElement: null,
    querySelector(sel) {
      if (sel === ".douyin-player") return fakeContainer;
      if (sel.includes("video")) return fakeVideo;
      return null;
    },
  };

  const ctrl = createPlayerController({ doc: fakeDoc });
  assert.equal(ctrl.getMediaSurface().mode, "canvas");
  assert.equal(ctrl.getMediaSurface().element, renderCanvas);

  // 切换为 MSE 激活视频
  fakeVideo.videoWidth = 1920;
  assert.equal(ctrl.getMediaSurface().mode, "video");
  assert.equal(ctrl.getMediaSurface().element, fakeVideo);

  // F021 VideoZoom + F018 Mirror/Rotate 统一 transform 合成，永不互相覆写
  ctrl.setTransformLayer("zoom", { order: 10, translateX: 20, translateY: -10, scale: 1.5 });
  ctrl.setTransformLayer("visual", { order: 20, rotate: 90, scale: 0.5625, flipX: true });
  assert.equal(
    fakeVideo.style.transform,
    "translate(20px, -10px) scale(1.5) rotate(90deg) scale(-0.5625, 0.5625)"
  );
  // 移除 zoom 图层时 visual 依然完好保留
  ctrl.removeTransformLayer("zoom");
  assert.equal(fakeVideo.style.transform, "rotate(90deg) scale(-0.5625, 0.5625)");

  // Filter 分层合成
  ctrl.setFilterLayer("color", { brightness: 1.15, contrast: 1.1, saturate: 1.2 });
  assert.equal(fakeVideo.style.filter, "brightness(1.15) contrast(1.1) saturate(1.2)");
  assert.equal(composeFilter({ a: { brightness: 1 } }), "");
  assert.equal(composeTransform({}).transform, "");

  // AudioBoost -> CameraCapture 音频流插槽
  const fakeStream = { id: "enhanced-audio-stream" };
  const unreg = ctrl.registerAudioStreamProvider((v) => (v === fakeVideo ? fakeStream : null));
  assert.equal(ctrl.getEnhancedAudioStream(fakeVideo), fakeStream);
  unreg();
  assert.equal(ctrl.getEnhancedAudioStream(fakeVideo), null);

  // BUG-8 全屏状态统一广播
  const bus = createEventBus();
  const fsStates = [];
  const busStates = [];
  ctrl.onFullscreenChange((st) => fsStates.push(st.isFullscreen));
  bus.on(EVENTS.FULLSCREEN_CHANGE, (st) => busStates.push(st.isSoft));
  ctrl.setSoftFullscreen(true, bus);
  ctrl.setSoftFullscreen(false, bus);
  assert.deepEqual(fsStates, [true, false]);
  assert.deepEqual(busStates, [true, false]);
});

test("player: 2026 WebCodecs MediaStream / MSE / WASM-Canvas / Unknown streamMode 精准探测且 mode 100% 向后兼容", () => {
  const alphaCanvas = {
    nodeType: 1,
    width: 1080,
    matches: () => false,
  };

  // 1. WebCodecs FLV Worker: video.srcObject 为 MediaStream 且 buffered.length === 0
  const msVideo = {
    nodeType: 1,
    videoWidth: 1920,
    videoHeight: 1080,
    src: "",
    currentSrc: "",
    srcObject: { id: "webcodecs-ms", active: true },
    buffered: { length: 0 },
    readyState: 4,
    matches: () => false,
  };
  const msContainer = {
    _player: { proxy: { coreType: "mediastream", version: "0.0.2-alpha.95" } },
    querySelectorAll: () => [alphaCanvas],
  };
  const msDoc = {
    querySelector(sel) {
      if (sel === ".douyin-player") return msContainer;
      if (sel.includes("video")) return msVideo;
      return null;
    },
  };
  const msCtrl = createPlayerController({ doc: msDoc });
  const msSurface = msCtrl.getMediaSurface();
  assert.equal(msSurface.mode, "video");
  assert.equal(msSurface.streamMode, "mediastream");
  assert.equal(msSurface.element, msVideo);

  // 2. 仅 proxy.coreType === "mediastream"（srcObject 尚未挂上且存在礼物 alpha canvas）也识别为 mediastream 而非 wasm-canvas
  const initMsVideo = {
    nodeType: 1,
    videoWidth: 0,
    src: "",
    currentSrc: "",
    srcObject: null,
    buffered: { length: 0 },
    readyState: 0,
    matches: () => false,
  };
  const initMsDoc = {
    querySelector(sel) {
      if (sel === ".douyin-player") return msContainer;
      if (sel.includes("video")) return initMsVideo;
      return null;
    },
  };
  const initMsSurface = createPlayerController({ doc: initMsDoc }).getMediaSurface();
  assert.equal(initMsSurface.mode, "video");
  assert.equal(initMsSurface.streamMode, "mediastream");
  assert.equal(initMsSurface.element, initMsVideo);

  // 3. 仅 video.srcObject 存在（无 proxy）仍准确识别为 mediastream
  const noProxyDoc = {
    querySelector(sel) {
      if (sel.includes("video")) return msVideo;
      return null;
    },
  };
  const noProxySurface = createPlayerController({ doc: noProxyDoc }).getMediaSurface();
  assert.equal(noProxySurface.mode, "video");
  assert.equal(noProxySurface.streamMode, "mediastream");

  // 4. MSE blob: 流识别为 mse
  const mseVideo = {
    nodeType: 1,
    videoWidth: 1920,
    videoHeight: 1080,
    src: "blob:https://live.douyin.com/1234",
    currentSrc: "blob:https://live.douyin.com/1234",
    srcObject: null,
    buffered: { length: 1, start: () => 0, end: () => 10 },
    readyState: 4,
    matches: () => false,
  };
  const mseDoc = {
    querySelector(sel) {
      if (sel === ".douyin-player") return { _player: { proxy: { coreType: "mse" } }, querySelectorAll: () => [] };
      if (sel.includes("video")) return mseVideo;
      return null;
    },
  };
  const mseSurface = createPlayerController({ doc: mseDoc }).getMediaSurface();
  assert.equal(mseSurface.mode, "video");
  assert.equal(mseSurface.streamMode, "mse");

  // 5. H.265 WASM 软解画布识别为 wasm-canvas（mode 保持 "canvas"）
  const wasmDoc = {
    querySelector(sel) {
      if (sel === ".douyin-player") return { querySelectorAll: () => [alphaCanvas] };
      if (sel.includes("video")) return initMsVideo;
      return null;
    },
  };
  const wasmSurface = createPlayerController({ doc: wasmDoc }).getMediaSurface();
  assert.equal(wasmSurface.mode, "canvas");
  assert.equal(wasmSurface.streamMode, "wasm-canvas");

  // 6. 未就绪空 <video> 与无元素表面识别为 unknown
  const emptyVideoDoc = {
    querySelector(sel) {
      if (sel.includes("video")) return initMsVideo;
      return null;
    },
  };
  const emptyVideoSurface = createPlayerController({ doc: emptyVideoDoc }).getMediaSurface();
  assert.equal(emptyVideoSurface.mode, "video");
  assert.equal(emptyVideoSurface.streamMode, "unknown");

  const noneSurface = createPlayerController({ doc: { querySelector: () => null } }).getMediaSurface();
  assert.equal(noneSurface.mode, "none");
  assert.equal(noneSurface.streamMode, "unknown");

  // 直接测试纯函数 detectStreamMode
  assert.equal(detectStreamMode({ mode: "canvas" }), "wasm-canvas");
  assert.equal(detectStreamMode({ mode: "none" }), "unknown");
  assert.equal(detectStreamMode({ mode: "video", video: { srcObject: {} } }), "mediastream");
  assert.equal(detectStreamMode({ mode: "video", video: {}, proxy: { coreType: "MediaStream" } }), "mediastream");
  assert.equal(detectStreamMode({ mode: "video", video: { src: "blob:https://live.douyin.com/a" } }), "mse");
});

test("player: PK 回归 — 未持有目标行内样式所有权时不覆写宿主原生 transform/transformOrigin/filter，释放后仅清空一次", () => {
  const writes = { transform: 0, transformOrigin: 0, filter: 0 };
  const styleBacking = {
    transform: "scale(0.82) translateY(-8%)",
    transformOrigin: "50% 0%",
    filter: "contrast(1.04)",
  };
  const pkVideo = {
    nodeType: 1,
    videoWidth: 1080,
    videoHeight: 1920,
    matches: () => false,
    style: {
      get transform() {
        return styleBacking.transform;
      },
      set transform(v) {
        writes.transform += 1;
        styleBacking.transform = v;
      },
      get transformOrigin() {
        return styleBacking.transformOrigin;
      },
      set transformOrigin(v) {
        writes.transformOrigin += 1;
        styleBacking.transformOrigin = v;
      },
      get filter() {
        return styleBacking.filter;
      },
      set filter(v) {
        writes.filter += 1;
        styleBacking.filter = v;
      },
    },
  };
  const fakeDoc = {
    querySelector: (sel) => (sel.includes("video") ? pkVideo : null),
  };
  const ctrl = createPlayerController({ doc: fakeDoc });

  // 1. 未施加任何图层时，空置/移除/清空均严禁改写宿主原生 PK 行内样式
  ctrl.setTransformLayer("video-visual", null, pkVideo);
  ctrl.removeTransformLayer("video-visual", pkVideo);
  ctrl.clearTransformLayers(pkVideo);
  ctrl.setFilterLayer("video-visual", null, pkVideo);
  ctrl.removeFilterLayer("video-visual", pkVideo);
  ctrl.clearFilterLayers(pkVideo);
  assert.equal(pkVideo.style.transform, "scale(0.82) translateY(-8%)");
  assert.equal(pkVideo.style.transformOrigin, "50% 0%");
  assert.equal(pkVideo.style.filter, "contrast(1.04)");
  assert.deepEqual(writes, { transform: 0, transformOrigin: 0, filter: 0 });

  // 2. 仅施加 transform（不带 transformOrigin）绝不清空宿主原生 transformOrigin
  ctrl.setTransformLayer("flip", { flipX: true }, pkVideo);
  assert.equal(pkVideo.style.transform, "scaleX(-1)");
  assert.equal(pkVideo.style.transformOrigin, "50% 0%");
  assert.equal(writes.transform, 1);
  assert.equal(writes.transformOrigin, 0);

  // 移除 flip：仅清空 transform 一次，transformOrigin 仍不受干扰
  ctrl.removeTransformLayer("flip", pkVideo);
  assert.equal(pkVideo.style.transform, "");
  assert.equal(pkVideo.style.transformOrigin, "50% 0%");
  assert.equal(writes.transform, 2);
  assert.equal(writes.transformOrigin, 0);

  // 3. 施加包含 transform + transformOrigin 与 filter 的图层，随后清空 -> 各自仅清空一次
  ctrl.setTransformLayer("video-visual", { rotate: 90, transformOrigin: "center center" }, pkVideo);
  ctrl.setFilterLayer("video-visual", { brightness: 1.2 }, pkVideo);
  assert.equal(pkVideo.style.transform, "rotate(90deg)");
  assert.equal(pkVideo.style.transformOrigin, "center center");
  assert.equal(pkVideo.style.filter, "brightness(1.2)");

  ctrl.clearTransformLayers(pkVideo);
  ctrl.clearFilterLayers(pkVideo);
  assert.equal(pkVideo.style.transform, "");
  assert.equal(pkVideo.style.transformOrigin, "");
  assert.equal(pkVideo.style.filter, "");

  // 4. 清空后所有权已释放；抖音再次写入 PK 行内样式后，后续空置/移除/清空绝不再覆盖
  styleBacking.transform = "scale(0.75) translateY(-10%)";
  styleBacking.transformOrigin = "top center";
  styleBacking.filter = "saturate(1.05)";
  const beforeWrites = { ...writes };

  ctrl.setTransformLayer("video-visual", null, pkVideo);
  ctrl.removeTransformLayer("video-visual", pkVideo);
  ctrl.clearTransformLayers(pkVideo);
  ctrl.setFilterLayer("video-visual", null, pkVideo);
  ctrl.removeFilterLayer("video-visual", pkVideo);
  ctrl.clearFilterLayers(pkVideo);

  assert.equal(pkVideo.style.transform, "scale(0.75) translateY(-10%)");
  assert.equal(pkVideo.style.transformOrigin, "top center");
  assert.equal(pkVideo.style.filter, "saturate(1.05)");
  assert.deepEqual(writes, beforeWrites);
});

test("player: PK 多 <video> 场景下 getVideo 优先选择可见且活跃的最大画面，兼容单视频/无 querySelectorAll 的 mock DOM", () => {
  const bgVideo = {
    nodeType: 1,
    videoWidth: 1920,
    videoHeight: 1080,
    readyState: 4,
    style: {},
    matches: (sel) => sel.includes("#BackgroundLayout"),
    closest: (sel) => (sel === "#BackgroundLayout" ? { id: "BackgroundLayout" } : null),
    getBoundingClientRect: () => ({ width: 1920, height: 1080 }),
  };
  const hiddenVideo = {
    nodeType: 1,
    videoWidth: 1920,
    videoHeight: 1080,
    readyState: 4,
    style: { display: "none" },
    matches: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({ width: 1920, height: 1080 }),
  };
  const zeroRectVideo = {
    nodeType: 1,
    videoWidth: 1280,
    videoHeight: 720,
    src: "blob:https://live.douyin.com/inactive",
    readyState: 2,
    style: {},
    matches: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  };
  const smallActiveVideo = {
    nodeType: 1,
    videoWidth: 480,
    videoHeight: 270,
    readyState: 4,
    style: {},
    matches: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({ width: 320, height: 180 }),
  };
  const mainLiveVideo = {
    nodeType: 1,
    videoWidth: 1080,
    videoHeight: 1920,
    srcObject: { id: "pk-main-stream" },
    readyState: 4,
    style: {},
    matches: () => false,
    closest: () => null,
    getBoundingClientRect: () => ({ width: 960, height: 540 }),
  };

  // 多视频并存：跳过背景/隐藏/0x0/小窗，选中主直播 <video>
  const multiDoc = {
    querySelectorAll(sel) {
      if (sel === ".douyin-player video") {
        return [bgVideo, hiddenVideo, zeroRectVideo, smallActiveVideo, mainLiveVideo];
      }
      return [];
    },
    querySelector: () => bgVideo,
  };
  assert.equal(createPlayerController({ doc: multiDoc }).getVideo(), mainLiveVideo);

  // 所有候选均为未就绪空视频时，仍保持兼容回退到第一个可见视频
  const idleVideo = {
    nodeType: 1,
    videoWidth: 0,
    readyState: 0,
    src: "",
    style: {},
    matches: () => false,
    closest: () => null,
  };
  const idleDoc = {
    querySelectorAll: (sel) => (sel === ".douyin-player video" ? [bgVideo, idleVideo] : []),
    querySelector: () => bgVideo,
  };
  assert.equal(createPlayerController({ doc: idleDoc }).getVideo(), idleVideo);

  // 仅实现 querySelector（无 querySelectorAll）的旧 mock DOM 完全兼容
  const legacyOnlyDoc = {
    querySelector: (sel) => (sel === ".douyin-player video" ? mainLiveVideo : null),
  };
  assert.equal(createPlayerController({ doc: legacyOnlyDoc }).getVideo(), mainLiveVideo);
});

test("chatSender: BUG-7 默认不记历史、多级降级、beforeSend 小尾巴、令牌桶限频与草稿/折叠态礼让守卫", async () => {
  let clock = 10000;
  let editorFocused = false;
  let editorText = "";
  let chatFolded = false;

  const editorEl = {
    get innerText() {
      return editorText;
    },
    contains: () => false,
    getClientRects: () => (chatFolded ? [] : [{}]),
  };
  const fakeDoc = {
    get activeElement() {
      return editorFocused ? editorEl : null;
    },
    querySelector(sel) {
      if (sel.includes("editor-kit-container")) return editorEl;
      if (sel.includes("chat_room_fold")) return chatFolded ? {} : null;
      return null;
    },
    getElementById: () => null,
  };

  const sender = createChatSender({
    doc: fakeDoc,
    now: () => clock,
    rateLimiter: createTokenBucket({ capacity: 3, refillIntervalMs: 1000, minGapMs: 0, now: () => clock }),
    autoRateLimiter: createTokenBucket({ capacity: 2, refillIntervalMs: 5000, minGapMs: 3000, now: () => clock }),
  });

  const recorded = [];
  sender.registerHistoryRecorder((text) => recorded.push(text));

  // 注册 Tier 1（模拟失败降级）与 Tier 2（成功）
  const tierLog = [];
  sender.registerSenderTier(10, "fiber", async (t) => {
    tierLog.push(`fiber:${t}`);
    return false;
  });
  sender.registerSenderTier(20, "slate-paste", async (t) => {
    tierLog.push(`paste:${t}`);
    return true;
  });

  // 注册小尾巴钩子
  sender.registerBeforeSendHook(10, "tail", (text) => `${text} [尾巴]`);

  // BUG-7 验证：默认 record=false，不记入手动历史
  const ok1 = await sender.sendChat("666", { source: "plus1" });
  assert.equal(ok1, true);
  assert.deepEqual(tierLog, ["fiber:666 [尾巴]", "paste:666 [尾巴]"]);
  assert.deepEqual(recorded, []);

  // 显式 record: true 且 bypassHooks: true
  const ok2 = await sender.sendChat("手发", { record: true, bypassHooks: true, source: "manual" });
  assert.equal(ok2, true);
  assert.deepEqual(recorded, ["手发"]);

  // 草稿礼让守卫：输入框有草稿或聚焦时，自动场控发送必须礼让跳过
  editorText = "用户正在打字";
  const rDraft = await sender.sendChatDetailed("自动欢迎", { source: "enterWelcome" });
  assert.equal(rDraft.ok, false);
  assert.equal(rDraft.reason, "draft_active");
  editorText = "";

  // 折叠态守卫：自动发送绝不强行展开折叠评论区
  chatFolded = true;
  const rFold = await sender.sendChatDetailed("自动谢礼", { source: "giftThanks", allowExpand: true });
  assert.equal(rFold.ok, false);
  assert.equal(rFold.reason, "chat_collapsed");
  chatFolded = false;

  // 自动发送共享令牌桶最小间隔 3000ms 限制
  const rAuto1 = await sender.sendChatDetailed("自动1", { source: "autoReply" });
  assert.equal(rAuto1.ok, true);
  const rAuto2 = await sender.sendChatDetailed("自动2", { source: "autoReply" });
  assert.equal(rAuto2.ok, false);
  assert.equal(rAuto2.reason, "rate_limited");
  clock += 3500;
  const rAuto3 = await sender.sendChatDetailed("自动3", { source: "autoReply" });
  assert.equal(rAuto3.ok, true);
});

test("Defect #7-core 回归：chatSender source='loop' 独立令牌桶支持显式 minGapMs（>=1000ms 钳位、省略默认 3000ms，不干扰其他自动来源）", async () => {
  let clock = 50000;
  const sender = createChatSender({ doc: null, now: () => clock });
  const sent = [];
  sender.registerSenderTier(10, "mock", async (text) => {
    sent.push(text);
    return true;
  });

  // 1. source="loop" 传入 minGapMs: 1200 -> 1199ms 时限频，满 1200ms 放行，且持续高频发送不被 autoBucket 4000ms 补充周期饿死
  const l1 = await sender.sendChatDetailed("循环1", { source: "loop", minGapMs: 1200 });
  assert.equal(l1.ok, true);

  clock += 1199;
  assert.equal(sender.canSendNow({ source: "loop", minGapMs: 1200 }), false);
  const lBlocked = await sender.sendChatDetailed("循环2-早", { source: "loop", minGapMs: 1200 });
  assert.equal(lBlocked.ok, false);
  assert.equal(lBlocked.reason, "rate_limited");

  clock += 1; // 累计 +1200ms
  assert.equal(sender.canSendNow({ source: "loop", minGapMs: 1200 }), true);
  const l2 = await sender.sendChatDetailed("循环2", { source: "loop", minGapMs: 1200 });
  assert.equal(l2.ok, true);

  // 连续 5 轮 1200ms 均可持续发送（超过初始 capacity=3，验证 loopBucket 独立补给）
  for (let i = 3; i <= 7; i += 1) {
    clock += 1200;
    const res = await sender.sendChatDetailed(`循环${i}`, { source: "loop", minGapMs: 1200 });
    assert.equal(res.ok, true, `第 ${i} 轮 1200ms 循环发送应成功`);
  }

  // 2. 传入小于 1000ms 的非法/过小 minGapMs（如 300 / 0 / -100）必须硬钳位到 1000ms
  clock += 5000;
  const c1 = await sender.sendChatDetailed("钳位1", { source: "loop", minGapMs: 300 });
  assert.equal(c1.ok, true);

  clock += 999;
  assert.equal(sender.canSendNow({ source: "loop", minGapMs: 300 }), false);
  const cBlocked1 = await sender.sendChatDetailed("钳位-早1", { source: "loop", minGapMs: 300 });
  assert.equal(cBlocked1.ok, false);
  assert.equal(cBlocked1.reason, "rate_limited");

  const cBlocked0 = await sender.sendChatDetailed("钳位-早0", { source: "loop", minGapMs: 0 });
  assert.equal(cBlocked0.ok, false);
  assert.equal(cBlocked0.reason, "rate_limited");

  const cBlockedNeg = await sender.sendChatDetailed("钳位-早负", { source: "loop", minGapMs: -500 });
  assert.equal(cBlockedNeg.ok, false);
  assert.equal(cBlockedNeg.reason, "rate_limited");

  clock += 1; // 累计 +1000ms
  assert.equal(sender.canSendNow({ source: "loop", minGapMs: 300 }), true);
  const c2 = await sender.sendChatDetailed("钳位2", { source: "loop", minGapMs: 300 });
  assert.equal(c2.ok, true);

  // 3. source="loop" 省略 minGapMs 时默认仍为 3000ms
  clock += 5000;
  const d1 = await sender.sendChatDetailed("默认1", { source: "loop" });
  assert.equal(d1.ok, true);
  clock += 2000;
  const dBlocked = await sender.sendChatDetailed("默认-早", { source: "loop" });
  assert.equal(dBlocked.ok, false);
  assert.equal(dBlocked.reason, "rate_limited");
  clock += 1000; // 累计 +3000ms
  const d2 = await sender.sendChatDetailed("默认2", { source: "loop" });
  assert.equal(d2.ok, true);

  // 4. 其他自动来源（如 autoReply）保持独立 autoBucket 与 >=3000ms 默认限频
  const a1 = await sender.sendChatDetailed("自动回复1", { source: "autoReply" });
  assert.equal(a1.ok, true);
  clock += 1500;
  const aBlocked = await sender.sendChatDetailed("自动回复-早", { source: "autoReply" });
  assert.equal(aBlocked.ok, false);
  assert.equal(aBlocked.reason, "rate_limited");
  clock += 1500; // 累计 +3000ms
  const a2 = await sender.sendChatDetailed("自动回复2", { source: "autoReply" });
  assert.equal(a2.ok, true);

  assert.equal(sent.length, 13);
});

test("danmakuBridge: 预处理器优先级/聚合消耗、样式覆写合并与 signal 自动清理", () => {
  const bridge = createDanmakuBridge();
  const ac = new AbortController();

  bridge.registerPreprocessor(
    (item) => ({ ...item, text: item.text.trim() }),
    { id: "trim", priority: 10, signal: ac.signal }
  );
  bridge.registerPreprocessor(
    (item) => (item.text === "刷屏" ? { action: "consume" } : item),
    { id: "combo", priority: 20 }
  );

  const pass = bridge.runPreprocessors({ text: "  好听  ", color: "#fff" });
  assert.equal(pass.drop, false);
  assert.equal(pass.item.text, "好听");

  const consumed = bridge.runPreprocessors({ text: "  刷屏  " });
  assert.equal(consumed.drop, true);
  assert.equal(consumed.action, "consume");

  // 样式覆写按 priority 合并
  bridge.registerStyleOverride({ fontSize: 24, stripBackground: true }, { priority: 10 });
  bridge.registerStyleOverride((base) => ({ fontSize: base.fontSize + 4, color: "#fff" }), {
    priority: 20,
    signal: ac.signal,
  });

  assert.deepEqual(bridge.getStyleOverrides({ fontSize: 20, opacity: 0.8 }), {
    fontSize: 28,
    opacity: 0.8,
    stripBackground: true,
    color: "#fff",
  });

  // signal 中止后对应预处理器与样式覆写自动卸除
  ac.abort();
  assert.deepEqual(bridge.getStyleOverrides({ fontSize: 20 }), {
    fontSize: 24,
    stripBackground: true,
  });
});
