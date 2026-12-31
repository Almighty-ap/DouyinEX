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
import {
  createChatObserver,
  collectChatItemsFromNode,
  collectEnclosingChatItem,
} from "../src/core/chatObserver.js";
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

test("chatSender: 异步串行互斥锁防止并发写穿共享输入框，且发送失败绝不提前扣减令牌桶", async () => {
  let clock = 10000;
  const events = [];
  let inFlight = 0;
  let maxConcurrent = 0;
  let shouldSucceed = false;

  const sender = createChatSender({ doc: null, now: () => clock });

  // 1. 无 Tier（no_tier）失败：绝不扣减 autoBucket/loopBucket
  const noTierRes = await sender.sendChatDetailed("无通道", { source: "autoReply" });
  assert.equal(noTierRes.ok, false);
  assert.equal(noTierRes.reason, "no_tier");
  assert.equal(sender.canSendNow({ source: "autoReply" }), true);

  // 2. 所有 Tier 失败（all_tiers_failed）：绝不扣减令牌或锁死 3s
  sender.registerSenderTier(10, "flaky", async (text) => {
    inFlight += 1;
    maxConcurrent = Math.max(maxConcurrent, inFlight);
    events.push(`start:${text}`);
    await new Promise((r) => setTimeout(r, 15));
    events.push(`end:${text}`);
    inFlight -= 1;
    return shouldSucceed;
  });

  const failRes = await sender.sendChatDetailed("首次失败", { source: "autoReply" });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.reason, "all_tiers_failed");
  assert.equal(sender.canSendNow({ source: "autoReply" }), true, "失败后不应锁死 3s 冷却");

  // 紧接着（clock 未推进）恢复成功即可立即发出
  shouldSucceed = true;
  const okAfterFail = await sender.sendChatDetailed("立即重试成功", { source: "autoReply" });
  assert.equal(okAfterFail.ok, true);
  // 真实成功后才进入 3s 冷却
  assert.equal(sender.canSendNow({ source: "autoReply" }), false);

  // 3. 并发调用 sendChat（manual / +1 / lottery）严格串行执行，永不交错写共享输入框
  events.length = 0;
  maxConcurrent = 0;
  const [rA, rB, rC] = await Promise.all([
    sender.sendChatDetailed("消息A", { source: "manual" }),
    sender.sendChatDetailed("消息B", { source: "plus1" }),
    sender.sendChatDetailed("消息C", { source: "lottery" }),
  ]);
  assert.equal(rA.ok, true);
  assert.equal(rB.ok, true);
  assert.equal(rC.ok, true);
  assert.equal(maxConcurrent, 1);
  assert.deepEqual(events, [
    "start:消息A",
    "end:消息A",
    "start:消息B",
    "end:消息B",
    "start:消息C",
    "end:消息C",
  ]);

  // 4. 排队期间若草稿变为活跃，获取锁后重新校验必须礼让跳过
  let draftActive = false;
  const gatedSender = createChatSender({
    doc: {
      activeElement: null,
      querySelector(sel) {
        if (sel.includes("editor-kit-container")) {
          return {
            get innerText() {
              return draftActive ? "用户草稿" : "";
            },
            contains: () => false,
            getClientRects: () => [{}],
          };
        }
        return null;
      },
      getElementById: () => null,
    },
    now: () => clock,
  });
  gatedSender.registerSenderTier(10, "slow", async (text) => {
    await new Promise((r) => setTimeout(r, 15));
    if (text === "先发手动") draftActive = true;
    return true;
  });
  const [m1, a1] = await Promise.all([
    gatedSender.sendChatDetailed("先发手动", { source: "manual" }),
    gatedSender.sendChatDetailed("随后自动", { source: "loop" }),
  ]);
  assert.equal(m1.ok, true);
  assert.equal(a1.ok, false);
  assert.equal(a1.reason, "draft_active");
});

