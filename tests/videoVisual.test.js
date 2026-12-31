import test from "node:test";
import assert from "node:assert/strict";
import { build as esbuild } from "esbuild";
import {
  FIT_MODES,
  FIT_MODE_IDS,
  CINEMA_ASPECT_RATIO,
  CINEMA_FALLBACK_INSET_PCT,
  ZOOM_MIN,
  ZOOM_MAX,
  FILTER_PRESETS,
  normalizeFitMode,
  isVerticalStream,
  computeCinemaClip,
  resolveFitPlan,
  normalizeFilterValues,
  resolveFilterPreset,
  matchFilterPreset,
  isFilterNeutral,
  buildFilterLayerSpec,
  buildFilterCss,
  normalizeRotation,
  stepRotation,
  computeRotateScale,
  clampZoom,
  computeNextZoom,
  clampPan,
  computeZoomAtPoint,
  computePanByDelta,
  composeVideoTransformSpec,
  hasActiveVisualTransform,
} from "../src/lib/videoVisual.js";
import { composeTransform, composeFilter, createPlayerController } from "../src/core/player.js";

test("F018: 角度归一化与 90°/270° 自适应容器缩放比 min(w/h, h/w)", () => {
  assert.equal(normalizeRotation(0), 0);
  assert.equal(normalizeRotation(90), 90);
  assert.equal(normalizeRotation(180), 180);
  assert.equal(normalizeRotation(270), 270);
  assert.equal(normalizeRotation(360), 0);
  assert.equal(normalizeRotation(-90), 270);
  assert.equal(normalizeRotation(450), 90);
  assert.equal(normalizeRotation("180"), 180);
  assert.equal(normalizeRotation(NaN), 0);

  assert.equal(stepRotation(0, 90), 90);
  assert.equal(stepRotation(270, 90), 0);
  assert.equal(stepRotation(0, -90), 270);

  // 0° / 180° 恒为 1
  assert.equal(computeRotateScale(0, 1280, 720), 1);
  assert.equal(computeRotateScale(180, 1280, 720), 1);

  // 16:9 横屏容器旋转 90° / 270° -> 720 / 1280 = 0.5625
  assert.equal(computeRotateScale(90, 1280, 720), 0.5625);
  assert.equal(computeRotateScale(270, 1280, 720), 0.5625);

  // 竖屏容器旋转 90° / 270° -> 400 / 800 = 0.5
  assert.equal(computeRotateScale(90, 400, 800), 0.5);
  assert.equal(computeRotateScale(270, 400, 800), 0.5);

  // 正方形容器 & 异常尺寸安全兜底
  assert.equal(computeRotateScale(90, 600, 600), 1);
  assert.equal(computeRotateScale(90, 0, 720), 1);
  assert.equal(computeRotateScale(90, -100, 720), 1);
  assert.equal(computeRotateScale(90, NaN, 720), 1);
});

