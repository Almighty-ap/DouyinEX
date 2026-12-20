/** 画面弹幕（抖音 CanvasDanmakuPlugin）相关纯函数，便于单测 */

/** 从 addBarrage 的 params 提取文本与特征 */
export function extractBarrage(params) {
  const content = Array.isArray(params && params.content) ? params.content : [];
  const text = content
    .filter((c) => c && c.type === "text")
    .map((c) => String(c.text == null ? "" : c.text))
    .join("")
    .trim();
  const hasImage = content.some((c) => c && c.type === "image");
  return {
    id: String((params && params.id) || ""),
    text,
    hasImage,
    // 自己发的弹幕带边框，不应被屏蔽规则误伤
    isSelf: !!(params && params.borderWidth),
    // 画面上的送礼流水弹幕（如「xxx 送出粉丝团灯牌 x 1」），不应挂 +1 跟发按钮
    isGift: hasImage && /\s*送出.+\sx\s*\d+$/i.test(text),
    content,
  };
}

/** 弹幕显示区域预设：起点与终点均为播放器高度的比例（0 = 顶部，1 = 底部） */
export const DM_AREAS = [
  { key: "top", label: "顶部 1/4", start: 0, end: 0.25 },
  { key: "half", label: "上半屏", start: 0, end: 0.5 },
  { key: "upper75", label: "上 3/4", start: 0, end: 0.75 },
  { key: "full", label: "全屏", start: 0, end: 1 },
  { key: "bottomHalf", label: "下半屏", start: 0.5, end: 1 },
];

export const DM_AREA_DEFAULT = "half";

/** 取显示区域预设；未知值一律回退默认（上半屏） */
export function resolveArea(key) {
  return (
    DM_AREAS.find((a) => a.key === key) ||
    DM_AREAS.find((a) => a.key === DM_AREA_DEFAULT)
  );
}

/** 弹幕速度档位 1（最慢）~ 10（最快），5 与抖音原生默认一致 */
export const DM_SPEED_DEFAULT = 5;
export const DM_SPEED_MIN = 1;
export const DM_SPEED_MAX = 10;

// 抖音原生 speed 的单位是「穿过整屏所需的毫秒数」：数值越小越快
// （原生「移动速度」只有 3 档：较慢 18000 / 适中 14400 / 较快 10800）
export const DM_SPEED_MS_MIN = 2000;
export const DM_SPEED_MS_MAX = 60000;
export const DM_SPEED_MS_DEFAULT = 14400;

/** 把任意 speed 值夹到可用区间；非法值回退默认（适中） */
export function clampSpeedMs(ms, fallback = DM_SPEED_MS_DEFAULT) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(DM_SPEED_MS_MAX, Math.max(DM_SPEED_MS_MIN, Math.round(n)));
}

// 档位对应的移动速度 px/秒；14400 px/分钟（抖音原生默认）÷ 60 = 240
const SPEED_PPS = [96, 132, 168, 204, 240, 288, 348, 420, 504, 600];

/** 速度档位 → 弹幕移动速度（px/秒）；越界与非法值一律夹取到合法档位 */
export function speedLevelToPps(level) {
  const n = Math.round(Number(level));
  const lv = Number.isFinite(n)
    ? Math.min(DM_SPEED_MAX, Math.max(DM_SPEED_MIN, n))
    : DM_SPEED_DEFAULT;
  return SPEED_PPS[lv - 1];
}

/**
 * 密集时的取舍：轨道全被占用时有两种策略，互为代价，由面板开关交给用户选（见 D-23）。
 * - 默认（`avoidOverlap = false`）**优先不丢弹幕**：同轨道最多等 `OVERLAP_WAIT_MS`，
 *   超过就直接出发、允许与同轨道前一条适度重叠，一条都不会丢；
 * - `avoidOverlap = true` **优先减少重叠**：继续等到轨道空出（画面更干净），但等待超过
 *   `OVERLAP_DROP_MS` 的这条丢弃——再等下去它与发送时刻脱节太远，屏上也会积压动画。
 */
