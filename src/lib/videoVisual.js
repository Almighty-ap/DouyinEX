/**
 * 画面与滤镜纯计算引擎（零 DOM / GM / CSS 依赖，纯 Node 可测）：
 * - F016 影院模式 / 画面比例适配与竖屏直播保护规则
 * - F017 色彩滤镜参数归一化、8 套精选预设与 CSS filter 拼装
 * - F018 水平镜像 & 90° 旋转自适应容器缩放比 `min(w/h, h/w)`
 * - F021 光标锚点缩放（1.0x–5.0x）与平移边界钳位
 * - 统一输出单条 `video-visual` transform 图层规格，确保 F018 与 F021 永不互盖
 */

export const FIT_MODES = Object.freeze([
  Object.freeze({ id: "default", label: "默认适应 (Contain)", objectFit: "contain" }),
  Object.freeze({ id: "cinema", label: "影院宽屏 (2.39:1)", objectFit: "cover" }),
  Object.freeze({ id: "cover", label: "满屏裁切 (Cover)", objectFit: "cover" }),
  Object.freeze({ id: "fill", label: "拉伸铺满 (Fill)", objectFit: "fill" }),
]);

export const FIT_MODE_IDS = Object.freeze(FIT_MODES.map((m) => m.id));

export const CINEMA_ASPECT_RATIO = 2.39;
/** 16:9 舞台裁切到 2.39:1 时的兜底上下黑边百分比 */
export const CINEMA_FALLBACK_INSET_PCT = 12.81;

export const ZOOM_MIN = 1;
export const ZOOM_MAX = 5;
export const ZOOM_WHEEL_STEP = 0.15;

export const FILTER_LIMITS = Object.freeze({
  brightness: Object.freeze({ min: 50, max: 200, default: 100 }),
  contrast: Object.freeze({ min: 50, max: 200, default: 100 }),
  saturate: Object.freeze({ min: 0, max: 200, default: 100 }),
  hue: Object.freeze({ min: -180, max: 180, default: 0 }),
  grayscale: Object.freeze({ min: 0, max: 100, default: 0 }),
  sepia: Object.freeze({ min: 0, max: 100, default: 0 }),
});

/** F017 精选 8 套预设（默认 / 影院 / 冷艳 / 护眼 / 高亮 / 黑白 / 复古 / 锐利感） */
export const FILTER_PRESETS = Object.freeze([
  Object.freeze({
    id: "default",
    label: "默认",
    brightness: 100,
    contrast: 100,
    saturate: 100,
    hue: 0,
    grayscale: 0,
    sepia: 0,
  }),
  Object.freeze({
    id: "cinema",
    label: "影院",
    brightness: 95,
    contrast: 118,
    saturate: 112,
    hue: -3,
    grayscale: 0,
    sepia: 6,
  }),
  Object.freeze({
    id: "cool",
    label: "冷艳",
    brightness: 102,
    contrast: 110,
    saturate: 118,
    hue: -12,
    grayscale: 0,
    sepia: 0,
  }),
  Object.freeze({
    id: "eyeCare",
    label: "护眼",
    brightness: 92,
    contrast: 94,
    saturate: 88,
    hue: 0,
    grayscale: 0,
    sepia: 22,
  }),
  Object.freeze({
    id: "bright",
    label: "高亮",
    brightness: 122,
    contrast: 108,
    saturate: 110,
    hue: 0,
    grayscale: 0,
    sepia: 0,
  }),
  Object.freeze({
    id: "bw",
    label: "黑白",
    brightness: 102,
    contrast: 122,
    saturate: 0,
    hue: 0,
    grayscale: 100,
    sepia: 0,
  }),
  Object.freeze({
    id: "vintage",
    label: "复古",
    brightness: 98,
    contrast: 106,
    saturate: 85,
    hue: -5,
    grayscale: 0,
    sepia: 42,
  }),
  Object.freeze({
    id: "sharp",
    label: "锐利感",
    brightness: 104,
    contrast: 126,
    saturate: 115,
    hue: 0,
    grayscale: 0,
    sepia: 0,
  }),
]);

export const FILTER_PRESET_MAP = Object.freeze(
  Object.fromEntries(FILTER_PRESETS.map((p) => [p.id, p]))
);

export const FILTER_PRESET_IDS = Object.freeze([...FILTER_PRESETS.map((p) => p.id), "custom"]);

function roundN(value, digits = 4) {
  const factor = 10 ** digits;
  const n = Math.round(Number(value) * factor) / factor;
  return Object.is(n, -0) ? 0 : n;
}

