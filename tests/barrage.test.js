import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  extractBarrage,
  getLaneCount,
  DM_AREAS,
  DM_AREA_DEFAULT,
  resolveArea,
  speedLevelToPps,
  DM_SPEED_DEFAULT,
  DM_SPEED_MIN,
  DM_SPEED_MAX,
  DM_SPEED_MS_MIN,
  DM_SPEED_MS_MAX,
  DM_SPEED_MS_DEFAULT,
  clampSpeedMs,
  pickLane,
  clampActionsOffset,
  resolveDanmakuStyle,
  createDanmakuHoverController,
  OVERLAP_WAIT_MS,
  OVERLAP_DROP_MS,
} from "../src/lib/barrage.js";
import { createDanmakuBridge } from "../src/core/danmakuBridge.js";

test("extractBarrage 拼接文字、识别图片与自己发的弹幕", () => {
  const b = extractBarrage({
    id: 123,
    content: [
      { type: "text", text: "不如" },
      { type: "text", text: "友人一根 " },
      { type: "image", src: "https://x/y.png" },
    ],
  });
  assert.equal(b.id, "123");
  assert.equal(b.text, "不如友人一根");
  assert.equal(b.hasImage, true);
  assert.equal(b.isSelf, false);
  assert.equal(b.isGift, false);
  assert.equal(extractBarrage({ content: [], borderWidth: 1 }).isSelf, true);
  assert.equal(
    extractBarrage({
      content: [
        { type: "image", src: "https://x/gift.png" },
        { type: "text", text: "Melody. 送出粉丝团灯牌 x 1" },
      ],
    }).isGift,
    true
  );
});

test("extractBarrage 容忍异常入参", () => {
  assert.equal(extractBarrage(undefined).text, "");
  assert.equal(extractBarrage({ content: "x" }).text, "");
  assert.equal(extractBarrage({ content: [null, { type: "text" }] }).text, "");
});

test("getLaneCount 按 maxHeightRate 限制轨道数", () => {
  assert.equal(getLaneCount({ height: 807, channelHeight: 40, maxHeightRate: 0.5 }), 10);
  assert.equal(getLaneCount({ height: 807, channelHeight: 40 }), 20);
  assert.equal(getLaneCount({ height: 30, channelHeight: 40, maxHeightRate: 0.5 }), 1);
  assert.equal(getLaneCount({}), 1);
});

test("resolveArea 返回预设比例，未知值与缺省一律回退上半屏", () => {
  assert.deepEqual(resolveArea("bottomHalf"), {
    key: "bottomHalf",
    label: "下半屏",
    start: 0.5,
    end: 1,
  });
  assert.equal(resolveArea(undefined).key, DM_AREA_DEFAULT);
  assert.equal(resolveArea("nope").key, "half");
  assert.equal(
    DM_AREAS.every((a) => a.start >= 0 && a.end <= 1 && a.end > a.start),
    true
  );
});

test("speedLevelToPps 档位越大越快，默认档等于抖音原生 240px/s", () => {
  assert.equal(speedLevelToPps(DM_SPEED_DEFAULT), 240);
  assert.equal(speedLevelToPps(1), 96);
  for (let lv = DM_SPEED_MIN; lv < DM_SPEED_MAX; lv++) {
    assert.ok(speedLevelToPps(lv) < speedLevelToPps(lv + 1));
  }
  assert.equal(speedLevelToPps(99), speedLevelToPps(DM_SPEED_MAX));
  assert.equal(speedLevelToPps(-3), speedLevelToPps(DM_SPEED_MIN));
  assert.equal(speedLevelToPps("abc"), 240);
});

test("clampSpeedMs 夹取原生速度（毫秒/整屏）并回退默认", () => {
  assert.equal(clampSpeedMs(14400), 14400);
  assert.equal(clampSpeedMs(1), DM_SPEED_MS_MIN);
  assert.equal(clampSpeedMs(999999), DM_SPEED_MS_MAX);
  assert.equal(clampSpeedMs("abc"), DM_SPEED_MS_DEFAULT);
  assert.equal(clampSpeedMs(null), DM_SPEED_MS_DEFAULT);
  assert.equal(clampSpeedMs(-5), DM_SPEED_MS_DEFAULT);
});

test("pickLane 优先用已空出的轨道，没有空轨道才排队", () => {
  const now = 10000;
  assert.deepEqual(pickLane({ lanes: [5000, 12000] , now }), { lane: 0, startAt: now, drop: false });
  assert.deepEqual(pickLane({ lanes: [12000, 9000], now }), { lane: 1, startAt: now, drop: false });
  // 全占用：排到最早空出的轨道，等得不久就等（默认策略下 1.5 秒以内）
  assert.deepEqual(pickLane({ lanes: [11000, 30000], now }), { lane: 0, startAt: 11000, drop: false });
  assert.deepEqual(pickLane({ lanes: [now + OVERLAP_WAIT_MS], now }), {
    lane: 0,
    startAt: now + OVERLAP_WAIT_MS,
    drop: false,
  });
  assert.deepEqual(pickLane({ lanes: [], now }), { lane: 0, startAt: now, drop: false });
});

