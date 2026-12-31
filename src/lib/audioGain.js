/**
 * 纯 JS 播放控制与 Web Audio 增益算法库（零 DOM / GM / CSS 依赖，纯 Node 可测）。
 * 覆盖：
 * - F023 滚轮调音量步进、自动取消静音、OSD 格式化与排除区域判定
 * - F013 倍速校验与循环步进（0.5x–2.0x）
 * - F015 直播缓冲 ±N 秒回看安全边界钳位（[start(0), end(len-1) - 0.3]）
 * - F031 Web Audio 增益（100%–400% / dB）、防破音压限参数、4 档 EQ 预设、
 *        WASM/CORS 降级探测与 WeakMap 单次绑定守卫
 */

// ==================== 常量定义 ====================

export const VOLUME_STEP_MIN = 1;
export const VOLUME_STEP_MAX = 25;
export const VOLUME_STEP_DEFAULT = 5;

export const PLAYBACK_RATES = Object.freeze([0.5, 0.75, 1.0, 1.25, 1.5, 2.0]);
export const DEFAULT_PLAYBACK_RATE = 1.0;
export const PLAYBACK_RATE_TOLERANCE = 0.05;

export const MEDIASTREAM_SPEED_UNSUPPORTED_MSG =
  "当前直播为 WebCodecs 实时流，浏览器原生限制不支持倍速播放";
export const MEDIASTREAM_RECALL_UNSUPPORTED_MSG =
  "WebCodecs 实时流无本地回看缓冲，不支持 ±3s 回退";

export function formatMediaStreamRecallUnsupportedMsg(stepSec = RECALL_STEP_DEFAULT) {
  const step = clampRecallStep(Math.abs(Number(stepSec)) || RECALL_STEP_DEFAULT, RECALL_STEP_DEFAULT);
  return `WebCodecs 实时流无本地回看缓冲，不支持 ±${step}s 回退`;
}

export const RECALL_STEP_MIN = 1;
export const RECALL_STEP_MAX = 10;
export const RECALL_STEP_DEFAULT = 3;
export const RECALL_TAIL_MARGIN = 0.3;
export const RECALL_MIN_RANGE = 0.5;

export const GAIN_MIN = 1.0;
export const GAIN_MAX = 4.0;
export const GAIN_DEFAULT = 1.0;
export const GAIN_PCT_MIN = 100;
export const GAIN_PCT_MAX = 400;
export const GAIN_PCT_DEFAULT = 100;

export const COMPRESSOR_DEFAULTS = Object.freeze({
  threshold: -12,
  knee: 18,
  ratio: 8,
  attack: 0.003,
  release: 0.25,
});

export const EQ_PRESETS = Object.freeze({
  default: Object.freeze({
    id: "default",
    label: "默认",
    description: "直通原声，不做频段修饰",
    filters: Object.freeze([]),
  }),
  voice: Object.freeze({
    id: "voice",
    label: "人声清晰",
    description: "削减低频轰鸣并提升主播人声频段",
    filters: Object.freeze([
      Object.freeze({ type: "highpass", frequency: 100, gain: 0, Q: 0.7 }),
      Object.freeze({ type: "lowshelf", frequency: 180, gain: -3, Q: 0.7 }),
      Object.freeze({ type: "peaking", frequency: 2500, gain: 4.5, Q: 1.1 }),
      Object.freeze({ type: "peaking", frequency: 4500, gain: 2.5, Q: 1.2 }),
    ]),
  }),
  bass: Object.freeze({
    id: "bass",
    label: "低音增强",
    description: "增强低频厚度与节奏感，适合音乐/游戏直播",
    filters: Object.freeze([
      Object.freeze({ type: "lowshelf", frequency: 120, gain: 6, Q: 0.7 }),
      Object.freeze({ type: "peaking", frequency: 250, gain: 2, Q: 1.0 }),
      Object.freeze({ type: "highshelf", frequency: 8000, gain: 1, Q: 0.7 }),
    ]),
  }),
  night: Object.freeze({
    id: "night",
    label: "夜听柔和",
    description: "收敛刺耳高频与过重低频，适合夜间轻声听播",
    filters: Object.freeze([
      Object.freeze({ type: "lowshelf", frequency: 120, gain: -4, Q: 0.7 }),
      Object.freeze({ type: "peaking", frequency: 2000, gain: 1.5, Q: 0.9 }),
      Object.freeze({ type: "highshelf", frequency: 5500, gain: -5, Q: 0.7 }),
    ]),
  }),
});