test("F021: 滚轮缩放步进、光标锚点坐标不变性与平移边界钳位", () => {
  assert.equal(clampZoom(0.2), ZOOM_MIN);
  assert.equal(clampZoom(8.5), ZOOM_MAX);
  assert.equal(clampZoom(NaN), ZOOM_MIN);

  // 向上滚（deltaY < 0）放大，向下滚（deltaY > 0）缩小，上限 5x，下限 1x
  const zIn = computeNextZoom(1, -100);
  assert.ok(zIn > 1 && zIn <= ZOOM_MAX);
  assert.equal(computeNextZoom(5, -100), ZOOM_MAX);
  assert.equal(computeNextZoom(1.02, 100), ZOOM_MIN);
  assert.equal(computeNextZoom(2, 0), 2);

  // 光标锚点数学验证：缩放前后同一画面点在屏幕上的偏移严格保持在光标处
  const stageRect = { left: 100, top: 50, width: 1000, height: 600 };
  // 舞台中心 (600, 350)；光标在 (800, 250) -> 相对中心偏移 u = (+200, -100)
  const step1 = computeZoomAtPoint({
    currentZoom: 1,
    targetZoom: 2,
    panX: 0,
    panY: 0,
    cursorX: 800,
    cursorY: 250,
    stageRect,
  });
  assert.equal(step1.zoom, 2);
  // t2 = 0*2 + (200, -100)*(1-2) = (-200, +100)，位于 maxPan=(500, 300) 内
  assert.equal(step1.panX, -200);
  assert.equal(step1.panY, 100);
  assert.equal(step1.maxPanX, 500);
  assert.equal(step1.maxPanY, 300);

  // 验证屏幕点不变性：p_screen = t + z * q，其中 q = u / 1 = (200, -100)
  assert.equal(step1.panX + step1.zoom * 200, 200);
  assert.equal(step1.panY + step1.zoom * -100, -100);

  // 在同一光标位置继续放大至 4x
  const step2 = computeZoomAtPoint({
    currentZoom: step1.zoom,
    targetZoom: 4,
    panX: step1.panX,
    panY: step1.panY,
    cursorX: 800,
    cursorY: 250,
    stageRect,
  });
  assert.equal(step2.zoom, 4);
  assert.equal(step2.panX, -600);
  assert.equal(step2.panY, 300);
  assert.equal(step2.panX + step2.zoom * 200, 200);
  assert.equal(step2.panY + step2.zoom * -100, -100);

  // 缩回 1x 时平移必须彻底归零
  const backTo1 = computeZoomAtPoint({
    currentZoom: step2.zoom,
    targetZoom: 1,
    panX: step2.panX,
    panY: step2.panY,
    cursorX: 800,
    cursorY: 250,
    stageRect,
  });
  assert.deepEqual(backTo1, { zoom: 1, panX: 0, panY: 0, maxPanX: 0, maxPanY: 0 });

  // 拖拽平移严格钳位在 [-maxPan, +maxPan]
  const pannedRight = computePanByDelta({
    panX: 400,
    panY: -250,
    deltaX: 999,
    deltaY: -999,
    zoom: 2,
    stageWidth: 1000,
    stageHeight: 600,
  });
  assert.equal(pannedRight.panX, 500);
  assert.equal(pannedRight.panY, -300);

  // 90° 旋转下平移边界按旋转后的可视尺寸精确钳位（1280×720, rScale=0.5625）
  // z=2 时 visualW = 720*0.5625*2 = 810 (<1280 -> maxPanX=0), visualH = 1280*0.5625*2 = 1440 (maxPanY=360)
  const rotPan = clampPan({
    panX: 200,
    panY: 500,
    zoom: 2,
    rotate: 90,
    stageWidth: 1280,
    stageHeight: 720,
  });
  assert.equal(rotPan.maxPanX, 0);
  assert.equal(rotPan.panX, 0);
  assert.equal(rotPan.maxPanY, 360);
  assert.equal(rotPan.panY, 360);
});

test("F018 + F021 统一 Transform 合成：单层推送至 core/player，镜像/旋转/缩放/平移永不互盖", () => {
  // 默认恒等状态返回 null 图层（清空行内 transform）
  const identity = composeVideoTransformSpec(
    { flipX: false, rotate: 0, zoom: 1, panX: 0, panY: 0 },
    { width: 1280, height: 720 }
  );
  assert.equal(identity.isIdentity, true);
  assert.equal(identity.layerSpec, null);
  assert.equal(hasActiveVisualTransform({ flipX: false, rotate: 0, zoom: 1 }), false);

  // 组合状态：镜像 + 旋转 90° + 缩放 2x + 垂直平移 -120px
  const combined = composeVideoTransformSpec(
    { flipX: true, rotate: 90, zoom: 2, panX: 80, panY: -120 },
    { width: 1280, height: 720 }
  );
  assert.equal(combined.isIdentity, false);
  assert.equal(combined.rotate, 90);
  assert.equal(combined.rotateScale, 0.5625);
  assert.equal(combined.totalScale, 1.125);
  assert.equal(combined.panX, 0); // 90° @ 2x 下宽 810 < 1280，X 钳位居中
  assert.equal(combined.panY, -120);
  assert.equal(hasActiveVisualTransform({ flipX: true, rotate: 90, zoom: 2 }), true);

  // 推入 core/player.js 验证最终 CSS transform 输出且只作用于媒体表面、不碰弹幕层
  const fakeVideo = {
    nodeType: 1,
    videoWidth: 1920,
    style: { transform: "", transformOrigin: "", filter: "" },
    matches: () => false,
  };
  const fakeDmLayer = {
    nodeType: 1,
    id: "dyex-dm-layer",
    style: { transform: "", filter: "" },
    matches: () => false,
  };
  const fakeDoc = {
    fullscreenElement: null,
    querySelector(sel) {
      if (sel.includes("video")) return fakeVideo;
      return null;
    },
  };
  const playerCtrl = createPlayerController({ doc: fakeDoc });

  playerCtrl.setTransformLayer("video-visual", combined.layerSpec, fakeVideo);
  assert.equal(
    fakeVideo.style.transform,
    "translate(0px, -120px) rotate(90deg) scale(-1.125, 1.125)"
  );
  assert.equal(fakeVideo.style.transformOrigin, "center center");
  assert.equal(fakeDmLayer.style.transform, "");

  // 仅水平镜像
  const flipOnly = composeVideoTransformSpec({ flipX: true }, { width: 1280, height: 720 });
  const flipCss = composeTransform({ "video-visual": flipOnly.layerSpec });
  assert.equal(flipCss.transform, "scaleX(-1)");

  // 复位归零后彻底清空 style.transform
  playerCtrl.setTransformLayer("video-visual", identity.layerSpec, fakeVideo);
  assert.equal(fakeVideo.style.transform, "");
  assert.equal(fakeVideo.style.transformOrigin, "");
});