test("chatObserver: 共享懒加载 MutationObserver（全员失活自动断开、单批去重分发、列表重建通知与彻底清理）", () => {
  const createdObservers = [];
  class FakeMO {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.opts = null;
      this.disconnected = false;
      createdObservers.push(this);
    }
    observe(target, opts) {
      this.target = target;
      this.opts = opts;
      this.disconnected = false;
    }
    disconnect() {
      this.disconnected = true;
    }
    emit(records) {
      if (!this.disconnected) this.cb(records);
    }
  }

  let intervalCb = null;
  let clearedCount = 0;
  const makeItem = (id) => ({
    nodeType: 1,
    id,
    isConnected: true,
    matches: (s) => s === ".webcast-chatroom___item",
    closest: (s) => (s === ".webcast-chatroom___item" ? null : null),
    querySelectorAll: () => [],
  });
  const item1 = makeItem("i1");
  const item2 = makeItem("i2");
  const innerSpan = {
    nodeType: 1,
    isConnected: true,
    matches: () => false,
    closest: (s) => (s === ".webcast-chatroom___item" ? item1 : null),
    querySelectorAll: () => [],
  };
  const textNode = { nodeType: 3, parentElement: innerSpan };

  let currentList = { nodeType: 1, id: "list1", isConnected: true };
  const fakeDoc = {
    querySelector: (s) => (s === ".webcast-chatroom___list" ? currentList : null),
  };

  const obs = createChatObserver({
    doc: fakeDoc,
    MutationObserverCtor: FakeMO,
    setIntervalFn: (fn) => {
      intervalCb = fn;
      return 42;
    },
    clearIntervalFn: () => {
      intervalCb = null;
      clearedCount += 1;
    },
  });

  // 1. 全员失活时绝不挂载 MutationObserver
  let sub1Active = false;
  let sub2Active = false;
  const got1 = [];
  const got2 = [];
  const listEvents = [];

  const unsub1 = obs.subscribe({
    id: "sub1",
    isActive: () => sub1Active,
    onItems: (items) => got1.push(Array.from(items).map((n) => n.id)),
    onListChange: (el) => listEvents.push(`sub1:${el?.id || "null"}`),
  });
  const unsub2 = obs.subscribe({
    id: "sub2",
    isActive: () => sub2Active,
    onItems: (items) => got2.push(Array.from(items).map((n) => n.id)),
  });

  assert.equal(obs.getStats().observing, false);
  assert.equal(createdObservers.length, 0);
  assert.deepEqual(listEvents, ["sub1:list1"]);

  // 2. 任一订阅者激活 + refresh -> 挂载唯一 MutationObserver
  sub1Active = true;
  obs.refresh();
  assert.equal(obs.getStats().observing, true);
  assert.equal(createdObservers.length, 1);
  assert.deepEqual(createdObservers[0].opts, {
    childList: true,
    subtree: true,
    characterData: true,
  });

  // 3. 单批多条 mutation 仅去重收集一次，并仅分发给活跃订阅者
  createdObservers[0].emit([
    { type: "characterData", target: textNode },
    { type: "childList", target: innerSpan, addedNodes: [item1, item2] },
  ]);
  assert.deepEqual(got1, [["i1", "i2"]]);
  assert.deepEqual(got2, []);
  assert.equal(obs.getStats().batchCount, 1);

  // 4. 全部失活 + refresh -> 自动 disconnect
  sub1Active = false;
  obs.refresh();
  assert.equal(obs.getStats().observing, false);
  assert.equal(createdObservers[0].disconnected, true);

  // 5. 列表 DOM 重建时自动重绑并通知 onListChange
  sub2Active = true;
  currentList = { nodeType: 1, id: "list2", isConnected: true };
  intervalCb();
  assert.equal(obs.getStats().observing, true);
  assert.equal(createdObservers.length, 2);
  assert.equal(createdObservers[1].target, currentList);
  assert.deepEqual(listEvents, ["sub1:list1", "sub1:list2"]);

  // 6. 退订完所有订阅者 -> 自动停掉 poller 与 observer
  unsub1();
  unsub2();
  assert.equal(obs.getStats().observing, false);
  assert.equal(obs.getStats().polling, false);
  assert.equal(clearedCount, 1);
  obs.destroy();
});