export const EQ_PRESET_KEYS = Object.freeze(Object.keys(EQ_PRESETS));

export const WHEEL_EXCLUDE_SELECTORS = Object.freeze([
  ".douyin-player-controls",
  "#chatroom",
  ".webcast-chatroom",
  '[role="dialog"]',
  '[aria-modal="true"]',
  "#dyex-panel-host",
  "#dyex-toolbar-btn",
  ".dyex-toolbar-popover",
  "[data-dyex-wheel-ignore]",
]);

// ==================== 内部通用工具 ====================

function roundTo(n, decimals = 2) {
  const factor = Math.pow(10, decimals);
  const rounded = Math.round(n * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function isElementLike(node) {
  return (
    !!node &&
    typeof node === "object" &&
    node.nodeType === 1 &&
    typeof node.matches === "function"
  );
}

function isEditableNode(node) {
  if (!node || typeof node !== "object") return false;
  const tag = typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (node.isContentEditable === true) return true;
  if (typeof node.getAttribute === "function") {
    const ce = node.getAttribute("contenteditable");
    if (ce !== null && ce !== "false") return true;
    const role = node.getAttribute("role");
    if (role === "textbox" || role === "searchbox" || role === "combobox") return true;
  }
  return false;
}

// ==================== F023 滚轮调音量与排除守卫 ====================

export function clampVolumeStepPct(stepPct, fallback = VOLUME_STEP_DEFAULT) {
  const n = Number(stepPct);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(VOLUME_STEP_MAX, Math.max(VOLUME_STEP_MIN, Math.round(n)));
}

export function clampVolume(vol, fallback = 1) {
  const n = Number(vol);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, roundTo(n, 2)));
}

export function formatVolumeOsd(volume, muted = false) {
  const v = clampVolume(volume, 0);
  if (muted || v <= 0) return "静音";
  return `音量 ${Math.round(v * 100)}%`;
}

/**
 * 计算滚轮调音量后的目标音量、静音状态与 OSD 文案。
 * - `deltaY < 0`（向上滚）：增加音量并自动取消静音；
 * - `deltaY > 0`（向下滚）：降低音量，保持静音态不误解除；
 * - `deltaY === 0`：无变化。
 */
export function computeWheelVolume({
  currentVolume = 1,
  muted = false,
  deltaY = 0,
  stepPct = VOLUME_STEP_DEFAULT,
} = {}) {
  const prevVol = clampVolume(currentVolume, 1);
  const prevMuted = !!muted;
  const dy = Number(deltaY);
  const step = clampVolumeStepPct(stepPct) / 100;

  if (!Number.isFinite(dy) || dy === 0) {
    return {
      volume: prevVol,
      muted: prevMuted,
      percent: prevMuted ? 0 : Math.round(prevVol * 100),
      changed: false,
      osdText: formatVolumeOsd(prevVol, prevMuted),
    };
  }

  const direction = dy < 0 ? 1 : -1;
  // 静音态向上滚时，若原音量为 0 则直接从 0 起步加一档，并解除静音
  const baseVol = prevMuted && direction > 0 && prevVol <= 0 ? 0 : prevVol;
  const nextVol = clampVolume(baseVol + direction * step, prevVol);
  const nextMuted = direction > 0 ? false : prevMuted;
  const changed = nextVol !== prevVol || nextMuted !== prevMuted;

  return {
    volume: nextVol,
    muted: nextMuted,
    percent: nextMuted ? 0 : Math.round(nextVol * 100),
    changed,
    osdText: formatVolumeOsd(nextVol, nextMuted),
  };
}

/**
 * 判定滚轮事件是否应被音量控制忽略：
 * - 严格豁免 `ctrlKey`（保留给 VideoVisual 画面缩放）、`metaKey`、零位移；
 * - 仅在 `playerContainer` 内触发；
 * - 严格排除 `.douyin-player-controls`、`#chatroom`、`[role="dialog"]`、可编辑输入元素等。
 */