test("pickLane 默认策略：等超过 1.5 秒就立刻出发（允许重叠），不丢弹幕", () => {
  const now = 10000;
  assert.deepEqual(pickLane({ lanes: [now + OVERLAP_WAIT_MS + 1, now + 99999], now }), {
    lane: 0,
    startAt: now,
    drop: false,
  });
  // 开启「优先减少重叠」时不会立刻出发，而是继续等到轨道空出
  assert.deepEqual(pickLane({ lanes: [now + OVERLAP_WAIT_MS + 1], now, avoidOverlap: true }), {
    lane: 0,
    startAt: now + OVERLAP_WAIT_MS + 1,
    drop: false,
  });
});

test("pickLane 优先减少重叠时，等超过 4 秒的这条丢弃", () => {
  const now = 10000;
  assert.deepEqual(pickLane({ lanes: [now + OVERLAP_DROP_MS], now, avoidOverlap: true }), {
    lane: 0,
    startAt: now + OVERLAP_DROP_MS,
    drop: false,
  });
  assert.deepEqual(pickLane({ lanes: [now + OVERLAP_DROP_MS + 1], now, avoidOverlap: true }), {
    lane: 0,
    startAt: now + OVERLAP_DROP_MS + 1,
    drop: true,
  });
});

test("clampActionsOffset：操作行完全可见时不偏移", () => {
  const lay = { layerLeft: 0, layerRight: 1000, layerTop: 0, layerBottom: 600 };
  const off = clampActionsOffset({
    rowLeft: 300, rowTop: 114, rowWidth: 77, rowHeight: 20, rowBottom: 134, itemTop: 85, ...lay,
  });
  assert.deepEqual(off, { dx: 0, dy: 0 });
});

test("clampActionsOffset：弹幕左端飘出画面时，操作行贴左边缘", () => {
  const lay = { layerLeft: 0, layerRight: 1000, layerTop: 0, layerBottom: 600 };
  // 实测样本：弹幕左端 x=-26 时操作行落在 -20（+1 只露 11px）
  const off = clampActionsOffset({
    rowLeft: -20, rowTop: 114, rowWidth: 77, rowHeight: 20, rowBottom: 134, itemTop: 85, ...lay,
  });
  assert.deepEqual(off, { dx: 20, dy: 0 });
  // 左端整排都在画面外时，夹到左边缘（而不是继续往左跑）
  const far = clampActionsOffset({
    rowLeft: -400, rowTop: 114, rowWidth: 77, rowHeight: 20, rowBottom: 134, itemTop: 85, ...lay,
  });
  assert.deepEqual(far, { dx: 400, dy: 0 });
});

test("clampActionsOffset：弹幕刚进画面（操作行还在右边）时贴右边缘", () => {
  const lay = { layerLeft: 0, layerRight: 1000, layerTop: 0, layerBottom: 600 };
  const off = clampActionsOffset({
    rowLeft: 1010, rowTop: 114, rowWidth: 77, rowHeight: 20, rowBottom: 134, itemTop: 85, ...lay,
  });
  assert.deepEqual(off, { dx: -87, dy: 0 }); // 1000 - 77 - 1010
});

test("clampActionsOffset：下方放不下时翻到文字上方，两边都放不下则维持下方", () => {
  const bottomLane = clampActionsOffset({
    rowLeft: 300, rowTop: 584, rowWidth: 77, rowHeight: 20, rowBottom: 604,
    layerLeft: 0, layerRight: 1000, layerTop: 0, layerBottom: 600, itemTop: 555,
  });
  assert.deepEqual(bottomLane, { dx: 0, dy: -51 }); // 目标顶边 (555 - 20 - 2) 减去自然顶边 584
  const topLane = clampActionsOffset({
    rowLeft: 300, rowTop: 44, rowWidth: 77, rowHeight: 20, rowBottom: 64,
    layerLeft: 0, layerRight: 1000, layerTop: 0, layerBottom: 40, itemTop: 15,
  });
  assert.deepEqual(topLane, { dx: 0, dy: 0 });
});