test("F017: 8 套滤镜预设解析、滑块范围钳位、自定义反查与 CSS filter 拼装一致性", () => {
  assert.equal(FILTER_PRESETS.length, 8);
  assert.deepEqual(
    FILTER_PRESETS.map((p) => p.label),
    ["默认", "影院", "冷艳", "护眼", "高亮", "黑白", "复古", "锐利感"]
  );

  // 默认滤镜为中性态，不生成冗余 CSS filter
  const def = resolveFilterPreset("default");
  assert.equal(isFilterNeutral(def), true);
  assert.equal(buildFilterLayerSpec(def), null);
  assert.equal(buildFilterCss(def), "");

  // 未知预设安全回退至 default
  assert.equal(resolveFilterPreset("non-existent").preset, "default");

  // 滑块范围严格钳位：brightness 50-200, contrast 50-200, saturate 0-200, hue -180-180
  const clamped = normalizeFilterValues({
    brightness: 10,
    contrast: 999,
    saturate: -50,
    hue: 360,
    grayscale: 150,
    sepia: -10,
  });
  assert.deepEqual(clamped, {
    brightness: 50,
    contrast: 200,
    saturate: 0,
    hue: 180,
    grayscale: 100,
    sepia: 0,
  });

  // 所有非默认预设拼装结果与 core/player.js `composeFilter` 100% 一致
  for (const preset of FILTER_PRESETS) {
    assert.equal(matchFilterPreset(preset), preset.id);
    const spec = buildFilterLayerSpec(preset);
    const cssFromLib = buildFilterCss(preset);
    const cssFromCore = composeFilter(spec ? { "video-visual": spec } : {});
    assert.equal(cssFromLib, cssFromCore);
    if (preset.id === "default") {
      assert.equal(cssFromLib, "");
    } else {
      assert.ok(cssFromLib.length > 0, `preset ${preset.id} should emit non-empty filter CSS`);
    }
  }

  // 黑白预设包含 grayscale(1) 与 saturate(0)
  const bwCss = buildFilterCss(resolveFilterPreset("bw"));
  assert.ok(bwCss.includes("grayscale(1)"));
  assert.ok(bwCss.includes("saturate(0)"));

  // 修改任意滑块偏离预设后反查返回 "custom"
  assert.equal(
    matchFilterPreset({ brightness: 133, contrast: 100, saturate: 100, hue: 0 }),
    "custom"
  );
  assert.equal(
    buildFilterCss({ brightness: 120, contrast: 110, saturate: 90, hue: -15 }),
    "brightness(1.2) contrast(1.1) saturate(0.9) hue-rotate(-15deg)"
  );
});