export function shouldIgnoreWheelEvent(event, { playerContainer = null, video = null } = {}) {
  if (!event || typeof event !== "object") {
    return { ignore: true, reason: "no_event" };
  }
  if (event.ctrlKey) {
    return { ignore: true, reason: "ctrl_zoom" };
  }
  if (event.metaKey) {
    return { ignore: true, reason: "meta_modifier" };
  }
  const dy = Number(event.deltaY);
  if (!Number.isFinite(dy) || dy === 0) {
    return { ignore: true, reason: "zero_delta" };
  }
  if (!playerContainer || !video) {
    return { ignore: true, reason: "no_player" };
  }

  const path =
    typeof event.composedPath === "function"
      ? event.composedPath()
      : event.target
        ? [event.target]
        : [];
  const target = path[0] || event.target || null;

  const insidePlayer =
    (typeof playerContainer.contains === "function" && target && playerContainer.contains(target)) ||
    path.includes(playerContainer);
  if (!insidePlayer) {
    return { ignore: true, reason: "outside_player" };
  }

  // 遍历事件穿透路径 + 祖先 closest 双重守卫（兼容 Shadow DOM 与普通树）
  const excludeSelector = WHEEL_EXCLUDE_SELECTORS.join(", ");
  for (const node of path) {
    if (isEditableNode(node)) {
      return { ignore: true, reason: "editable" };
    }
    if (isElementLike(node)) {
      try {
        if (node.matches(excludeSelector)) {
          return { ignore: true, reason: "excluded_zone" };
        }
      } catch {}
    }
  }

  if (isElementLike(target) && typeof target.closest === "function") {
    try {
      if (target.closest(excludeSelector)) {
        return { ignore: true, reason: "excluded_zone" };
      }
      if (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="searchbox"], [role="combobox"]')) {
        return { ignore: true, reason: "editable" };
      }
    } catch {}
  }

  return { ignore: false, reason: null };
}

// ==================== F013 播放倍速校验 ====================

export function isValidPlaybackRate(rate) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return false;
  return PLAYBACK_RATES.some((r) => Math.abs(r - n) < 1e-6);
}

export function normalizePlaybackRate(rate, fallback = DEFAULT_PLAYBACK_RATE) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return fallback;
  const exact = PLAYBACK_RATES.find((r) => Math.abs(r - n) < 1e-6);
  return exact !== undefined ? exact : fallback;
}

export function snapPlaybackRate(rate, fallback = DEFAULT_PLAYBACK_RATE) {
  const n = Number(rate);
  if (!Number.isFinite(n)) return fallback;
  let best = PLAYBACK_RATES[0];
  let bestDiff = Math.abs(n - best);
  for (let i = 1; i < PLAYBACK_RATES.length; i += 1) {
    const diff = Math.abs(n - PLAYBACK_RATES[i]);
    if (diff < bestDiff) {
      bestDiff = diff;
      best = PLAYBACK_RATES[i];
    }
  }
  return best;
}

export function getNextPlaybackRate(currentRate, direction = 1, { cycle = true } = {}) {
  const cur = snapPlaybackRate(currentRate, DEFAULT_PLAYBACK_RATE);
  const idx = PLAYBACK_RATES.indexOf(cur);
  const step = direction >= 0 ? 1 : -1;
  const nextIdx = idx + step;
  if (cycle) {
    return PLAYBACK_RATES[(nextIdx + PLAYBACK_RATES.length) % PLAYBACK_RATES.length];
  }
  return PLAYBACK_RATES[Math.min(PLAYBACK_RATES.length - 1, Math.max(0, nextIdx))];
}

export function formatPlaybackRate(rate) {
  const r = normalizePlaybackRate(rate, DEFAULT_PLAYBACK_RATE);
  return Number.isInteger(r) ? `${r}.0x` : `${r}x`;
}

/**
 * 安全设置 `<video>.playbackRate` 并校验浏览器真实回读值：
 * - 当 `target !== 1.0` 时，检测 `Boolean(video.srcObject)` / `streamMode === "mediastream"`，
 *   并在赋值后校验 `Math.abs(video.playbackRate - target) < tolerance`；
 * - 若浏览器拒绝（如 Chromium 对 WebCodecs MediaStream 静默钳制为 1.0），绝不写入 `dataset.dyexPlaybackRate`，
 *   避免误触发 SyncTimePro「已礼让手动倍速」与污染持久化配置。
 */