function clampNum(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampInt(value, min, max, fallback) {
  return Math.round(clampNum(value, min, max, fallback));
}

// ==================== F016: Cinema / Aspect Ratio & Fit ====================

export function normalizeFitMode(mode) {
  const s = typeof mode === "string" ? mode.trim() : "";
  return FIT_MODE_IDS.includes(s) ? s : "default";
}

/**
 * 判定当前视频是否为竖屏直播（高度明显大于宽度）。
 */
export function isVerticalStream(mediaWidth, mediaHeight) {
  const w = Number(mediaWidth);
  const h = Number(mediaHeight);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return false;
  return h > w * 1.05;
}

/**
 * 计算 2.39:1 影院模式的精确裁切 `clip-path: inset(...)` 百分比。
 * - 常规 16:9 容器（aspect < 2.39）：裁切上下黑边（约 12.81%）
 * - 超宽 32:9 容器（aspect > 2.39）：裁切左右黑边
 */
export function computeCinemaClip({
  stageWidth = 0,
  stageHeight = 0,
  targetAspect = CINEMA_ASPECT_RATIO,
} = {}) {
  const w = Number(stageWidth);
  const h = Number(stageHeight);
  const aspectTarget = Number(targetAspect) > 0 ? Number(targetAspect) : CINEMA_ASPECT_RATIO;

  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return {
      insetX: 0,
      insetY: CINEMA_FALLBACK_INSET_PCT,
      clipPath: `inset(${CINEMA_FALLBACK_INSET_PCT}% 0% ${CINEMA_FALLBACK_INSET_PCT}% 0%)`,
    };
  }

  const stageAspect = w / h;
  if (Math.abs(stageAspect - aspectTarget) < 0.01) {
    return { insetX: 0, insetY: 0, clipPath: "" };
  }

  if (stageAspect < aspectTarget) {
    // 容器偏窄/偏高：裁切上下形成 2.39:1 宽银幕黑边
    const insetY = roundN(Math.max(0, Math.min(45, ((1 - stageAspect / aspectTarget) / 2) * 100)), 2);
    return {
      insetX: 0,
      insetY,
      clipPath: insetY > 0 ? `inset(${insetY}% 0% ${insetY}% 0%)` : "",
    };
  }

  // 容器比 2.39:1 更宽（如 32:9 带鱼屏）：裁切左右保持 2.39:1
  const insetX = roundN(Math.max(0, Math.min(45, ((1 - aspectTarget / stageAspect) / 2) * 100)), 2);
  return {
    insetX,
    insetY: 0,
    clipPath: insetX > 0 ? `inset(0% ${insetX}% 0% ${insetX}%)` : "",
  };
}

/**
 * 综合解析画面比例适配计划：
 * - 检测到竖屏直播时，除非用户主动选择或在配置中显式允许（`allowVerticalOverride = true`），
 *   否则自动保持 `default (contain)` 并返回提示文案，避免无意强制拉伸/裁切。
 */
export function resolveFitPlan({
  mode = "default",
  stageWidth = 0,
  stageHeight = 0,
  mediaWidth = 0,
  mediaHeight = 0,
  allowVerticalOverride = false,
} = {}) {
  const requestedMode = normalizeFitMode(mode);
  const vertical = isVerticalStream(mediaWidth, mediaHeight);
  const protectedVertical = vertical && requestedMode !== "default" && !allowVerticalOverride;
  const effectiveMode = protectedVertical ? "default" : requestedMode;

  const meta = FIT_MODES.find((m) => m.id === effectiveMode) || FIT_MODES[0];
  const cinema =
    effectiveMode === "cinema"
      ? computeCinemaClip({ stageWidth, stageHeight, targetAspect: CINEMA_ASPECT_RATIO })
      : { insetX: 0, insetY: 0, clipPath: "" };

  let notice = "";
  if (vertical) {
    const dimTag =
      mediaWidth > 0 && mediaHeight > 0 ? ` (${Math.round(mediaWidth)}×${Math.round(mediaHeight)})` : "";
    if (protectedVertical) {
      const reqMeta = FIT_MODES.find((m) => m.id === requestedMode);
      notice = `检测到竖屏直播${dimTag}，已自动保持原始比例以防畸变；如需强制「${reqMeta?.label || requestedMode}」请重新选择或开启竖屏强制适配`;
    } else if (effectiveMode === "default") {
      notice = `检测到竖屏直播${dimTag}，当前保持原始比例不拉伸`;
    } else {
      notice = `检测到竖屏直播${dimTag}，已按手动选择应用「${meta.label}」，可一键重置`;
    }
  }

  return {
    requestedMode,
    effectiveMode,
    objectFit: meta.objectFit,
    clipPath: cinema.clipPath,
    insetX: cinema.insetX,
    insetY: cinema.insetY,
    isVertical: vertical,
    protectedVertical,
    notice,
  };
}