test("F016: 影院模式 2.39:1 裁切计算、画面比例枚举与竖屏直播保护规则", () => {
  assert.deepEqual(FIT_MODE_IDS, ["default", "cinema", "cover", "fill"]);
  assert.equal(FIT_MODES.length, 4);
  assert.equal(normalizeFitMode("cinema"), "cinema");
  assert.equal(normalizeFitMode("invalid-mode"), "default");

  // 16:9 舞台裁切至 2.39:1：上下黑边约 12.81%
  const clip16x9 = computeCinemaClip({ stageWidth: 1920, stageHeight: 1080 });
  assert.equal(clip16x9.insetX, 0);
  assert.equal(clip16x9.insetY, 12.81);
  assert.equal(clip16x9.clipPath, "inset(12.81% 0% 12.81% 0%)");

  // 超宽 32:9 舞台裁切至 2.39:1：左右裁切
  const clip32x9 = computeCinemaClip({ stageWidth: 3840, stageHeight: 1080 });
  assert.equal(clip32x9.insetY, 0);
  assert.ok(clip32x9.insetX > 15 && clip32x9.insetX < 18);
  assert.equal(clip32x9.clipPath, `inset(0% ${clip32x9.insetX}% 0% ${clip32x9.insetX}%)`);

  // 已近似 2.39:1 舞台无需裁切
  const clipExact = computeCinemaClip({
    stageWidth: Math.round(1000 * CINEMA_ASPECT_RATIO),
    stageHeight: 1000,
  });
  assert.equal(clipExact.clipPath, "");

  // 舞台尺寸未知时回退 16:9 -> 2.39:1 标准百分比
  const clipFallback = computeCinemaClip({ stageWidth: 0, stageHeight: 0 });
  assert.equal(clipFallback.insetY, CINEMA_FALLBACK_INSET_PCT);

  // 竖屏检测
  assert.equal(isVerticalStream(720, 1280), true);
  assert.equal(isVerticalStream(1920, 1080), false);
  assert.equal(isVerticalStream(1000, 1000), false);
  assert.equal(isVerticalStream(0, 1280), false);

  // 竖屏保护：未手动允许时，持久化的 cinema/fill 不会强制畸变竖屏流，自动降级 default 并返回提示
  const protectedPlan = resolveFitPlan({
    mode: "cinema",
    stageWidth: 1280,
    stageHeight: 720,
    mediaWidth: 720,
    mediaHeight: 1280,
    allowVerticalOverride: false,
  });
  assert.equal(protectedPlan.isVertical, true);
  assert.equal(protectedPlan.protectedVertical, true);
  assert.equal(protectedPlan.effectiveMode, "default");
  assert.equal(protectedPlan.objectFit, "contain");
  assert.equal(protectedPlan.clipPath, "");
  assert.ok(protectedPlan.notice.includes("竖屏"));

  // 用户显式选择后（allowVerticalOverride: true）按用户选择应用并给出可一键重置提示
  const forcedPlan = resolveFitPlan({
    mode: "fill",
    stageWidth: 1280,
    stageHeight: 720,
    mediaWidth: 720,
    mediaHeight: 1280,
    allowVerticalOverride: true,
  });
  assert.equal(forcedPlan.isVertical, true);
  assert.equal(forcedPlan.protectedVertical, false);
  assert.equal(forcedPlan.effectiveMode, "fill");
  assert.equal(forcedPlan.objectFit, "fill");
  assert.ok(forcedPlan.notice.includes("一键重置"));

  // 横屏直播正常应用 cinema 2.39:1
  const landscapeCinema = resolveFitPlan({
    mode: "cinema",
    stageWidth: 1920,
    stageHeight: 1080,
    mediaWidth: 1920,
    mediaHeight: 1080,
  });
  assert.equal(landscapeCinema.isVertical, false);
  assert.equal(landscapeCinema.effectiveMode, "cinema");
  assert.equal(landscapeCinema.objectFit, "cover");
  assert.equal(landscapeCinema.clipPath, "inset(12.81% 0% 12.81% 0%)");
  assert.equal(landscapeCinema.notice, "");
});

// 内存加载真实 VideoVisual.js（esbuild 解析 .css import，零临时文件）
let cachedVideoVisualMod = null;
async function loadVideoVisualController() {
  if (cachedVideoVisualMod) return cachedVideoVisualMod;
  const built = await esbuild({
    entryPoints: ["src/packages/VideoVisual/VideoVisual.js"],
    bundle: true,
    format: "esm",
    write: false,
    loader: { ".css": "text" },
  });
  const code = built.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  cachedVideoVisualMod = await import(dataUrl);
  return cachedVideoVisualMod;
}

