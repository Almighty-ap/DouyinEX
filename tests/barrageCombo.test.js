import test from "node:test";
import assert from "node:assert/strict";
import {
  COMBO_FONT_HARD_CAP,
  COMBO_MAX_FONT_MIN,
  STRONG_TEXT_SHADOW,
  normalizeComboKey,
  calcComboFontSize,
  getComboHeatLevel,
  formatComboBadge,
  createComboTracker,
  normalizeHexColor,
  mapCustomAreaToPreset,
  buildDanmakuStyleOverride,
} from "../src/lib/barrageCombo.js";
import { resolveDanmakuStyle } from "../src/lib/barrage.js";
import { createDanmakuBridge } from "../src/core/danmakuBridge.js";
import { createRegistry } from "../src/core/registry.js";
import { createStorage, createMemoryBackend } from "../src/core/storage.js";
import danmakuComboModule, {
  mountDanmakuCombo,
  COMBO_STYLE_ID,
} from "../src/packages/DanmakuCombo/module.js";
import danmakuStyleModule, {
  mountDanmakuStyle,
  DANMAKU_STYLE_ID,
} from "../src/packages/DanmakuStyle/module.js";

test("normalizeComboKey：模糊归并统一大小写/全半角/空白/标点，精确模式保留差异", () => {
  assert.equal(normalizeComboKey("  666!!  ", true), "666");
  assert.equal(normalizeComboKey("６６６！！！", true), "666");
  assert.equal(normalizeComboKey("Nice  Shot!", true), "niceshot");
  assert.equal(normalizeComboKey("nice shot", true), "niceshot");
  assert.equal(normalizeComboKey("好 听。。。", true), "好听");
  assert.equal(normalizeComboKey("好听\u200B！", true), "好听");

  // 表情符号与纯标点不会归并成空串
  assert.equal(normalizeComboKey("🔥🔥", true), "🔥🔥");
  assert.equal(normalizeComboKey("???", true), "???");
  assert.equal(normalizeComboKey("   ", true), "");
  assert.equal(normalizeComboKey(null, true), "");
  assert.equal(normalizeComboKey(undefined, true), "");

  // 精确模式仅去首尾空白
  assert.equal(normalizeComboKey("  Nice Shot! ", false), "Nice Shot!");
  assert.notEqual(normalizeComboKey("GG", false), normalizeComboKey("gg", false));
  assert.notEqual(normalizeComboKey("666", false), normalizeComboKey("666!", false));
});

test("calcComboFontSize：平滑对数热度放大曲线，单调递增且严格封顶 <= 40px", () => {
  assert.equal(calcComboFontSize(20, 1, 40), 20);
  assert.equal(calcComboFontSize(20, 0, 40), 20);

  const counts = [1, 2, 3, 5, 8, 16, 32, 64, 200, 10000];
  const sizes = counts.map((c) => calcComboFontSize(20, c, 40));

  for (let i = 1; i < sizes.length; i++) {
    assert.ok(
      sizes[i] >= sizes[i - 1],
      `字号应单调非递减: count=${counts[i - 1]}(${sizes[i - 1]}) -> count=${counts[i]}(${sizes[i]})`
    );
    assert.ok(sizes[i] <= COMBO_FONT_HARD_CAP, `字号必须严格 <= 40px: got ${sizes[i]}`);
  }

  // ×2 应已有明显放大，且对数曲线具备边际递减（前段增幅大于后段）
  assert.ok(sizes[1] > sizes[0]);
  assert.equal(sizes[sizes.length - 1], 40);
  assert.ok(
    calcComboFontSize(20, 4, 40) - calcComboFontSize(20, 1, 40) >
      calcComboFontSize(20, 64, 40) - calcComboFontSize(20, 32, 40)
  );

  // 即使传入超出 40 的上限或超大基字号，硬上限仍严格 <= 40px
  assert.equal(calcComboFontSize(20, 99999, 120), 40);
  assert.equal(calcComboFontSize(60, 10, 80), 40);

  // 遵守用户自定义较小上限（24..40）并钳位非法过小上限到 24
  assert.equal(calcComboFontSize(18, 999, 30), 30);
  assert.equal(calcComboFontSize(18, 999, 10), COMBO_MAX_FONT_MIN);

  // 热度档位与角标文案
  assert.equal(getComboHeatLevel(1), 0);
  assert.equal(getComboHeatLevel(2), 1);
  assert.equal(getComboHeatLevel(5), 2);
  assert.equal(getComboHeatLevel(15), 3);
  assert.equal(formatComboBadge(1), "");
  assert.equal(formatComboBadge(2), "×2");
  assert.equal(formatComboBadge(42), "×42");
});