export function applyPlaybackRateSafely(
  video,
  rate,
  { streamMode = "", tolerance = PLAYBACK_RATE_TOLERANCE, writeDataset = true } = {}
) {
  const target = normalizePlaybackRate(rate, DEFAULT_PLAYBACK_RATE);
  if (!video || typeof video !== "object") {
    return {
      applied: false,
      rejected: false,
      reason: "no_video",
      rate: target,
      actualRate: null,
      isMediaStream: streamMode === "mediastream",
      message: "",
    };
  }

  const hasSrcObject = Boolean(video.srcObject);
  const isMediaStream = hasSrcObject || streamMode === "mediastream";

  if (target === DEFAULT_PLAYBACK_RATE) {
    try {
      video.playbackRate = DEFAULT_PLAYBACK_RATE;
    } catch {}
    if (writeDataset && video.dataset) {
      delete video.dataset.dyexPlaybackRate;
    }
    const actual = Number(video.playbackRate);
    return {
      applied: true,
      rejected: false,
      reason: null,
      rate: DEFAULT_PLAYBACK_RATE,
      actualRate: Number.isFinite(actual) ? actual : DEFAULT_PLAYBACK_RATE,
      isMediaStream,
      message: "",
    };
  }

  if (isMediaStream) {
    if (writeDataset && video.dataset) {
      delete video.dataset.dyexPlaybackRate;
    }
    const actual = Number(video.playbackRate);
    return {
      applied: false,
      rejected: true,
      reason: "mediastream_unsupported",
      rate: DEFAULT_PLAYBACK_RATE,
      actualRate: Number.isFinite(actual) ? actual : DEFAULT_PLAYBACK_RATE,
      isMediaStream: true,
      message: MEDIASTREAM_SPEED_UNSUPPORTED_MSG,
    };
  }

  try {
    video.playbackRate = target;
  } catch {
    if (writeDataset && video.dataset) {
      delete video.dataset.dyexPlaybackRate;
    }
    return {
      applied: false,
      rejected: true,
      reason: "set_error",
      rate: DEFAULT_PLAYBACK_RATE,
      actualRate: DEFAULT_PLAYBACK_RATE,
      isMediaStream: false,
      message: MEDIASTREAM_SPEED_UNSUPPORTED_MSG,
    };
  }

  const actualRate = Number(video.playbackRate);
  const tol = Number.isFinite(Number(tolerance)) && Number(tolerance) > 0
    ? Number(tolerance)
    : PLAYBACK_RATE_TOLERANCE;

  if (!Number.isFinite(actualRate) || Math.abs(actualRate - target) >= tol) {
    if (writeDataset && video.dataset) {
      delete video.dataset.dyexPlaybackRate;
    }
    return {
      applied: false,
      rejected: true,
      reason: "rate_rejected",
      rate: DEFAULT_PLAYBACK_RATE,
      actualRate: Number.isFinite(actualRate) ? actualRate : DEFAULT_PLAYBACK_RATE,
      isMediaStream: false,
      message: MEDIASTREAM_SPEED_UNSUPPORTED_MSG,
    };
  }

  if (writeDataset && video.dataset) {
    video.dataset.dyexPlaybackRate = String(target);
  }
  return {
    applied: true,
    rejected: false,
    reason: null,
    rate: target,
    actualRate,
    isMediaStream: false,
    message: "",
  };
}

/**
 * 评估当前播放器表面的倍速与缓冲回看能力（零 DOM 依赖，纯 Node 可测）。
 * 返回 `{ streamMode, canChangeSpeed, canSeek, reason }`。
 */