test("Defect #5 回归：选中黑白/复古预设后手动调节饱和度/亮度/对比度/色相，自动归零隐藏 grayscale/sepia 并切为 custom", async () => {
  const { mountVideoVisual } = await loadVideoVisualController();

  const videoAttrs = new Map();
  const fakeVideo = {
    nodeType: 1,
    videoWidth: 1920,
    videoHeight: 1080,
    clientWidth: 1280,
    clientHeight: 720,
    style: { transform: "", transformOrigin: "", filter: "", clipPath: "" },
    matches: () => false,
    setAttribute(k, v) {
      videoAttrs.set(k, String(v));
    },
    removeAttribute(k) {
      videoAttrs.delete(k);
    },
    getAttribute(k) {
      return videoAttrs.has(k) ? videoAttrs.get(k) : null;
    },
    addEventListener() {},
    removeEventListener() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
  };

  const containerClasses = new Set();
  const fakeContainer = {
    nodeType: 1,
    clientWidth: 1280,
    clientHeight: 720,
    classList: {
      add: (...cls) => cls.forEach((c) => containerClasses.add(c)),
      remove: (...cls) => cls.forEach((c) => containerClasses.delete(c)),
      toggle: (c, force) => (force ? containerClasses.add(c) : containerClasses.delete(c)),
    },
    contains: (n) => n === fakeVideo,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
  };
  fakeVideo.parentElement = fakeContainer;

  const fakeDoc = {
    fullscreenElement: null,
    querySelector(sel) {
      if (sel === ".douyin-player") return fakeContainer;
      if (sel.includes("video")) return fakeVideo;
      return null;
    },
  };

  const settings = {
    videoFitMode: "default",
    videoFitForceVertical: false,
    videoFilterPreset: "default",
    videoBrightness: 100,
    videoContrast: 100,
    videoSaturate: 100,
    videoHue: 0,
    videoGrayscale: 0,
    videoSepia: 0,
    videoFlipX: false,
    videoRotate: 0,
    videoZoomEnabled: true,
  };
  const settingListeners = new Set();
  const playerCtrl = createPlayerController({ doc: fakeDoc });
  const ac = new AbortController();

  const ctrl = mountVideoVisual({
    signal: ac.signal,
    player: playerCtrl,
    styles: { applyStyle: () => {}, removeStyle: () => {} },
    getSettings: () => settings,
    setSetting: (k, v) => {
      settings[k] = v;
      settingListeners.forEach((fn) => fn(k, v));
    },
    onSettingChange: (fn) => {
      settingListeners.add(fn);
      return () => settingListeners.delete(fn);
    },
  });

  // 1. 选中「黑白」预设 -> videoGrayscale=100，视频滤镜包含 grayscale(1)
  ctrl.applyFilterPreset("bw");
  assert.equal(settings.videoFilterPreset, "bw");
  assert.equal(settings.videoGrayscale, 100);
  assert.equal(settings.videoSaturate, 0);
  assert.ok(fakeVideo.style.filter.includes("grayscale(1)"));

  // 2. 拖动「饱和度」滑块实时预览（onInput -> setFilterPreview）-> 画面立刻恢复彩色，不含 grayscale
  ctrl.setFilterPreview({ saturate: 140 });
  assert.ok(fakeVideo.style.filter.includes("saturate(1.4)"));
  assert.equal(fakeVideo.style.filter.includes("grayscale"), false);
  assert.equal(fakeVideo.style.filter.includes("sepia"), false);

  // 3. 松开滑块提交（onChange -> commitFilterField）-> 持久化清除 videoGrayscale/videoSepia，并切为 custom
  ctrl.commitFilterField("videoSaturate", 140);
  assert.equal(settings.videoSaturate, 140);
  assert.equal(settings.videoGrayscale, 0);
  assert.equal(settings.videoSepia, 0);
  assert.equal(settings.videoFilterPreset, "custom");
  assert.equal(ctrl.getSnapshot().filterPreset, "custom");
  assert.ok(fakeVideo.style.filter.includes("saturate(1.4)"));
  assert.equal(fakeVideo.style.filter.includes("grayscale"), false);

  // 4. 选中「复古」预设（sepia=42）后再调节色相/亮度/对比度，同样清除 sepia 并切为 custom
  ctrl.applyFilterPreset("vintage");
  assert.equal(settings.videoSepia, 42);
  assert.ok(fakeVideo.style.filter.includes("sepia(0.42)"));

  ctrl.setFilterPreview({ hue: 15 });
  assert.equal(fakeVideo.style.filter.includes("sepia"), false);
  assert.ok(fakeVideo.style.filter.includes("hue-rotate(15deg)"));

  ctrl.commitFilterField("videoHue", 15);
  assert.equal(settings.videoHue, 15);
  assert.equal(settings.videoSepia, 0);
  assert.equal(settings.videoGrayscale, 0);
  assert.equal(settings.videoFilterPreset, "custom");
  assert.equal(fakeVideo.style.filter.includes("sepia"), false);

  // 5. 选中「黑白」后直接调节亮度/对比度也会清除隐藏 grayscale
  ctrl.applyFilterPreset("bw");
  assert.equal(settings.videoGrayscale, 100);
  ctrl.commitFilterField("videoBrightness", 115);
  assert.equal(settings.videoBrightness, 115);
  assert.equal(settings.videoGrayscale, 0);
  assert.equal(settings.videoFilterPreset, "custom");

  ctrl.applyFilterPreset("vintage");
  assert.equal(settings.videoSepia, 42);
  ctrl.commitFilterField("videoContrast", 130);
  assert.equal(settings.videoContrast, 130);
  assert.equal(settings.videoSepia, 0);
  assert.equal(settings.videoFilterPreset, "custom");

  ctrl.dispose();
  ac.abort();
});