test("createComboTracker：滑动时间窗合并、过期淘汰、失活节点驱逐与竞态安全移除", () => {
  let clock = 10000;
  const evicted = [];
  const nodeA = { id: "a", alive: true };
  const nodeB = { id: "b", alive: true };

  const tracker = createComboTracker({
    windowSec: 10,
    maxScaleFont: 36,
    normalize: true,
    now: () => clock,
    isAlive: (target) => !!target?.alive,
    onEvict: (bucket, reason) => evicted.push(`${bucket.key}:${reason}`),
  });

  // 首次到达：未命中，登记活跃节点
  const first = tracker.tryMerge("666");
  assert.equal(first.merged, false);
  assert.equal(first.key, "666");
  tracker.register("666", nodeA, { baseFontSize: 20 });
  assert.equal(tracker.size(), 1);

  // 4 秒后变体重复到达：命中并叠加至 ×2，刷新滑动窗口
  clock += 4000;
  const second = tracker.tryMerge("  ６６６!! ");
  assert.equal(second.merged, true);
  assert.equal(second.count, 2);
  assert.equal(second.badge, "×2");
  assert.equal(second.target, nodeA);
  assert.ok(second.fontSize > 20 && second.fontSize <= 36);

  // 再过 8 秒（距首次 12 秒，但距上次命中仅 8 秒 <= 10 秒）：滑动窗口内依然命中 ×3
  clock += 8000;
  const third = tracker.tryMerge("666!!!");
  assert.equal(third.merged, true);
  assert.equal(third.count, 3);
  assert.equal(third.badge, "×3");

  // 静默超过 10 秒：过期淘汰
  clock += 10001;
  const afterExpire = tracker.tryMerge("666");
  assert.equal(afterExpire.merged, false);
  assert.equal(tracker.size(), 0);
  assert.ok(evicted.includes("666:expired"));

  // 新节点登记后失活（模拟 DOM 移除 / 动画结束）：应自动驱逐
  tracker.register("666", nodeA, { baseFontSize: 20 });
  nodeA.alive = false;
  assert.equal(tracker.tryMerge("666").merged, false);
  assert.equal(tracker.size(), 0);

  // 竞态安全：旧节点延迟触发 remove(key, oldTarget) 不得误删同名新节点
  nodeA.alive = true;
  tracker.register("好听", nodeA, { baseFontSize: 20 });
  tracker.register("好听", nodeB, { baseFontSize: 22 });
  assert.equal(tracker.remove("好听", nodeA), false);
  assert.equal(tracker.getBucket("好听")?.target, nodeB);
  assert.equal(tracker.remove("好听", nodeB), true);
  assert.equal(tracker.size(), 0);
});