test("chatObserver: includeSecondaryLists opt-in（默认隔离 list #1、晚挂载补发、替换断开与彻底清理）", () => {
  const createdObservers = [];
  class FakeMO {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.disconnected = false;
      createdObservers.push(this);
    }
    observe(target) {
      this.target = target;
      this.disconnected = false;
    }
    disconnect() {
      this.disconnected = true;
    }
    emit(records) {
      if (!this.disconnected) this.cb(records);
    }
  }

  let intervalCb = null;
  const makeItem = (id) => ({
    nodeType: 1,
    id,
    isConnected: true,
    matches: (s) => s === ".webcast-chatroom___item",
    closest: () => null,
    querySelectorAll: () => [],
  });
  const secInitialItem = makeItem("sec-init");
  const secDynItem = makeItem("sec-dyn");
  const primaryItem = makeItem("prim-1");

  const list0 = { nodeType: 1, id: "list0", isConnected: true, querySelectorAll: () => [] };
  const list1 = {
    nodeType: 1,
    id: "list1",
    isConnected: true,
    querySelectorAll: (s) => (s === ".webcast-chatroom___item" ? [secInitialItem] : []),
  };
  let allLists = [list0];

  const fakeDoc = {
    querySelector: (s) => (s === ".webcast-chatroom___list" ? allLists[0] || null : null),
    querySelectorAll: (s) => (s === ".webcast-chatroom___list" ? allLists : []),
  };

  const obs = createChatObserver({
    doc: fakeDoc,
    MutationObserverCtor: FakeMO,
    setIntervalFn: (fn) => {
      intervalCb = fn;
      return 7;
    },
    clearIntervalFn: () => {
      intervalCb = null;
    },
  });

  const defaultGot = [];
  const optInGot = [];
  let optInActive = false;

  const unsubDefault = obs.subscribe({
    id: "default-sub",
    isActive: () => true,
    onItems: (items, src) => defaultGot.push({ src: src?.id, ids: Array.from(items).map((n) => n.id) }),
  });
  const unsubOptIn = obs.subscribe({
    id: "optin-sub",
    includeSecondaryLists: true,
    isActive: () => optInActive,
    onItems: (items, src) => optInGot.push({ src: src?.id, ids: Array.from(items).map((n) => n.id) }),
  });

  // list #1 挂载但 opt-in 订阅者失活：不得挂次级 observer
  allLists = [list0, list1];
  intervalCb();
  assert.equal(obs.getStats().secondaryObserverCount, 0);
  assert.equal(createdObservers.length, 1);

  // opt-in 订阅者激活 + refresh：挂载 list #1 observer 并补发初始条目（默认订阅者隔离不受干扰）
  optInActive = true;
  obs.refresh();
  assert.equal(obs.getStats().secondaryObserverCount, 1);
  assert.equal(createdObservers.length, 2);
  assert.equal(createdObservers[1].target, list1);
  assert.deepEqual(defaultGot, []);
  assert.deepEqual(optInGot, [{ src: "list1", ids: ["sec-init"] }]);

  // list #1 动态新增条目：仅分发给 opt-in 订阅者，绝不对父容器 m.target === list1 向下全扫旧条目 sec-init
  createdObservers[1].emit([{ type: "childList", target: list1, addedNodes: [secDynItem] }]);
  assert.deepEqual(defaultGot, []);
  assert.deepEqual(optInGot, [
    { src: "list1", ids: ["sec-init"] },
    { src: "list1", ids: ["sec-dyn"] },
  ]);

  // list #0 变更仍正常分发给双方
  createdObservers[0].emit([{ type: "childList", target: list0, addedNodes: [primaryItem] }]);
  assert.deepEqual(defaultGot, [{ src: "list0", ids: ["prim-1"] }]);
  assert.deepEqual(optInGot[2], { src: "list0", ids: ["prim-1"] });

  // list #1 被替换为 list1b：旧次级 observer 必须断开，新次级 observer 自动挂载
  const list1b = { nodeType: 1, id: "list1b", isConnected: true, querySelectorAll: () => [] };
  allLists = [list0, list1b];
  intervalCb();
  assert.equal(createdObservers[1].disconnected, true);
  assert.equal(obs.getStats().secondaryObserverCount, 1);
  assert.equal(createdObservers[2].target, list1b);

  // opt-in 退订：次级 observer 立即断开，默认主列表 observer 保持运行
  unsubOptIn();
  assert.equal(createdObservers[2].disconnected, true);
  assert.equal(obs.getStats().secondaryObserverCount, 0);
  assert.equal(obs.getStats().observing, true);

  unsubDefault();
  assert.equal(obs.getStats().observing, false);
  obs.destroy();
});