export function getPlaybackCapabilities(surface = null, video = null, proxy = null, lockedVideos = null) {
  const targetVideo = video || surface?.video || null;
  const isCanvas = Boolean(
    surface &&
      (surface.renderMode === "wasm-canvas" ||
        surface.mode === "canvas" ||
        surface.streamMode === "wasm-canvas")
  );
  const proxyCoreType =
    typeof proxy?.coreType === "string" ? proxy.coreType.trim().toLowerCase() : "";

  let streamMode = "unknown";
  if (isCanvas) {
    streamMode = "wasm-canvas";
  } else if (
    Boolean(targetVideo?.srcObject) ||
    surface?.streamMode === "mediastream" ||
    proxyCoreType === "mediastream"
  ) {
    streamMode = "mediastream";
  } else if (
    surface?.streamMode === "mse" ||
    proxyCoreType === "mse" ||
    Boolean(targetVideo?.currentSrc) ||
    Boolean(targetVideo?.src) ||
    (Number(targetVideo?.buffered?.length) || 0) > 0 ||
    (Number(targetVideo?.videoWidth) || 0) > 0 ||
    (Number(targetVideo?.readyState) || 0) > 0
  ) {
    streamMode = "mse";
  }

  if (isCanvas) {
    return { streamMode: "wasm-canvas", canChangeSpeed: false, canSeek: false, reason: "wasm-canvas" };
  }
  if (!targetVideo) {
    return { streamMode, canChangeSpeed: false, canSeek: false, reason: "no_video" };
  }
  if (streamMode === "mediastream") {
    return { streamMode: "mediastream", canChangeSpeed: false, canSeek: false, reason: "mediastream" };
  }

  const speedLocked = Boolean(
    lockedVideos && typeof lockedVideos.has === "function" && lockedVideos.has(targetVideo)
  );
  const seekableEmpty = Boolean(
    targetVideo.seekable && (Number(targetVideo.seekable.length) || 0) === 0
  );

  if (speedLocked) {
    return {
      streamMode,
      canChangeSpeed: false,
      canSeek: !seekableEmpty,
      reason: "speed_locked",
    };
  }

  return {
    streamMode,
    canChangeSpeed: true,
    canSeek: !seekableEmpty,
    reason: seekableEmpty ? "not_seekable" : null,
  };
}

// ==================== F015 直播缓冲 ±N 秒回看 ====================

export function clampRecallStep(stepSec, fallback = RECALL_STEP_DEFAULT) {
  const n = Number(stepSec);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(RECALL_STEP_MAX, Math.max(RECALL_STEP_MIN, Math.round(n)));
}

/**
 * 提取 `<video>.buffered`（TimeRanges 或测试 mock）的起止缓冲范围。
 */
export function extractBufferRange(buffered) {
  if (!buffered) return null;
  let len = 0;
  try {
    len = Number(buffered.length) || 0;
  } catch {
    return null;
  }
  if (len <= 0) return null;

  let start;
  let end;
  try {
    if (typeof buffered.start === "function" && typeof buffered.end === "function") {
      start = Number(buffered.start(0));
      end = Number(buffered.end(len - 1));
    } else if (Array.isArray(buffered) && Array.isArray(buffered[0])) {
      start = Number(buffered[0][0]);
      end = Number(buffered[len - 1][1]);
    } else {
      return null;
    }
  } catch {
    return null;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) {
    return null;
  }
  return {
    start,
    end,
    duration: roundTo(end - start, 3),
  };
}

/**
 * 计算直播缓冲内回看跳转目标：
 * - 严格限制在 `[buffered.start(0), buffered.end(len - 1) - 0.3]` 之间；
 * - 缓冲为空（`length === 0`）或有效范围 `< 0.5s` 时拒绝盲跳并返回友好提示原因。
 */
export function computeRecallSeek({
  currentTime,
  deltaSec,
  buffered,
  seekable = undefined,
  hasSrcObject = false,
  streamMode = "",
  tailMargin = RECALL_TAIL_MARGIN,
  minRange = RECALL_MIN_RANGE,
} = {}) {
  const cur = Number(currentTime);
  const delta = Number(deltaSec);
  if (!Number.isFinite(cur) || cur < 0) {
    return {
      ok: false,
      reason: "invalid_time",
      message: "播放器尚未就绪，暂无法回看",
    };
  }
  if (!Number.isFinite(delta) || delta === 0) {
    return {
      ok: false,
      reason: "zero_delta",
      message: "回看步进无效",
    };
  }

  const isMs = hasSrcObject || streamMode === "mediastream";
  const stepMsg = formatMediaStreamRecallUnsupportedMsg(Math.abs(delta));

  const range = extractBufferRange(buffered);
  if (!range) {
    if (isMs) {
      return {
        ok: false,
        reason: "mediastream_no_buffer",
        message: stepMsg,
      };
    }
    return {
      ok: false,
      reason: "empty_buffer",
      message: "当前直播流无可回看缓冲（可能为 WebCodecs 或软解模式）",
    };
  }

  let seekableRange = null;
  if (seekable !== undefined && seekable !== null) {
    seekableRange = extractBufferRange(seekable);
    if (!seekableRange) {
      return {
        ok: false,
        reason: isMs ? "mediastream_no_buffer" : "not_seekable",
        message: isMs ? stepMsg : "当前直播流不支持时间跳转",
      };
    }
  }

  if (range.duration < minRange) {
    return {
      ok: false,
      reason: "short_buffer",
      range,
      message: `当前缓冲不足 ${minRange} 秒，暂无法回看`,
    };
  }

  const margin = Number.isFinite(Number(tailMargin)) ? Math.max(0, Number(tailMargin)) : RECALL_TAIL_MARGIN;
  let minTime = range.start;
  let maxTime = Math.max(minTime, roundTo(range.end - margin, 3));
  if (seekableRange) {
    minTime = Math.max(minTime, seekableRange.start);
    maxTime = Math.min(maxTime, seekableRange.end);
    if (maxTime < minTime) {
      return {
        ok: false,
        reason: "not_seekable",
        range,
        message: "当前直播流无可寻址回看区间",
      };
    }
  }
  const rawTarget = cur + delta;
  const targetTime = roundTo(Math.min(maxTime, Math.max(minTime, rawTarget)), 3);
  const actualDelta = roundTo(targetTime - cur, 2);
  const clamped = Math.abs(targetTime - rawTarget) > 1e-4;
  const moved = Math.abs(actualDelta) >= 0.05;

  let boundary = null;
  if (clamped) {
    boundary = rawTarget < minTime ? "start" : "end";
  }

  return {
    ok: true,
    reason: null,
    targetTime,
    minTime,
    maxTime,
    rawTarget: roundTo(rawTarget, 3),
    actualDelta,
    clamped,
    moved,
    boundary,
    range,
  };
}