test("createComboTracker：高速刷屏房最大桶容量上限与热点 LRU 保留", () => {
  let clock = 50000;
  const tracker = createComboTracker({
    windowSec: 30,
    maxBuckets: 5,
    now: () => clock,
  });

  for (let i = 0; i < 5; i++) {
    clock += 10;
    tracker.register(`msg-${i}`, { id: i });
  }
  assert.equal(tracker.size(), 5);

  // 触发 msg-0 热点合并，使其 LRU 刷新到最新
  clock += 10;
  const hot = tracker.tryMerge("msg-0");
  assert.equal(hot.merged, true);
  assert.equal(hot.count, 2);

  // 持续灌入 50 条高速新弹幕：总桶数严守 <= 5，且 msg-0 最初不会被 msg-5 挤掉
  clock += 10;
  tracker.register("msg-5", { id: 5 });
  assert.equal(tracker.size(), 5);
  assert.ok(tracker.getBucket("msg0"), "热点 msg-0 应因 LRU 刷新而保留");
  assert.equal(tracker.getBucket("msg1"), null, "最冷的 msg-1 应优先被淘汰");

  for (let i = 6; i < 50; i++) {
    clock += 10;
    tracker.register(`burst-${i}`, { id: i });
    assert.ok(tracker.size() <= 5);
  }
});

test("buildDanmakuStyleOverride 与 resolveDanmakuStyle：F050/F052 样式覆写契约完整对齐", () => {
  const baseStyle = {
    fontSize: 20,
    opacity: 0.8,
    speedMs: 14400,
    fallbackPps: 240,
    area: null,
    areaStart: 0,
    areaEnd: 0.5,
    color: "#ff9900",
    stripBackground: false,
  };

  // 双关：返回空对象，零副作用
  assert.deepEqual(
    buildDanmakuStyleOverride({ dmStripFancyBg: false, dmStyleOverride: false }),
    {}
  );

  // 仅开 F050 去炫彩底框：不干涉字号/透明度/颜色/区域
  const stripOnly = buildDanmakuStyleOverride({
    dmStripFancyBg: true,
    dmStyleOverride: false,
    dmCustomFontSize: 32,
  });
  assert.deepEqual(stripOnly, { stripBackground: true });
  const resolvedStrip = resolveDanmakuStyle(baseStyle, stripOnly);
  assert.equal(resolvedStrip.stripBackground, true);
  assert.equal(resolvedStrip.fontSize, 20);
  assert.equal(resolvedStrip.color, "#ff9900");

  // 颜色归一化与区域映射
  assert.equal(normalizeHexColor("#fff"), "#ffffff");
  assert.equal(normalizeHexColor(" #00FF88 "), "#00ff88");
  assert.equal(normalizeHexColor("ff00aa"), "#ff00aa");
  assert.equal(normalizeHexColor("not-a-color"), "");
  assert.equal(normalizeHexColor(""), "");
  assert.equal(mapCustomAreaToPreset(""), null);
  assert.equal(mapCustomAreaToPreset("top25"), "top");
  assert.equal(mapCustomAreaToPreset("top50"), "half");
  assert.equal(mapCustomAreaToPreset("top75"), "upper75");
  assert.equal(mapCustomAreaToPreset("full"), "full");

  // 全量 F052 覆写经 danmakuBridge + resolveDanmakuStyle 贯通
  const bridge = createDanmakuBridge();
  const patch = buildDanmakuStyleOverride({
    dmStripFancyBg: true,
    dmStyleOverride: true,
    dmCustomFontSize: 30,
    dmCustomOpacity: 95,
    dmCustomMonoColor: "#0f8",
    dmCustomStroke: "strong",
    dmCustomArea: "top25",
  });
  bridge.registerStyleOverride(patch);
  const resolved = resolveDanmakuStyle(baseStyle, bridge.getStyleOverrides(baseStyle));
  assert.equal(resolved.fontSize, 30);
  assert.equal(resolved.opacity, 0.95);
  assert.equal(resolved.color, "#00ff88");
  assert.equal(resolved.textShadow, STRONG_TEXT_SHADOW);
  assert.equal(resolved.areaStart, 0);
  assert.equal(resolved.areaEnd, 0.25);
  assert.equal(resolved.stripBackground, true);

  // 无描边 + 跟随原生区域 + 跟随原色
  const noStrokePatch = buildDanmakuStyleOverride({
    dmStyleOverride: true,
    dmCustomFontSize: 16,
    dmCustomOpacity: 60,
    dmCustomMonoColor: "",
    dmCustomStroke: "none",
    dmCustomArea: "",
  });
  const resolvedNoStroke = resolveDanmakuStyle(baseStyle, noStrokePatch);
  assert.equal(resolvedNoStroke.fontSize, 16);
  assert.equal(resolvedNoStroke.opacity, 0.6);
  assert.equal(resolvedNoStroke.color, "#ff9900");
  assert.equal(resolvedNoStroke.textShadow, "none");
  assert.equal(resolvedNoStroke.areaStart, 0);
  assert.equal(resolvedNoStroke.areaEnd, 0.5);

  // 默认描边不覆盖 Layer.css 默认阴影
  const defStrokePatch = buildDanmakuStyleOverride({
    dmStyleOverride: true,
    dmCustomStroke: "default",
    dmCustomArea: "top75",
  });
  const resolvedDefStroke = resolveDanmakuStyle(baseStyle, defStrokePatch);
  assert.equal(resolvedDefStroke.textShadow, null);
  assert.equal(resolvedDefStroke.areaEnd, 0.75);
});