// ==================== F017: Video Color & Filter Presets ====================

export function normalizeFilterValues(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  return {
    brightness: clampInt(
      src.brightness,
      FILTER_LIMITS.brightness.min,
      FILTER_LIMITS.brightness.max,
      FILTER_LIMITS.brightness.default
    ),
    contrast: clampInt(
      src.contrast,
      FILTER_LIMITS.contrast.min,
      FILTER_LIMITS.contrast.max,
      FILTER_LIMITS.contrast.default
    ),
    saturate: clampInt(
      src.saturate,
      FILTER_LIMITS.saturate.min,
      FILTER_LIMITS.saturate.max,
      FILTER_LIMITS.saturate.default
    ),
    hue: clampInt(src.hue, FILTER_LIMITS.hue.min, FILTER_LIMITS.hue.max, FILTER_LIMITS.hue.default),
    grayscale: clampInt(
      src.grayscale,
      FILTER_LIMITS.grayscale.min,
      FILTER_LIMITS.grayscale.max,
      FILTER_LIMITS.grayscale.default
    ),
    sepia: clampInt(
      src.sepia,
      FILTER_LIMITS.sepia.min,
      FILTER_LIMITS.sepia.max,
      FILTER_LIMITS.sepia.default
    ),
  };
}

/**
 * 解析滤镜预设：返回完整滑块数值（未知预设安全回退至 `default`）。
 */
export function resolveFilterPreset(presetId) {
  const preset = FILTER_PRESET_MAP[presetId] || FILTER_PRESET_MAP.default;
  return {
    preset: preset.id,
    label: preset.label,
    brightness: preset.brightness,
    contrast: preset.contrast,
    saturate: preset.saturate,
    hue: preset.hue,
    grayscale: preset.grayscale,
    sepia: preset.sepia,
  };
}

/**
 * 根据当前滤镜滑块数值反查匹配的预设 ID（未命中则返回 `"custom"`）。
 */
export function matchFilterPreset(raw = {}) {
  const v = normalizeFilterValues(raw);
  for (const p of FILTER_PRESETS) {
    if (
      p.brightness === v.brightness &&
      p.contrast === v.contrast &&
      p.saturate === v.saturate &&
      p.hue === v.hue &&
      p.grayscale === v.grayscale &&
      p.sepia === v.sepia
    ) {
      return p.id;
    }
  }
  return "custom";
}

export function isFilterNeutral(raw = {}) {
  const v = normalizeFilterValues(raw);
  return (
    v.brightness === 100 &&
    v.contrast === 100 &&
    v.saturate === 100 &&
    v.hue === 0 &&
    v.grayscale === 0 &&
    v.sepia === 0
  );
}

/**
 * 将百分比/角度滤镜状态转换为 `ctx.player.setFilterLayer("video-visual", spec)` 所需的图层对象。
 * 当全部参数处于默认值时返回 `null`，避免对视频表面添加空滤镜合成层。
 */
export function buildFilterLayerSpec(raw = {}, { order = 10 } = {}) {
  const v = normalizeFilterValues(raw);
  if (isFilterNeutral(v)) return null;
  return {
    order,
    brightness: roundN(v.brightness / 100, 4),
    contrast: roundN(v.contrast / 100, 4),
    saturate: roundN(v.saturate / 100, 4),
    hueRotate: v.hue,
    grayscale: roundN(v.grayscale / 100, 4),
    sepia: roundN(v.sepia / 100, 4),
  };
}

/**
 * 拼装可直接校验的 CSS `filter` 字符串（与 `core/player.js` `composeFilter` 输出语义完全一致）。
 */
export function buildFilterCss(raw = {}) {
  const spec = buildFilterLayerSpec(raw);
  if (!spec) return "";
  const tokens = [];
  if (spec.brightness !== 1) tokens.push(`brightness(${spec.brightness})`);
  if (spec.contrast !== 1) tokens.push(`contrast(${spec.contrast})`);
  if (spec.saturate !== 1) tokens.push(`saturate(${spec.saturate})`);
  if (spec.hueRotate !== 0) tokens.push(`hue-rotate(${spec.hueRotate}deg)`);
  if (spec.grayscale !== 0) tokens.push(`grayscale(${spec.grayscale})`);
  if (spec.sepia !== 0) tokens.push(`sepia(${spec.sepia})`);
  return tokens.join(" ");
}