/**
 * 安全写入 `<video>.currentTime` 并校验 `seekable` 与回读位移，防止浏览器静默忽略跳转时弹出虚假回看 OSD。
 */
export function applyRecallSeekSafely(
  video,
  targetTime,
  { beforeTime = null, minMoveSec = 0.05 } = {}
) {
  if (!video || typeof video !== "object") {
    return { applied: false, rejected: true, reason: "no_video", actualTime: null, actualDelta: 0 };
  }
  const target = Number(targetTime);
  if (!Number.isFinite(target) || target < 0) {
    return { applied: false, rejected: true, reason: "invalid_target", actualTime: null, actualDelta: 0 };
  }
  const before =
    beforeTime !== null && beforeTime !== undefined && Number.isFinite(Number(beforeTime))
      ? Number(beforeTime)
      : Number(video.currentTime);

  if (video.seekable !== undefined && video.seekable !== null) {
    const seekRange = extractBufferRange(video.seekable);
    if (!seekRange) {
      return {
        applied: false,
        rejected: true,
        reason: "not_seekable",
        actualTime: Number.isFinite(before) ? before : null,
        actualDelta: 0,
      };
    }
  }

  try {
    video.currentTime = target;
  } catch {
    return {
      applied: false,
      rejected: true,
      reason: "seek_error",
      actualTime: Number.isFinite(before) ? before : null,
      actualDelta: 0,
    };
  }

  const after = Number(video.currentTime);
  const moveFloor = Number.isFinite(Number(minMoveSec)) && Number(minMoveSec) > 0
    ? Number(minMoveSec)
    : 0.05;
  const expectedMove = Number.isFinite(before) ? Math.abs(target - before) : 0;

  if (
    !Number.isFinite(after) ||
    (Number.isFinite(before) &&
      expectedMove >= moveFloor &&
      Math.abs(after - before) < moveFloor * 0.5)
  ) {
    return {
      applied: false,
      rejected: true,
      reason: "seek_rejected",
      actualTime: Number.isFinite(after) ? after : null,
      actualDelta: 0,
    };
  }

  return {
    applied: true,
    rejected: false,
    reason: null,
    actualTime: after,
    actualDelta: Number.isFinite(before) ? roundTo(after - before, 2) : 0,
  };
}

// ==================== F031 Web Audio 增益 / dB / EQ / 降级 / WeakMap 守卫 ====================

export function clampGain(linearGain, fallback = GAIN_DEFAULT) {
  const n = Number(linearGain);
  if (!Number.isFinite(n)) return fallback;
  return roundTo(Math.min(GAIN_MAX, Math.max(GAIN_MIN, n)), 2);
}

export function clampGainPercent(pct, fallback = GAIN_PCT_DEFAULT) {
  const n = Number(pct);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(GAIN_PCT_MAX, Math.max(GAIN_PCT_MIN, Math.round(n)));
}