test("PK 画面缩放振荡回归：默认闲置不覆写宿主行内 transform/transformOrigin/filter/clipPath，影院 clipPath 仅恢复一次，且非媒体 DOM 变更不触发同步", async () => {
  const { mountVideoVisual } = await loadVideoVisualController();

  function createTrackedElement({
    tagName = "DIV",
    initialStyle = {},
    extra = {},
  } = {}) {
    const attrs = new Map();
    const writes = {
      transform: 0,
      transformOrigin: 0,
      filter: 0,
      clipPath: 0,
      setAttribute: 0,
      removeAttribute: 0,
    };
    const backing = {
      transform: initialStyle.transform ?? "",
      transformOrigin: initialStyle.transformOrigin ?? "",
      filter: initialStyle.filter ?? "",
      clipPath: initialStyle.clipPath ?? "",
    };
    const el = {
      nodeType: 1,
      tagName,
      isConnected: true,
      _backing: backing,
      _writes: writes,
      style: {
        get transform() {
          return backing.transform;
        },
        set transform(v) {
          writes.transform += 1;
          backing.transform = v;
        },
        get transformOrigin() {
          return backing.transformOrigin;
        },
        set transformOrigin(v) {
          writes.transformOrigin += 1;
          backing.transformOrigin = v;
        },
        get filter() {
          return backing.filter;
        },
        set filter(v) {
          writes.filter += 1;
          backing.filter = v;
        },
        get clipPath() {
          return backing.clipPath;
        },
        set clipPath(v) {
          writes.clipPath += 1;
          backing.clipPath = v;
        },
      },
      matches: () => false,
      querySelector: () => null,
      querySelectorAll: () => [],
      setAttribute(k, v) {
        writes.setAttribute += 1;
        attrs.set(k, String(v));
      },
      removeAttribute(k) {
        writes.removeAttribute += 1;
        attrs.delete(k);
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      addEventListener() {},
      removeEventListener() {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
      ...extra,
    };
    return el;
  }

  // 捕获 MutationObserver 与 ResizeObserver 实例，并禁用 rAF 异步延迟
  const mutationObservers = [];
  const resizeObservers = [];
  const prevMO = globalThis.MutationObserver;
  const prevRO = globalThis.ResizeObserver;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevCancelRAF = globalThis.cancelAnimationFrame;

  globalThis.MutationObserver = class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      mutationObservers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
    trigger(records) {
      if (!this.disconnected) this.cb(records);
    }
  };
  globalThis.ResizeObserver = class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
      resizeObservers.push(this);
    }
    observe() {}
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      if (!this.disconnected) this.cb([]);
    }
  };
  globalThis.requestAnimationFrame = undefined;
  globalThis.cancelAnimationFrame = undefined;

  try {
    const fakeWrap = createTrackedElement({
      tagName: "XG-VIDEO-CONTAINER",
      initialStyle: { clipPath: "inset(2% 0%)" },
    });
    const fakeVideo = createTrackedElement({
      tagName: "VIDEO",
      initialStyle: {
        transform: "scale(0.82) translateY(-8%)",
        transformOrigin: "50% 0%",
        filter: "contrast(1.02)",
        clipPath: "inset(4% 0%)",
      },
      extra: {
        videoWidth: 1920,
        videoHeight: 1080,
        clientWidth: 1280,
        clientHeight: 720,
        readyState: 4,
        parentElement: fakeWrap,
      },
    });

    const containerClasses = new Set();
    const fakeContainer = {
      nodeType: 1,
      tagName: "DIV",
      isConnected: true,
      clientWidth: 1280,
      clientHeight: 720,
      matches: () => false,
      classList: {
        add: (...cls) => cls.forEach((c) => containerClasses.add(c)),
        remove: (...cls) => cls.forEach((c) => containerClasses.delete(c)),
        toggle: (c, force) => (force ? containerClasses.add(c) : containerClasses.delete(c)),
      },
      contains: (n) => n === fakeWrap || n === fakeVideo,
      querySelectorAll: () => [],
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 1280, height: 720 }),
    };

    const fakeDoc = {
      fullscreenElement: null,
      querySelector(sel) {
        if (sel === ".douyin-player") return fakeContainer;
        if (sel.includes("video")) return fakeVideo;
        return null;
      },
      querySelectorAll(sel) {
        if (sel.includes("video")) return [fakeVideo];
        return [];
      },
    };

    const settings = {
      videoFitMode: "default",
      videoFitForceVertical: false,
      videoFilterPreset: "default",
      videoBrightness: 100,
      videoContrast: 100,
      videoSaturate: 100,
      videoHue: 0,
      videoGrayscale: 0,
      videoSepia: 0,
      videoFlipX: false,
      videoRotate: 0,
      videoZoomEnabled: true,
    };
    const settingListeners = new Set();
    const playerCtrl = createPlayerController({ doc: fakeDoc });
    const ac = new AbortController();

    const ctrl = mountVideoVisual({
      signal: ac.signal,
      player: playerCtrl,
      styles: { applyStyle: () => {}, removeStyle: () => {} },
      getSettings: () => settings,
      setSetting: (k, v) => {
        settings[k] = v;
        settingListeners.forEach((fn) => fn(k, v));
      },
      onSettingChange: (fn) => {
        settingListeners.add(fn);
        return () => settingListeners.delete(fn);
      },
    });

    let uiEmitCount = 0;
    ctrl.subscribe(() => {
      uiEmitCount += 1;
    });

    // 1. 默认设置挂载、触发非媒体 DOM 变更（弹幕/PK进度条）、resize、手动 syncVisualState：
    //    绝不覆写抖音原生 transform / transformOrigin / filter / clipPath
    const danmakuNode = { nodeType: 1, tagName: "DIV", querySelector: () => null };
    const pkTimerNode = { nodeType: 1, tagName: "SPAN", querySelector: () => null };
    mutationObservers[0].trigger([{ addedNodes: [danmakuNode], removedNodes: [pkTimerNode] }]);
    assert.equal(uiEmitCount, 0, "普通弹幕/PK UI 节点 DOM 变更不得触发 syncVisualState");

    resizeObservers[0].trigger();
    assert.equal(uiEmitCount, 1);
    ctrl.syncVisualState();
    assert.equal(uiEmitCount, 2);

    assert.equal(fakeVideo.style.transform, "scale(0.82) translateY(-8%)");
    assert.equal(fakeVideo.style.transformOrigin, "50% 0%");
    assert.equal(fakeVideo.style.filter, "contrast(1.02)");
    assert.equal(fakeVideo.style.clipPath, "inset(4% 0%)");
    assert.equal(fakeWrap.style.clipPath, "inset(2% 0%)");
    assert.equal(fakeVideo.getAttribute("data-dyex-vv-surface"), null);
    assert.deepEqual(fakeVideo._writes, {
      transform: 0,
      transformOrigin: 0,
      filter: 0,
      clipPath: 0,
      setAttribute: 0,
      removeAttribute: 0,
    });
    assert.deepEqual(fakeWrap._writes, {
      transform: 0,
      transformOrigin: 0,
      filter: 0,
      clipPath: 0,
      setAttribute: 0,
      removeAttribute: 0,
    });

    // 2. 切换 videoFitForceVertical（在 videoFitMode="default" 下）及切换到 cover/fill（无 transform 图层）
    //    仍绝不覆写宿主原生 video.style.transform / transformOrigin
    settings.videoFitForceVertical = true;
    settingListeners.forEach((fn) => fn("videoFitForceVertical", true));
    assert.equal(fakeVideo.style.transform, "scale(0.82) translateY(-8%)");
    assert.equal(fakeVideo.style.transformOrigin, "50% 0%");
    assert.equal(fakeVideo._writes.transform, 0);

    ctrl.setFitMode("cover");
    assert.equal(fakeVideo.getAttribute("data-dyex-vv-surface"), "1");
    assert.equal(fakeVideo.getAttribute("data-dyex-vv-fit"), "cover");
    assert.equal(fakeVideo.style.transform, "scale(0.82) translateY(-8%)");
    assert.equal(fakeVideo.style.transformOrigin, "50% 0%");
    assert.equal(fakeVideo._writes.transform, 0);

    // 3. 开启影院模式在 wrapEl 施加 clipPath，关闭后仅清空一次；随后抖音新写入的 clipPath 必须保留
    ctrl.setFitMode("cinema");
    assert.ok(fakeWrap.style.clipPath.startsWith("inset("));
    assert.equal(fakeVideo.style.clipPath, "inset(4% 0%)", "独立 wrap 存在时不得清掉 video 原生 clipPath");

    ctrl.setFitMode("default");
    assert.equal(fakeWrap.style.clipPath, "", "关闭影院模式应还原 DouyinEX 施加的 clipPath");
    assert.equal(fakeVideo.getAttribute("data-dyex-vv-surface"), null);

    fakeWrap._backing.clipPath = "inset(6% 0%)";
    const wrapClipWritesAfterRestore = fakeWrap._writes.clipPath;
    ctrl.syncVisualState();
    assert.equal(fakeWrap.style.clipPath, "inset(6% 0%)");
    assert.equal(fakeWrap._writes.clipPath, wrapClipWritesAfterRestore);

    // 4. MutationObserver 过滤精度验证：
    //    (a) 普通 DIV 仍不触发
    const emitBefore = uiEmitCount;
    mutationObservers[0].trigger([{ addedNodes: [danmakuNode], removedNodes: [] }]);
    assert.equal(uiEmitCount, emitBefore);

    //    (b) 添加/移除 <video> 或含 <video>/<canvas> 子节点的容器 -> 必须触发 sync
    const addedVideo = { nodeType: 1, tagName: "VIDEO" };
    mutationObservers[0].trigger([{ addedNodes: [addedVideo], removedNodes: [] }]);
    assert.equal(uiEmitCount, emitBefore + 1);

    const wrapperWithCanvas = {
      nodeType: 1,
      tagName: "DIV",
      querySelector: (sel) => (sel.includes("canvas") ? { nodeType: 1, tagName: "CANVAS" } : null),
    };
    mutationObservers[0].trigger([{ addedNodes: [], removedNodes: [wrapperWithCanvas] }]);
    assert.equal(uiEmitCount, emitBefore + 2);

    //    (c) currentSurfaceEl 脱离 DOM（isConnected = false）-> 即使记录为普通 DIV 也必须触发重新探测
    fakeVideo.isConnected = false;
    mutationObservers[0].trigger([{ addedNodes: [danmakuNode], removedNodes: [] }]);
    assert.equal(uiEmitCount, emitBefore + 3);
    fakeVideo.isConnected = true;

    // 5. 卸载 dispose 在闲置状态下也不覆写宿主原生 PK transform/clipPath
    ctrl.dispose();
    assert.equal(fakeVideo.style.transform, "scale(0.82) translateY(-8%)");
    assert.equal(fakeVideo.style.transformOrigin, "50% 0%");
    assert.equal(fakeVideo.style.filter, "contrast(1.02)");
    assert.equal(fakeVideo.style.clipPath, "inset(4% 0%)");
    assert.equal(fakeWrap.style.clipPath, "inset(6% 0%)");

    ac.abort();
  } finally {
    globalThis.MutationObserver = prevMO;
    globalThis.ResizeObserver = prevRO;
    globalThis.requestAnimationFrame = prevRAF;
    globalThis.cancelAnimationFrame = prevCancelRAF;
  }
});