// ==================== F018 (Mirror/Rotate) + F021 (Zoom/Pan) ====================

/**
 * 将任意角度归一化为 `0 | 90 | 180 | 270`。
 */
export function normalizeRotation(deg) {
  const n = Number(deg);
  if (!Number.isFinite(n)) return 0;
  const snapped = Math.round(n / 90) * 90;
  const mod = ((snapped % 360) + 360) % 360;
  return mod === 360 ? 0 : mod;
}

export function stepRotation(currentDeg, deltaDeg = 90) {
  return normalizeRotation(normalizeRotation(currentDeg) + Number(deltaDeg || 0));
}

/**
 * 计算旋转自适应缩放比：
 * - `0°` / `180°` → `1`
 * - `90°` / `270°` → `min(w / h, h / w)`，保证旋转后画面完整留在容器内不被裁切。
 */
export function computeRotateScale(rotateDeg, containerWidth, containerHeight) {
  const rot = normalizeRotation(rotateDeg);
  if (rot === 0 || rot === 180) return 1;
  const w = Number(containerWidth);
  const h = Number(containerHeight);
  if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) return 1;
  return roundN(Math.min(w / h, h / w), 4);
}

export function clampZoom(zoom) {
  const n = Number(zoom);
  if (!Number.isFinite(n)) return ZOOM_MIN;
  return roundN(Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, n)), 3);
}

/**
 * 计算滚轮触发后的下一级缩放倍率（向下滚缩小，向上滚放大）。
 */
export function computeNextZoom(
  currentZoom,
  deltaY,
  { step = ZOOM_WHEEL_STEP, min = ZOOM_MIN, max = ZOOM_MAX } = {}
) {
  const cur = clampZoom(currentZoom);
  const dy = Number(deltaY);
  if (!Number.isFinite(dy) || dy === 0) return cur;

  const direction = dy < 0 ? 1 : -1;
  const magnitude = Math.min(2, Math.max(0.2, Math.abs(dy) / 100));
  const factor = 1 + Math.max(0.02, Number(step) || ZOOM_WHEEL_STEP) * magnitude;
  let next = direction > 0 ? cur * factor : cur / factor;

  // 接近 1.0x 缩小时自然吸附回 1.0x，避免停在 1.01x
  if (direction < 0 && next < min + 0.03) {
    next = min;
  }
  return roundN(Math.min(max, Math.max(min, next)), 3);
}

/**
 * 计算给定缩放、旋转与舞台尺寸下允许的最大平移范围，并将 `(panX, panY)` 钳位在安全边界内。
 * - `0° / 180°`：可视尺寸 `(stageW * zoom, stageH * zoom)`
 * - `90° / 270°`：可视尺寸 `(stageH * rotateScale * zoom, stageW * rotateScale * zoom)`
 */
export function clampPan({
  panX = 0,
  panY = 0,
  zoom = 1,
  rotate = 0,
  rotateScale,
  stageWidth = 0,
  stageHeight = 0,
} = {}) {
  const z = clampZoom(zoom);
  const w = Number(stageWidth);
  const h = Number(stageHeight);

  if (z <= 1 || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
    return { panX: 0, panY: 0, maxPanX: 0, maxPanY: 0 };
  }

  const rot = normalizeRotation(rotate);
  const rScale =
    Number.isFinite(Number(rotateScale)) && Number(rotateScale) > 0
      ? Number(rotateScale)
      : computeRotateScale(rot, w, h);

  const quarterTurn = rot === 90 || rot === 270;
  const visualWidth = (quarterTurn ? h : w) * rScale * z;
  const visualHeight = (quarterTurn ? w : h) * rScale * z;

  const maxPanX = roundN(Math.max(0, (visualWidth - w) / 2), 2);
  const maxPanY = roundN(Math.max(0, (visualHeight - h) / 2), 2);

  const px = Number.isFinite(Number(panX)) ? Number(panX) : 0;
  const py = Number.isFinite(Number(panY)) ? Number(panY) : 0;

  return {
    panX: roundN(Math.min(maxPanX, Math.max(-maxPanX, px)), 2),
    panY: roundN(Math.min(maxPanY, Math.max(-maxPanY, py)), 2),
    maxPanX,
    maxPanY,
  };
}