export const OVERLAP_WAIT_MS = 1500;
export const OVERLAP_DROP_MS = 4000;

/**
 * 选轨道：优先用已空出的轨道，全都被占用时挑最早空出的那条。
 * 返回 `{ lane, startAt, drop }`，`startAt` 是出发时刻（ms），`drop` 为 true 表示按当前策略丢弃这条。
 * 立刻出发的重叠场景下 `startAt` 就是 `now`，调用方据此只把轨道时间戳往前推、不回拨。
 */
export function pickLane({ lanes, now, avoidOverlap = false }) {
  if (!Array.isArray(lanes) || !lanes.length) return { lane: 0, startAt: now, drop: false };
  let lane = 0;
  let earliest = Infinity;
  for (let i = 0; i < lanes.length; i++) {
    if (lanes[i] <= now) return { lane: i, startAt: now, drop: false };
    if (lanes[i] < earliest) {
      earliest = lanes[i];
      lane = i;
    }
  }
  const wait = earliest - now;
  if (avoidOverlap) {
    return wait > OVERLAP_DROP_MS
      ? { lane, startAt: earliest, drop: true }
      : { lane, startAt: earliest, drop: false };
  }
  return wait > OVERLAP_WAIT_MS
    ? { lane, startAt: now, drop: false }
    : { lane, startAt: earliest, drop: false };
}

/**
 * 操作行（`+1` / `收藏`）相对弹幕的偏移量：把它夹回播放器可见区。
 *
 * 操作行与弹幕文字左对齐，于是弹幕**左端飘出画面**之后按钮跟着出了左边；
 * 反过来，弹幕**刚进画面**（左端还在画面右边缘外）时整排按钮又都还在右边——
 * 这两段时间里都点不到（实测宽度 538px 的弹幕，前一种状态持续约 4.7 秒、占一趟的 1/3）。
 * 另外显示区域选「全屏」时，最下面一条轨道的弹幕，操作行会被层底裁掉，需要翻到文字上方。
 *
 * 入参均为视口坐标（px）：`row*` 是操作行**未加偏移时**的自然矩形，`layer*` 是渲染层可见区，
 * `itemTop` 是弹幕盒子顶边。返回 `{ dx, dy }`，调用方据此设 `translate(dx, dy)`。
 */
export function clampActionsOffset({
  rowLeft,
  rowTop,
  rowWidth,
  rowHeight,
  rowBottom,
  layerLeft,
  layerRight,
  layerTop,
  layerBottom,
  itemTop,
}) {
  // 水平：把左端夹进 [可见区左, 可见区右 - 操作行宽]；操作行比可见区还宽时贴左边缘
  const maxLeft = Math.max(layerLeft, layerRight - rowWidth);
  const dx = Math.round(Math.min(Math.max(rowLeft, layerLeft), maxLeft)) - Math.round(rowLeft);
  // 垂直：下方放得下就维持下方；下方放不下但上方放得下就翻到文字上方；两边都放不下维持下方
  const fitsBelow = rowBottom <= layerBottom - 1;
  const aboveTop = itemTop - rowHeight - 2;
  const fitsAbove = aboveTop >= layerTop + 1;
  const dy = fitsBelow || !fitsAbove ? 0 : Math.round(aboveTop - rowTop);
  return { dx, dy };
}

/** 可用轨道数：按 maxHeightRate 限制占用高度 */
export function getLaneCount({ height, channelHeight, maxHeightRate }) {
  if (!height || !channelHeight) return 1;
  const usable = Math.min(height, (maxHeightRate || 1) * height);
  return Math.max(1, Math.floor(usable / channelHeight));
}