test("v0.2.3 回归：VideoVisual 模块重置画面使用 storage.setSettings 单次原子批量写入", async () => {
  const built = await esbuild({
    entryPoints: ["src/packages/VideoVisual/module.js"],
    bundle: true,
    format: "esm",
    write: false,
    loader: { ".css": "text" },
  });
  const code = built.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  const { default: videoVisualModule } = await import(dataUrl);

  const batchCalls = [];
  const singleCalls = [];
  const resetToolbar = videoVisualModule._toolbar.find((t) => t.id === "video-visual:reset");
  assert.ok(resetToolbar);

  resetToolbar.onClick({
    getSettings: () => ({}),
    setSetting: (k, v) => singleCalls.push([k, v]),
    setSettings: (patch) => {
      batchCalls.push(patch);
      return patch;
    },
  });

  assert.equal(singleCalls.length, 0, "多键重置不应回退到逐键 setSetting");
  assert.equal(batchCalls.length, 1, "全部重置应合并为 1 次 setSettings 批量写入");
  assert.equal(batchCalls[0].videoFitMode, "default");
  assert.equal(batchCalls[0].videoFilterPreset, "default");
  assert.equal(batchCalls[0].videoBrightness, 100);
  assert.equal(batchCalls[0].videoRotate, 0);
  assert.equal(batchCalls[0].videoFlipX, false);
});