test("chatObserver: m.target 父容器隔离（仅派发新增条目、纯移除 0 派发、item 内部增删与 characterData 仅派发单条）", () => {
  const createdObservers = [];
  class FakeMO {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.disconnected = false;
      createdObservers.push(this);
    }
    observe(target) {
      this.target = target;
      this.disconnected = false;
    }
    disconnect() {
      this.disconnected = true;
    }
    emit(records) {
      if (!this.disconnected) this.cb(records);
    }
  }

  const makeItem = (id) => ({
    nodeType: 1,
    id,
    isConnected: true,
    matches: (s) => s === ".webcast-chatroom___item",
    closest: () => null,
    querySelectorAll: () => [],
  });

  const oldItem1 = makeItem("old-1");
  const oldItem2 = makeItem("old-2");
  const newItem1 = makeItem("new-1");
  const newItem2 = makeItem("new-2");
  const newItem3 = makeItem("new-3");

  let listQsaCalls = 0;
  let itemsBoxQsaCalls = 0;
  const list0 = {
    nodeType: 1,
    id: "list0",
    isConnected: true,
    matches: () => false,
    closest: () => null,
    querySelectorAll: (s) => {
      listQsaCalls += 1;
      return s === ".webcast-chatroom___item" ? [oldItem1, oldItem2, newItem1] : [];
    },
  };
  const itemsBox = {
    nodeType: 1,
    id: "items-box",
    isConnected: true,
    matches: () => false,
    closest: () => null,
    querySelectorAll: (s) => {
      itemsBoxQsaCalls += 1;
      return s === ".webcast-chatroom___item" ? [oldItem1, oldItem2, newItem1] : [];
    },
  };
  const addedWrapper = {
    nodeType: 1,
    id: "wrapper",
    isConnected: true,
    matches: () => false,
    closest: () => null,
    querySelectorAll: (s) => (s === ".webcast-chatroom___item" ? [newItem2, newItem3] : []),
  };
  const oldItem1Inner = {
    nodeType: 1,
    id: "old-1-inner",
    isConnected: true,
    matches: () => false,
    closest: (s) => (s === ".webcast-chatroom___item" ? oldItem1 : null),
    querySelectorAll: () => [],
  };
  const badgeSpan = {
    nodeType: 1,
    id: "badge",
    isConnected: true,
    matches: () => false,
    closest: (s) => (s === ".webcast-chatroom___item" ? oldItem1 : null),
    querySelectorAll: () => [],
  };
  const oldItem2Inner = {
    nodeType: 1,
    id: "old-2-inner",
    isConnected: true,
    matches: () => false,
    closest: (s) => (s === ".webcast-chatroom___item" ? oldItem2 : null),
    querySelectorAll: () => [],
  };
  const nestedText = { nodeType: 3, parentElement: oldItem2Inner };
  const directText = { nodeType: 3, parentElement: oldItem2 };
  const strayText = { nodeType: 3, parentElement: itemsBox };

  const fakeDoc = {
    querySelector: (s) => (s === ".webcast-chatroom___list" ? list0 : null),
    querySelectorAll: (s) => (s === ".webcast-chatroom___list" ? [list0] : []),
  };

  const obs = createChatObserver({
    doc: fakeDoc,
    MutationObserverCtor: FakeMO,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });

  const dispatches = [];
  const unsub = obs.subscribe({
    id: "sub",
    isActive: () => true,
    onItems: (items) => dispatches.push(Array.from(items).map((n) => n.id)),
  });

  assert.equal(createdObservers.length, 1);
  const mo = createdObservers[0];

  // 1. 主列表父容器新增 1 条节点：只派发新增条目，绝不对 list0 调用 querySelectorAll 扫兄弟旧条目
  mo.emit([{ type: "childList", target: list0, addedNodes: [newItem1], removedNodes: [] }]);
  assert.deepEqual(dispatches, [["new-1"]]);
  assert.equal(listQsaCalls, 0);

  // 2. items 父容器新增包裹多个新条目的容器：仅向下收集新增子树，绝不扫 itemsBox 旧兄弟
  mo.emit([{ type: "childList", target: itemsBox, addedNodes: [addedWrapper], removedNodes: [] }]);
  assert.deepEqual(dispatches, [["new-1"], ["new-2", "new-3"]]);
  assert.equal(itemsBoxQsaCalls, 0);

  // 3. 父容器仅删除节点（addedNodes 为空）：派发次数为 0，batchCount 不增长
  const batchesBeforeRemove = obs.getStats().batchCount;
  mo.emit([
    { type: "childList", target: list0, addedNodes: [], removedNodes: [oldItem1] },
    { type: "childList", target: itemsBox, addedNodes: [], removedNodes: [oldItem2] },
  ]);
  assert.equal(dispatches.length, 2);
  assert.equal(obs.getStats().batchCount, batchesBeforeRemove);
  assert.equal(listQsaCalls, 0);
  assert.equal(itemsBoxQsaCalls, 0);

  // 4. item 内部子节点新增/删除：仅派发该单条 item
  mo.emit([{ type: "childList", target: oldItem1, addedNodes: [badgeSpan], removedNodes: [] }]);
  mo.emit([{ type: "childList", target: oldItem1Inner, addedNodes: [], removedNodes: [badgeSpan] }]);
  assert.deepEqual(dispatches.slice(2), [["old-1"], ["old-1"]]);

  // 5. item 内部 characterData（嵌套元素下与直接挂在 item 下）：仅派发该单条 item
  mo.emit([{ type: "characterData", target: nestedText }]);
  mo.emit([{ type: "characterData", target: directText }]);
  assert.deepEqual(dispatches.slice(4), [["old-2"], ["old-2"]]);

  // 6. 非 item 容器下的游离文本 characterData：0 派发且不触发父容器 querySelectorAll
  mo.emit([{ type: "characterData", target: strayText }]);
  assert.equal(dispatches.length, 6);
  assert.equal(itemsBoxQsaCalls, 0);

  // 7. 直接校验导出辅助函数语义：collectChatItemsFromNode 默认收集子树，collectEnclosingChatItem 永不扫后代
  const fromSubtree = new Set();
  collectChatItemsFromNode(addedWrapper, fromSubtree);
  assert.deepEqual(
    Array.from(fromSubtree).map((n) => n.id),
    ["new-2", "new-3"]
  );
  const enclosingOnly = new Set();
  collectEnclosingChatItem(itemsBox, enclosingOnly);
  assert.equal(enclosingOnly.size, 0);
  assert.equal(itemsBoxQsaCalls, 0);

  unsub();
  obs.destroy();
});