export function percentToGain(pct) {
  return roundTo(clampGainPercent(pct) / 100, 2);
}

export function gainToPercent(linearGain) {
  return Math.round(clampGain(linearGain) * 100);
}

export function gainToDb(linearGain) {
  const g = clampGain(linearGain);
  return roundTo(20 * Math.log10(g), 2);
}

export function dbToGain(db) {
  const n = Number(db);
  if (!Number.isFinite(n)) return GAIN_DEFAULT;
  return clampGain(Math.pow(10, n / 20));
}

export function isValidEqPreset(id) {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(EQ_PRESETS, id);
}

export function normalizeEqPreset(id, fallback = "default") {
  return isValidEqPreset(id) ? id : fallback;
}

export function getEqPreset(id) {
  return EQ_PRESETS[normalizeEqPreset(id)];
}

/**
 * 判断是否需要懒初始化 AudioContext：
 * 仅当增益 > 100% 或开启防破音压限或启用非默认 EQ 时返回 true，
 * 保证默认状态下零 AudioContext 占用、永不破坏自动播放。
 */
export function isAudioBoostActive({
  audioGainPct,
  gainPercent,
  gain,
  audioCompressor,
  compressor,
  audioEqPreset,
  eqPreset,
} = {}) {
  const pct =
    audioGainPct !== undefined
      ? clampGainPercent(audioGainPct)
      : gainPercent !== undefined
        ? clampGainPercent(gainPercent)
        : gain !== undefined
          ? gainToPercent(gain)
          : GAIN_PCT_DEFAULT;
  const comp = audioCompressor !== undefined ? !!audioCompressor : !!compressor;
  const preset = normalizeEqPreset(audioEqPreset !== undefined ? audioEqPreset : eqPreset);

  return pct > 100 || comp || preset !== "default";
}

/**
 * 检测媒体承载表面是否必须降级停用 Web Audio 增益（兼容 `renderMode === "wasm-canvas"` 与 `mode === "canvas"`）。
 */
export function shouldDegradeMediaSurface(surface) {
  if (!surface || typeof surface !== "object") {
    return { degrade: true, reason: "no_video", message: "未检测到活跃视频播放器" };
  }
  if (surface.renderMode === "wasm-canvas" || surface.mode === "canvas") {
    return {
      degrade: true,
      reason: "wasm-canvas",
      message: "当前直播为 H.265 WASM 软解画布，已自动停用 Web Audio 增益并直通原声",
    };
  }
  if (surface.mode === "none" || !surface.video) {
    return { degrade: true, reason: "no_video", message: "未检测到可增强的 <video> 媒体元素" };
  }
  return { degrade: false, reason: null, message: "" };
}

/**
 * 预检 `<video>` 是否为无 CORS 头的跨域直链（防止 Chrome 将 `MediaElementAudioSourceNode` 静默置零导致无声）。
 * Douyin MSE 使用 `blob:` 同源地址，天然安全通过。
 */
export function detectPotentialCorsRestriction({
  currentSrc = "",
  src = "",
  hasSrcObject = false,
  crossOrigin = null,
  pageOrigin = "",
} = {}) {
  if (hasSrcObject) return { blocked: false, reason: null };
  const mediaUrl = String(currentSrc || src || "").trim();
  if (!mediaUrl) return { blocked: false, reason: null };
  if (mediaUrl.startsWith("blob:") || mediaUrl.startsWith("data:") || mediaUrl.startsWith("mediasource:")) {
    return { blocked: false, reason: null };
  }
  if (!pageOrigin) return { blocked: false, reason: null };

  try {
    const parsed = new URL(mediaUrl, pageOrigin);
    if (parsed.origin === pageOrigin) {
      return { blocked: false, reason: null };
    }
    // 跨域 HTTP(S) 资源未声明 crossOrigin 时，createMediaElementSource 会在浏览器输出全零静音
    if (!crossOrigin) {
      return {
        blocked: true,
        reason: "cors_silent",
        message: "检测到跨域无 CORS 视频源，为避免静音已自动旁路 Web Audio 增益",
      };
    }
  } catch {}
  return { blocked: false, reason: null };
}