function clampFinite(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function buildStrokeShadow(widthPx, color = "rgba(0,0,0,.85)") {
  const w = Math.max(0.5, Math.min(6, Number(widthPx) || 1));
  const c = String(color || "rgba(0,0,0,.85)");
  return `${-w}px ${-w}px 0 ${c}, ${w}px ${-w}px 0 ${c}, ${-w}px ${w}px 0 ${c}, ${w}px ${w}px 0 ${c}, 0 0 ${Math.round(w * 2)}px ${c}`;
}

/**
 * 合并基础弹幕外观与 `danmakuBridge.getStyleOverrides()` 返回的样式覆写（纯函数，便于单测）。
 * 支持：fontSize、opacity、speedMs / speed、area / areaStart / areaEnd、
 * color / monoColor、stroke / strokeWidth / strokeColor / textShadow、
 * stripBackground / stripFancyBackground、fontWeight、fontFamily。
 */
export function resolveDanmakuStyle(baseStyle = {}, overrides = {}) {
  const base = baseStyle && typeof baseStyle === "object" ? baseStyle : {};
  const ov = overrides && typeof overrides === "object" ? overrides : {};

  const fontSize = Math.round(clampFinite(ov.fontSize ?? base.fontSize, 8, 80, 20));

  const rawOpacity = ov.opacity !== undefined ? Number(ov.opacity) : Number(base.opacity);
  const normalizedOpacity = Number.isFinite(rawOpacity)
    ? rawOpacity > 1
      ? rawOpacity / 100
      : rawOpacity
    : 0.8;
  const opacity = clampFinite(normalizedOpacity, 0.05, 1, 0.8);

  let speedMs = base.speedMs ?? null;
  if (ov.speedMs !== undefined) {
    speedMs = ov.speedMs === null ? null : clampSpeedMs(ov.speedMs);
  }
  const fallbackPps =
    ov.speed !== undefined
      ? speedLevelToPps(ov.speed)
      : Number.isFinite(Number(ov.fallbackPps)) && Number(ov.fallbackPps) > 0
        ? Number(ov.fallbackPps)
        : Number.isFinite(Number(base.fallbackPps)) && Number(base.fallbackPps) > 0
          ? Number(base.fallbackPps)
          : speedLevelToPps(DM_SPEED_DEFAULT);

  let areaStart = clampFinite(base.areaStart, 0, 0.9, 0);
  let areaEnd = clampFinite(base.areaEnd, 0.1, 1, 0.5);
  const explicitBounds =
    (ov.areaStart !== undefined && ov.areaStart !== base.areaStart) ||
    (ov.areaEnd !== undefined && ov.areaEnd !== base.areaEnd);

  if (typeof ov.area === "string" && ov.area !== base.area && !explicitBounds) {
    const resolved = resolveArea(ov.area);
    areaStart = resolved.start;
    areaEnd = resolved.end;
  } else {
    if (ov.areaStart !== undefined) areaStart = clampFinite(ov.areaStart, 0, 0.9, areaStart);
    if (ov.areaEnd !== undefined) areaEnd = clampFinite(ov.areaEnd, 0.1, 1, areaEnd);
  }
  if (areaEnd <= areaStart + 0.05) {
    areaEnd = Math.min(1, Math.max(areaStart + 0.1, 0.1));
  }

  const monoColor =
    typeof ov.monoColor === "string" && ov.monoColor.trim() ? ov.monoColor.trim() : null;
  const color = monoColor || (typeof ov.color === "string" && ov.color.trim() ? ov.color.trim() : base.color || "#fff");

  let textShadow = null;
  if (typeof ov.textShadow === "string") {
    textShadow = ov.textShadow;
  } else if (ov.stroke === false || ov.stroke === "none" || ov.strokeWidth === 0) {
    textShadow = "none";
  } else if (typeof ov.stroke === "string" && ov.stroke.trim()) {
    textShadow = ov.stroke.trim();
  } else if (Number.isFinite(Number(ov.strokeWidth)) && Number(ov.strokeWidth) > 0) {
    textShadow = buildStrokeShadow(Number(ov.strokeWidth), ov.strokeColor);
  } else if (typeof ov.strokeColor === "string" && ov.strokeColor.trim()) {
    textShadow = buildStrokeShadow(1, ov.strokeColor.trim());
  }

  const stripBackground = !!(ov.stripBackground ?? ov.stripFancyBackground ?? base.stripBackground);
  const fontWeight =
    ov.fontWeight !== undefined && ov.fontWeight !== null && String(ov.fontWeight).trim()
      ? String(ov.fontWeight).trim()
      : null;
  const fontFamily =
    typeof ov.fontFamily === "string" && ov.fontFamily.trim() ? ov.fontFamily.trim() : null;

  return {
    fontSize,
    opacity,
    speedMs,
    fallbackPps,
    areaStart,
    areaEnd,
    color,
    monoColor,
    textShadow,
    stripBackground,
    fontWeight,
    fontFamily,
  };
}

/**
 * 悬浮弹幕悬停状态机（纯 JS，可注入定时器/焦点判定便于单测）：
 * - 修复 BUG-9：`beforeRemove(el)` 在 MAX_ITEMS 裁切移除当前悬停元素前调用 `cancelLeave()` 并彻底重置悬停状态，
 *   防止残留宽限定时器在后续误释放新悬停目标；
 * - Keepalive 安全：`dropStale()` 通过注入的 `isFocused()`（`earlyHooks.isRealDocumentFocused()`）判定真实焦点。
 */
export function createDanmakuHoverController({
  graceMs = 180,
  isConnected = (el) => !!el?.isConnected,
  isPointerOver = () => false,
  isFocused = () => true,
  onEnter = () => {},
  onRelease = () => {},
  onPlaceActions = () => {},
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  let hoverEl = null;
  let leaveTimer = null;

  function cancelLeave() {
    if (leaveTimer === null || leaveTimer === undefined) return;
    clearTimer(leaveTimer);
    leaveTimer = null;
  }

  function release(layer) {
    cancelLeave();
    const el = hoverEl;
    if (!el) return false;
    hoverEl = null;
    onRelease(el, layer);
    return true;
  }

  function begin(layer, el) {
    if (hoverEl && !isConnected(hoverEl)) {
      cancelLeave();
      hoverEl = null;
    }
    if (hoverEl === el) {
      cancelLeave();
      return;
    }
    if (hoverEl && !isPointerOver(hoverEl)) {
      release(layer);
    }
    if (hoverEl) return;
    cancelLeave();
    hoverEl = el;
    onEnter(el, layer);
    onPlaceActions(el, layer);
  }

  function scheduleEnd(layer, el) {
    if (hoverEl !== el) return;
    cancelLeave();
    leaveTimer = setTimer(() => {
      leaveTimer = null;
      release(layer);
    }, graceMs);
  }

  /** BUG-9 修复：在 MAX_ITEMS 裁切或外部强制移除节点前先清定时器并重置悬停态 */
  function beforeRemove(layer, el) {
    if (!el || el !== hoverEl) return false;
    return release(layer);
  }

  function dropStale(layer) {
    if (!hoverEl) return false;
    if (!layer) {
      cancelLeave();
      hoverEl = null;
      return true;
    }
    if (!isConnected(hoverEl) || !isFocused() || !isPointerOver(hoverEl)) {
      release(layer);
      return true;
    }
    onPlaceActions(hoverEl, layer);
    return false;
  }

  function reset(layer = null) {
    cancelLeave();
    if (hoverEl && layer) {
      onRelease(hoverEl, layer);
    }
    hoverEl = null;
  }

  return {
    getHoverEl: () => hoverEl,
    hasPendingLeave: () => leaveTimer !== null && leaveTimer !== undefined,
    cancelLeave,
    begin,
    scheduleEnd,
    release,
    beforeRemove,
    dropStale,
    reset,
  };
}