test("模块注册与无头挂载集成：DanmakuCombo 原地 ×N 消耗与 DanmakuStyle 生命周期清理", () => {
  const registry = createRegistry([danmakuComboModule, danmakuStyleModule]);
  assert.equal(registry.isActive("danmaku-combo"), true);
  assert.equal(registry.isActive("danmaku-style"), true);
  assert.equal(registry.getModule("danmaku-combo").order, 12);
  assert.equal(registry.getModule("danmaku-style").order, 15);
  assert.deepEqual(registry.getModule("danmaku-combo").routes, ["room"]);
  assert.deepEqual(registry.getModule("danmaku-style").routes, ["room"]);

  const store = createStorage({
    backend: createMemoryBackend(),
    schema: registry.getSettingsSchema(),
  });
  assert.equal(store.getSettings().dmComboEnabled, false);
  assert.equal(store.getSettings().dmComboWindowSec, 10);
  assert.equal(store.getSettings().dmComboMaxScaleFont, 40);
  assert.equal(store.getSettings().dmComboNormalize, true);
  assert.equal(store.getSettings().dmStripFancyBg, false);
  assert.equal(store.getSettings().dmStyleOverride, false);
  assert.equal(store.getSettings().dmCustomFontSize, 22);
  assert.equal(store.getSettings().dmCustomOpacity, 90);
  assert.equal(store.getSettings().dmCustomMonoColor, "");
  assert.equal(store.getSettings().dmCustomStroke, "default");
  assert.equal(store.getSettings().dmCustomArea, "");

  // 最小模拟 DOM 节点与动画对象，验证原地 ×N 更新与 finish/abort 清理
  function makeFakeEl(tag = "span") {
    const classes = new Set();
    const children = [];
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      isConnected: true,
      dataset: {},
      style: {},
      textContent: "",
      children,
      matches: () => false,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
      },
      append: (...els) => {
        for (const c of els) {
          c.isConnected = true;
          children.push(c);
        }
      },
      querySelector: () => null,
      ownerDocument: null,
    };
    return node;
  }

  const fakeDoc = { head: makeFakeEl("head"), createElement: (t) => makeFakeEl(t) };
  const animListeners = new Map();
  const fakeAnim = {
    playState: "running",
    addEventListener: (ev, fn) => {
      if (!animListeners.has(ev)) animListeners.set(ev, []);
      animListeners.get(ev).push(fn);
    },
    removeEventListener: () => {},
    emit: (ev) => {
      for (const fn of animListeners.get(ev) || []) fn();
    },
  };

  const appliedStyles = new Map();
  const fakeStyles = {
    applyStyle: (_t, id, css) => appliedStyles.set(id, css),
    removeStyle: (_t, id) => appliedStyles.delete(id),
  };

  const bridge = createDanmakuBridge();
  const ac = new AbortController();
  const intervals = [];

  store.setSetting("dmComboEnabled", true);
  store.setSetting("dmComboMaxScaleFont", 38);
  store.setSetting("dmStripFancyBg", true);
  store.setSetting("dmStyleOverride", true);
  store.setSetting("dmCustomFontSize", 24);
  store.setSetting("dmCustomArea", "full");

  const disposeCombo = mountDanmakuCombo({
    storage: store,
    danmakuBridge: bridge,
    styles: fakeStyles,
    doc: fakeDoc,
    signal: ac.signal,
    setInterval: (fn) => {
      intervals.push(fn);
      return intervals.length;
    },
  });
  const disposeStyle = mountDanmakuStyle({
    storage: store,
    danmakuBridge: bridge,
    styles: fakeStyles,
    doc: fakeDoc,
    signal: ac.signal,
  });

  // 0. 样式注入检查（F049 角标 CSS 与 F050 去炫彩底框 CSS 均注入 document.head）
  assert.equal(appliedStyles.has(COMBO_STYLE_ID), true);
  assert.equal(appliedStyles.has(DANMAKU_STYLE_ID), true);
  assert.ok(appliedStyles.get(COMBO_STYLE_ID).includes(".dyex-combo-badge"));
  assert.ok(appliedStyles.get(DANMAKU_STYLE_ID).includes(".webcast-chatroom___item"));

  // 关闭 dmStripFancyBg 应立即卸载 Light DOM CSS，再开启恢复
  store.setSetting("dmStripFancyBg", false);
  assert.equal(appliedStyles.has(DANMAKU_STYLE_ID), false);
  store.setSetting("dmStripFancyBg", true);
  assert.equal(appliedStyles.has(DANMAKU_STYLE_ID), true);

  // 1. 样式覆写生效
  const ov = bridge.getStyleOverrides({ fontSize: 20, opacity: 0.8, area: null, areaStart: 0, areaEnd: 0.5 });
  assert.equal(ov.fontSize, 24);
  assert.equal(ov.area, "full");

  // 2. 第一条 "666" 放行并挂载
  const pre1 = bridge.runPreprocessors({ text: "666", isGift: false });
  assert.equal(pre1.drop, false);

  const dmEl = makeFakeEl("span");
  const bodyEl = makeFakeEl("span");
  dmEl.ownerDocument = fakeDoc;
  bodyEl.ownerDocument = fakeDoc;
  dmEl.style.fontSize = "24px";

  bridge.runPostRender(dmEl, pre1.item, {
    anim: fakeAnim,
    bodyEl,
    style: { fontSize: 24 },
  });

  // 3. 重复 "６６６！！" 被 consume，原地挂出 .dyex-combo-badge 并放大字号（<= 38px）
  const pre2 = bridge.runPreprocessors({ text: "６６６！！", isGift: false });
  assert.equal(pre2.drop, true);
  assert.equal(pre2.action, "consume");
  assert.equal(bodyEl.children.length, 1);
  assert.equal(bodyEl.children[0].className, "dyex-combo-badge");
  assert.equal(bodyEl.children[0].textContent, "×2");
  assert.equal(dmEl.dataset.dyexComboCount, "2");
  const scaledPx = parseInt(dmEl.style.fontSize, 10);
  assert.ok(scaledPx > 24 && scaledPx <= 38, `expected 24 < ${scaledPx} <= 38`);

  // 4. 动画 finish 后自动清理，下一条 "666" 重新放行
  fakeAnim.playState = "finished";
  fakeAnim.emit("finish");
  const pre3 = bridge.runPreprocessors({ text: "666", isGift: false });
  assert.equal(pre3.drop, false);

  // 5. signal abort 自动卸除全部桥接钩子与样式
  ac.abort();
  disposeCombo();
  disposeStyle();
  assert.equal(appliedStyles.has(COMBO_STYLE_ID), false);
  assert.equal(appliedStyles.has(DANMAKU_STYLE_ID), false);
  assert.deepEqual(bridge.getStyleOverrides({ fontSize: 20 }), { fontSize: 20 });
});