/**
 * 分类当前 `<video>` / 媒体表面的 Web Audio 绑定策略（零 DOM 依赖，纯 Node 可测）：
 * - `"degrade-wasm"`: H.265 WASM 软解画布，旁路直通
 * - `"wait-source"`: 元素缺失或尚未挂载 src/srcObject（`readyState === 0 && !currentSrc && !src && !srcObject`）
 * - `"media-stream"`: `video.srcObject` 含活跃音轨，走安全克隆 + `createMediaStreamSource`（严禁 `createMediaElementSource`）
 * - `"degrade-no-audio"`: `video.srcObject` 无任何活跃音轨，降级旁路
 * - `"degrade-cors"`: 无 CORS 头的跨域直链，避免 Chrome 静默置零
 * - `"media-element"`: 标准 MSE / 同源 / 已授权 CORS 流，走单次 `createMediaElementSource`
 */
export function classifyAudioSourceStrategy(video, surface = null, { pageOrigin = "" } = {}) {
  if (
    surface &&
    typeof surface === "object" &&
    (surface.renderMode === "wasm-canvas" ||
      surface.mode === "canvas" ||
      surface.streamMode === "wasm-canvas")
  ) {
    return "degrade-wasm";
  }

  const targetVideo = video || surface?.video || null;
  if (!targetVideo || typeof targetVideo !== "object") {
    return "wait-source";
  }

  if (targetVideo.srcObject) {
    const srcObj = targetVideo.srcObject;
    let audioTracks = [];
    try {
      if (typeof srcObj.getAudioTracks === "function") {
        audioTracks = srcObj.getAudioTracks() || [];
      } else if (typeof srcObj.getTracks === "function") {
        audioTracks = (srcObj.getTracks() || []).filter((t) => t && t.kind === "audio");
      }
    } catch {
      audioTracks = [];
    }
    const hasLiveAudio =
      Array.isArray(audioTracks) &&
      audioTracks.some((t) => t && typeof t === "object" && t.readyState !== "ended");
    return hasLiveAudio ? "media-stream" : "degrade-no-audio";
  }

  const currentSrc = String(targetVideo.currentSrc || "").trim();
  const src = String(targetVideo.src || "").trim();
  const readyState = Number(targetVideo.readyState) || 0;
  if (readyState === 0 && !currentSrc && !src) {
    return "wait-source";
  }

  if (surface?.streamMode === "mediastream") {
    return "degrade-no-audio";
  }

  const corsCheck = detectPotentialCorsRestriction({
    currentSrc,
    src,
    hasSrcObject: false,
    crossOrigin: targetVideo.crossOrigin,
    pageOrigin,
  });
  if (corsCheck.blocked) {
    return "degrade-cors";
  }

  return "media-element";
}

/**
 * WeakMap 单次绑定注册表：
 * 确保每个 `<video>` 元素在全生命周期内（即便跨 SPA 切房 / 模块重载）最多调用一次
 * `createMediaElementSource(video)`，彻底根除 `InvalidStateError`。
 */
export function createVideoAudioBindRegistry() {
  const graphMap = new WeakMap();
  const failureMap = new WeakMap();

  function assertValidKey(video) {
    if (!video || (typeof video !== "object" && typeof video !== "function")) {
      throw new TypeError("video must be a non-null object");
    }
  }

  return {
    has(video) {
      if (!video || typeof video !== "object") return false;
      return graphMap.has(video);
    },

    get(video) {
      if (!video || typeof video !== "object") return null;
      return graphMap.get(video) || null;
    },

    delete(video) {
      if (!video || typeof video !== "object") return false;
      return graphMap.delete(video);
    },

    getOrCreate(video, factory) {
      assertValidKey(video);
      if (graphMap.has(video)) {
        return { record: graphMap.get(video), created: false };
      }
      if (typeof factory !== "function") {
        throw new TypeError("factory must be a function");
      }
      const record = factory(video);
      if (record !== undefined && record !== null) {
        graphMap.set(video, record);
        failureMap.delete(video);
      }
      return { record, created: true };
    },

    markFailed(video, failureInfo) {
      if (!video || typeof video !== "object") return;
      failureMap.set(video, {
        reason: failureInfo?.reason || "error",
        message: failureInfo?.message || "",
        at: Date.now(),
      });
    },

    getFailure(video) {
      if (!video || typeof video !== "object") return null;
      return failureMap.get(video) || null;
    },

    clearFailure(video) {
      if (!video || typeof video !== "object") return;
      failureMap.delete(video);
    },
  };
}