test("BUG-9：MAX_ITEMS 裁切当前悬停弹幕时调用 cancelLeave 并清空状态，不误伤新悬停目标", () => {
  const timers = new Map();
  let nextTid = 1;
  const released = [];
  const entered = [];
  const layer = { id: "dyex-dm-layer" };
  const oldest = { id: "dm-1", isConnected: true };
  const newer = { id: "dm-2", isConnected: true };

  const ctrl = createDanmakuHoverController({
    graceMs: 180,
    isConnected: (el) => !!el?.isConnected,
    isPointerOver: (el) => el === newer,
    isFocused: () => true,
    onEnter: (el) => entered.push(el.id),
    onRelease: (el) => released.push(el.id),
    setTimer: (fn) => {
      const id = nextTid++;
      timers.set(id, fn);
      return id;
    },
    clearTimer: (id) => {
      timers.delete(id);
    },
  });

  // 1. 悬停 oldest 并滑出，挂起宽限定时器
  ctrl.begin(layer, oldest);
  assert.equal(ctrl.getHoverEl(), oldest);
  ctrl.scheduleEnd(layer, oldest);
  assert.equal(ctrl.hasPendingLeave(), true);
  assert.equal(timers.size, 1);

  // 2. MAX_ITEMS 满屏裁切 oldest：必须取消宽限定时器并释放悬停态
  assert.equal(ctrl.beforeRemove(layer, oldest), true);
  assert.equal(ctrl.hasPendingLeave(), false);
  assert.equal(timers.size, 0);
  assert.equal(ctrl.getHoverEl(), null);
  assert.deepEqual(released, ["dm-1"]);

  // 3. 用户立即悬停新弹幕 newer：由于旧定时器已取消，新悬停态稳定保持
  ctrl.begin(layer, newer);
  assert.equal(ctrl.getHoverEl(), newer);
  assert.deepEqual(entered, ["dm-1", "dm-2"]);
  for (const fn of timers.values()) fn();
  assert.equal(ctrl.getHoverEl(), newer);
});

test("Keepalive 安全：dropStale 通过注入的 isRealDocumentFocused 判定真实焦点", () => {
  let realFocused = true;
  const layer = { id: "dyex-dm-layer" };
  const item = { id: "dm-hover", isConnected: true };
  let releasedCount = 0;

  const ctrl = createDanmakuHoverController({
    isConnected: (el) => !!el?.isConnected,
    isPointerOver: () => true,
    isFocused: () => realFocused,
    onRelease: () => {
      releasedCount += 1;
    },
  });

  ctrl.begin(layer, item);
  assert.equal(ctrl.dropStale(layer), false);
  assert.equal(ctrl.getHoverEl(), item);

  // 窗口真实失焦（即使 Keepalive 伪造了 document.hasFocus() === true，isRealDocumentFocused() 仍为 false）
  realFocused = false;
  assert.equal(ctrl.dropStale(layer), true);
  assert.equal(ctrl.getHoverEl(), null);
  assert.equal(releasedCount, 1);
});

test("resolveDanmakuStyle 与 danmakuBridge：样式覆写与 suppress/consume 预处理协同", () => {
  const bridge = createDanmakuBridge();
  bridge.registerStyleOverride({
    fontSize: 28,
    opacity: 90,
    monoColor: "#00ff88",
    strokeWidth: 2,
    strokeColor: "#000",
    area: "top",
    stripBackground: true,
  });

  const baseStyle = {
    fontSize: 20,
    opacity: 0.8,
    speedMs: 14400,
    fallbackPps: 240,
    area: null,
    areaStart: 0,
    areaEnd: 0.5,
    color: "#fe2c55",
    stripBackground: false,
  };
  const merged = bridge.getStyleOverrides(baseStyle, { item: { text: "测试" } });
  const resolved = resolveDanmakuStyle(baseStyle, merged);

  assert.equal(resolved.fontSize, 28);
  assert.equal(resolved.opacity, 0.9);
  assert.equal(resolved.color, "#00ff88");
  assert.equal(resolved.areaStart, 0);
  assert.equal(resolved.areaEnd, 0.25);
  assert.equal(resolved.stripBackground, true);
  assert.ok(resolved.textShadow.includes("2px 2px 0 #000"));

  // 无描边开关支持
  const noStroke = resolveDanmakuStyle(baseStyle, { stroke: false });
  assert.equal(noStroke.textShadow, "none");

  // 预处理器支持 { suppress: true } 与 { action: "consume" }
  bridge.registerPreprocessor((it) => (it.text === "combo" ? { ...it, suppress: true } : it));
  const preSuppress = bridge.runPreprocessors({ text: "combo" });
  assert.equal(preSuppress.item.suppress, true);
});

test("Danmaku/Layer.js 结构不变量：ResizeObserver 尺寸缓存、rAF DocumentFragment 批处理与按需悬停巡检", () => {
  const layerSrc = readFileSync(new URL("../src/packages/Danmaku/Layer.js", import.meta.url), "utf8");
  assert.match(layerSrc, /ResizeObserver/, "应使用 ResizeObserver 缓存弹幕容器宽高");
  assert.match(layerSrc, /createDocumentFragment/, "应使用 DocumentFragment 批量挂载新弹幕");
  assert.match(layerSrc, /requestAnimationFrame/, "应按 rAF 批处理 write-read-write 消除逐条回流");
  assert.doesNotMatch(
    layerSrc,
    /el\.querySelectorAll\("img"\)\.length/,
    "应直接复用 parts 循环计数的 imgCount，避免重复 querySelectorAll"
  );
  assert.doesNotMatch(
    layerSrc,
    /const\s+hoverId\s*=\s*registerInterval\(dropStaleHover,\s*250\)/,
    "250ms 悬停失焦巡检应仅在悬停激活期间运行，不得常驻空转"
  );
  assert.match(layerSrc, /startHoverTimer\(\)/);
  assert.match(layerSrc, /stopHoverTimer\(\)/);
});