test("chatObserver: includeSecondaryLists 动态谓词函数（false 不挂、true->false 经 refresh 断开、异常兜底与全退订清理）", () => {
  const createdObservers = [];
  class FakeMO {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.disconnected = false;
      createdObservers.push(this);
    }
    observe(target) {
      this.target = target;
      this.disconnected = false;
    }
    disconnect() {
      this.disconnected = true;
    }
    emit(records) {
      if (!this.disconnected) this.cb(records);
    }
  }

  const makeItem = (id) => ({
    nodeType: 1,
    id,
    isConnected: true,
    matches: (s) => s === ".webcast-chatroom___item",
    closest: () => null,
    querySelectorAll: () => [],
  });
  const secInit = makeItem("sec-init");
  const secDyn = makeItem("sec-dyn");
  const primItem = makeItem("prim-1");

  const list0 = { nodeType: 1, id: "list0", isConnected: true, querySelectorAll: () => [] };
  const list1 = {
    nodeType: 1,
    id: "list1",
    isConnected: true,
    querySelectorAll: (s) => (s === ".webcast-chatroom___item" ? [secInit] : []),
  };
  const fakeDoc = {
    querySelector: (s) => (s === ".webcast-chatroom___list" ? list0 : null),
    querySelectorAll: (s) => (s === ".webcast-chatroom___list" ? [list0, list1] : []),
  };

  let clearedCount = 0;
  const obs = createChatObserver({
    doc: fakeDoc,
    MutationObserverCtor: FakeMO,
    setIntervalFn: () => 99,
    clearIntervalFn: () => {
      clearedCount += 1;
    },
  });

  let wantSecondary = false;
  const dynGot = [];
  const brokenGot = [];

  const unsubDyn = obs.subscribe({
    id: "dyn-sub",
    isActive: () => true,
    includeSecondaryLists: () => wantSecondary,
    onItems: (items, src) => dynGot.push({ src: src?.id, ids: Array.from(items).map((n) => n.id) }),
  });
  const unsubBroken = obs.subscribe({
    id: "broken-sub",
    isActive: () => true,
    includeSecondaryLists: () => {
      throw new Error("predicate boom");
    },
    onItems: (items, src) => brokenGot.push({ src: src?.id, ids: Array.from(items).map((n) => n.id) }),
  });

  // 1. 谓词返回 false（以及抛错兜底为 false）：仅挂主列表 observer，不挂次级 observer
  assert.equal(obs.getStats().observing, true);
  assert.equal(obs.getStats().secondaryObserverCount, 0);
  assert.equal(createdObservers.length, 1);
  assert.equal(createdObservers[0].target, list0);

  // 主列表仍正常分发给两个订阅者
  createdObservers[0].emit([{ type: "childList", target: list0, addedNodes: [primItem] }]);
  assert.deepEqual(dynGot, [{ src: "list0", ids: ["prim-1"] }]);
  assert.deepEqual(brokenGot, [{ src: "list0", ids: ["prim-1"] }]);

  // 2. false -> true + refresh：自动挂载 list #1 并仅补发给 dyn-sub
  wantSecondary = true;
  obs.refresh();
  assert.equal(obs.getStats().secondaryObserverCount, 1);
  assert.equal(createdObservers.length, 2);
  assert.equal(createdObservers[1].target, list1);
  assert.deepEqual(dynGot[1], { src: "list1", ids: ["sec-init"] });
  assert.equal(brokenGot.length, 1);

  // list #1 动态新增：仅派发新增条目给 dyn-sub
  createdObservers[1].emit([{ type: "childList", target: list1, addedNodes: [secDyn] }]);
  assert.deepEqual(dynGot[2], { src: "list1", ids: ["sec-dyn"] });
  assert.equal(brokenGot.length, 1);

  // 3. true -> false + refresh：次级 observer 自动断开，主列表保持观察
  wantSecondary = false;
  obs.refresh();
  assert.equal(createdObservers[1].disconnected, true);
  assert.equal(obs.getStats().secondaryObserverCount, 0);
  assert.equal(obs.getStats().observing, true);
  assert.equal(createdObservers[0].disconnected, false);

  // 4. 再次开启后若谓词翻回 false 但尚未 refresh，次级变更到达也会立即自断且 0 派发
  wantSecondary = true;
  obs.refresh();
  assert.equal(obs.getStats().secondaryObserverCount, 1);
  assert.equal(createdObservers.length, 3);
  const countBeforeFlip = dynGot.length;
  wantSecondary = false;
  createdObservers[2].emit([{ type: "childList", target: list1, addedNodes: [secDyn] }]);
  assert.equal(createdObservers[2].disconnected, true);
  assert.equal(obs.getStats().secondaryObserverCount, 0);
  assert.equal(dynGot.length, countBeforeFlip);

  // 5. 全员退订后彻底清理 poller、主/次级 observer 与 listEl 缓存
  wantSecondary = true;
  obs.refresh();
  assert.equal(obs.getStats().secondaryObserverCount, 1);
  unsubDyn();
  unsubBroken();
  assert.equal(createdObservers[3].disconnected, true);
  assert.equal(createdObservers[0].disconnected, true);
  assert.equal(obs.getStats().secondaryObserverCount, 0);
  assert.equal(obs.getStats().observing, false);
  assert.equal(obs.getStats().polling, false);
  assert.equal(obs.getListElement(), null);
  assert.equal(clearedCount, 1);

  obs.destroy();
});