/**
 * 光标锚点缩放纯数学：
 * 在 `translate(tx, ty) rotate(rot) scale(±z*s, z*s)` + `transform-origin: center center` 下，
 * 令指针相对舞台中心偏移 `u = (cursor - center)` 所指向的画面点在缩放前后保持屏幕位置不变：
 * `t_next = t_cur * (z_next / z_cur) + u * (1 - z_next / z_cur)`，并自动钳位平移边界。
 */
export function computeZoomAtPoint({
  currentZoom = 1,
  targetZoom = 1,
  panX = 0,
  panY = 0,
  cursorX = 0,
  cursorY = 0,
  stageRect = { left: 0, top: 0, width: 0, height: 0 },
  rotate = 0,
  rotateScale,
} = {}) {
  const z1 = clampZoom(currentZoom);
  const z2 = clampZoom(targetZoom);
  const rect = stageRect || {};
  const w = Number(rect.width) || 0;
  const h = Number(rect.height) || 0;
  const left = Number(rect.left) || 0;
  const top = Number(rect.top) || 0;

  if (z2 <= 1) {
    return { zoom: 1, panX: 0, panY: 0, maxPanX: 0, maxPanY: 0 };
  }

  if (w <= 0 || h <= 0) {
    return { zoom: z2, panX: 0, panY: 0, maxPanX: 0, maxPanY: 0 };
  }

  const offsetX = Number(cursorX) - left - w / 2;
  const offsetY = Number(cursorY) - top - h / 2;
  const ratio = z2 / z1;

  const rawPanX = (Number(panX) || 0) * ratio + offsetX * (1 - ratio);
  const rawPanY = (Number(panY) || 0) * ratio + offsetY * (1 - ratio);

  const clamped = clampPan({
    panX: rawPanX,
    panY: rawPanY,
    zoom: z2,
    rotate,
    rotateScale,
    stageWidth: w,
    stageHeight: h,
  });

  return {
    zoom: z2,
    ...clamped,
  };
}

/**
 * 拖拽平移增量计算 + 自动边界钳位。
 */
export function computePanByDelta({
  panX = 0,
  panY = 0,
  deltaX = 0,
  deltaY = 0,
  zoom = 1,
  rotate = 0,
  rotateScale,
  stageWidth = 0,
  stageHeight = 0,
} = {}) {
  return clampPan({
    panX: (Number(panX) || 0) + (Number(deltaX) || 0),
    panY: (Number(panY) || 0) + (Number(deltaY) || 0),
    zoom,
    rotate,
    rotateScale,
    stageWidth,
    stageHeight,
  });
}

/**
 * F018（水平镜像 + 90°旋转 + 自适应缩放比）与 F021（缩放 + 平移）统一合成：
 * 输出单条 `ctx.player.setTransformLayer("video-visual", layerSpec)` 规格，彻底杜绝互盖。
 */
export function composeVideoTransformSpec(state = {}, stage = {}, { order = 20 } = {}) {
  const flipX = !!state.flipX;
  const rotate = normalizeRotation(state.rotate);
  const zoom = clampZoom(state.zoom);
  const stageWidth = Number(stage.width ?? stage.stageWidth) || 0;
  const stageHeight = Number(stage.height ?? stage.stageHeight) || 0;

  const rotateScale = computeRotateScale(rotate, stageWidth, stageHeight);
  const clamped = clampPan({
    panX: state.panX,
    panY: state.panY,
    zoom,
    rotate,
    rotateScale,
    stageWidth,
    stageHeight,
  });

  const totalScale = roundN(rotateScale * zoom, 4);
  const isIdentity =
    !flipX && rotate === 0 && zoom === 1 && clamped.panX === 0 && clamped.panY === 0;

  const layerSpec = isIdentity
    ? null
    : {
        order,
        transformOrigin: "center center",
        translateX: clamped.panX,
        translateY: clamped.panY,
        rotate,
        scale: totalScale,
        flipX,
      };

  return {
    layerSpec,
    isIdentity,
    flipX,
    rotate,
    zoom,
    rotateScale,
    totalScale,
    panX: clamped.panX,
    panY: clamped.panY,
    maxPanX: clamped.maxPanX,
    maxPanY: clamped.maxPanY,
  };
}

/**
 * 判断当前是否处于任何非默认画面状态（供重置按钮/角标高亮使用）。
 */
export function hasActiveVisualTransform(state = {}) {
  const flipX = !!state.flipX;
  const rotate = normalizeRotation(state.rotate);
  const zoom = clampZoom(state.zoom);
  return flipX || rotate !== 0 || zoom > 1;
}
