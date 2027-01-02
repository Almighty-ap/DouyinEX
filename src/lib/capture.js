/**
 * 截图与原生 MediaRecorder 短视频录制纯函数库（零 DOM / GM / CSS 依赖，纯 Node 可测）。
 *
 * 提供：
 * - 文件名清洗与时间戳构造（防 Windows 非法字符 / 保留设备名 / 截断断字）
 * - 截图格式归一化与 Blob 空白帧检测（兼容 WebGL `preserveDrawingBuffer: false` 兜底判定）
 * - `getDisplayMedia` 兜底裁剪矩形映射与越界钳位
 * - `MediaRecorder` MIME 优先级探测
 * - 录制时长硬上限钳位（<= 300s 防 OOM）
 * - 安全轨道获取与停轨守卫（WebCodecs `video.srcObject` 强制 clone / 离屏画布兜底，严禁 stop 宿主直播轨或 AudioBoost 共享轨）
 * - 视频轨 + 音频轨（含 F031 `AudioBoost` 增强音频流）合并规划与 WASM 画布无声告警判定
 */

export const RECORD_MIN_SECONDS = 10;
export const RECORD_MAX_SECONDS = 300;
export const RECORD_DEFAULT_SECONDS = 60;
export const RECORD_MAX_BYTES_DEFAULT = 200 * 1024 * 1024;
export const RECORD_AUDIO_BITRATE_DEFAULT = 128_000;
export const RECORD_VIDEO_BITRATE_TIERS = Object.freeze({
  sd720: 3_000_000,
  hd1080: 5_000_000,
  uhd: 8_000_000,
});
export const RECORD_FPS_MIN = 24;
export const RECORD_FPS_MAX = 60;
export const RECORD_FPS_DEFAULT = 30;

export const CAPTURE_FORMATS = Object.freeze({
  png: Object.freeze({
    format: "png",
    mime: "image/png",
    ext: "png",
    quality: undefined,
    label: "PNG（无损）",
  }),
  jpeg: Object.freeze({
    format: "jpeg",
    mime: "image/jpeg",
    ext: "jpg",
    quality: 0.92,
    label: "JPEG（高画质）",
  }),
  webp: Object.freeze({
    format: "webp",
    mime: "image/webp",
    ext: "webp",
    quality: 0.92,
    label: "WebP（均衡）",
  }),
});

export const PREFERRED_RECORD_MIME_TYPES = Object.freeze([
  "video/webm;codecs=vp9,opus",
  "video/webm;codecs=vp8,opus",
  "video/webm",
]);

export const VIDEO_ONLY_RECORD_MIME_TYPES = Object.freeze([
  "video/webm;codecs=vp9",
  "video/webm;codecs=vp8",
  "video/webm",
]);

const WINDOWS_RESERVED_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const ILLEGAL_FILENAME_CHARS_RE = /[<>:"/\\|?*]+/g;
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f]+/g;

function pad2(n) {
  return String(Math.floor(Math.abs(n))).padStart(2, "0");
}

function isFinitePositive(n) {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

/** 归一化截图格式（"png" | "jpeg" | "webp"，兼容 "jpg" 别名，非法回退 "png"） */
export function normalizeCaptureFormat(format) {
  if (typeof format !== "string") return "png";
  const key = format.trim().toLowerCase();
  if (key === "jpg" || key === "jpeg") return "jpeg";
  if (key === "webp") return "webp";
  return "png";
}

/** 获取截图格式完整规格 */
export function getCaptureFormatSpec(format) {
  const key = normalizeCaptureFormat(format);
  return CAPTURE_FORMATS[key];
}

/** 录制最大时长硬钳位：保证整数且严格落在 [10, 300] 秒（5 分钟 OOM 防护红线） */
export function clampRecordMaxSeconds(value) {
  if (value === null || value === undefined || value === "") {
    return RECORD_DEFAULT_SECONDS;
  }
  const n = Number(value);
  if (!Number.isFinite(n)) return RECORD_DEFAULT_SECONDS;
  const rounded = Math.round(n);
  if (rounded < RECORD_MIN_SECONDS) return RECORD_MIN_SECONDS;
  if (rounded > RECORD_MAX_SECONDS) return RECORD_MAX_SECONDS;
  return rounded;
}

/** 格式化录制时长为 MM:SS */
export function formatDuration(seconds) {
  const safe = Number.isFinite(Number(seconds)) ? Math.max(0, Math.floor(Number(seconds))) : 0;
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${pad2(mins)}:${pad2(secs)}`;
}

/** 格式化字节数为人类可读文本 */
export function formatByteSize(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

/** 格式化本地时间戳为 YYYYMMDD_HHmmss */
export function formatCaptureTimestamp(dateInput = new Date()) {
  let d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) {
    d = new Date();
  }
  const yyyy = String(d.getFullYear()).padStart(4, "0");
  const mm = pad2(d.getMonth() + 1);
  const dd = pad2(d.getDate());
  const hh = pad2(d.getHours());
  const mi = pad2(d.getMinutes());
  const ss = pad2(d.getSeconds());
  return `${yyyy}${mm}${dd}_${hh}${mi}${ss}`;
}

/**
 * 清洗文件名片段：
 * - 移除控制字符，替换 Windows/POSIX 非法路径字符（<>:"/\|?*）
 * - 压缩多余空白/下划线，剥离首尾句点与空格（Windows 禁止尾部句点）
 * - 规避 Windows 保留设备名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）
 * - 按 Unicode 码点安全截断，避免拆断 emoji 代理对
 */
export function sanitizeFilenamePart(raw, { maxLength = 40, fallback = "live" } = {}) {
  const limit = Number.isFinite(Number(maxLength)) && Number(maxLength) > 0
    ? Math.floor(Number(maxLength))
    : 40;

  let text = raw === null || raw === undefined ? "" : String(raw);
  text = text
    .replace(CONTROL_CHARS_RE, "")
    .replace(ILLEGAL_FILENAME_CHARS_RE, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[._\s]+|[._\s]+$/g, "");

  if (text) {
    const chars = Array.from(text);
    if (chars.length > limit) {
      text = chars.slice(0, limit).join("").replace(/[._\s]+$/g, "");
    }
  }

  if (!text) return fallback;

  if (WINDOWS_RESERVED_RE.test(text)) {
    const prefixed = `_${text}`;
    return Array.from(prefixed).slice(0, limit).join("");
  }

  return text;
}

/**
 * 构造导出文件名：
 * - 标准格式：`DouyinEX_<webRid>_<YYYYMMDD_HHmmss>.<ext>`
 * - 可选拼接清洗截断后的 `roomTitle`：`DouyinEX_<webRid>_<roomTitle>_<YYYYMMDD_HHmmss>.<ext>`
 */
export function buildCaptureFilename({
  prefix = "DouyinEX",
  webRid = "",
  roomTitle = "",
  ext = "png",
  date = new Date(),
  maxWebRidLength = 32,
  maxTitleLength = 32,
} = {}) {
  const safePrefix = sanitizeFilenamePart(prefix, { maxLength: 24, fallback: "DouyinEX" });
  const safeRid = sanitizeFilenamePart(webRid, { maxLength: maxWebRidLength, fallback: "live" });
  const safeTitle =
    roomTitle && String(roomTitle).trim()
      ? sanitizeFilenamePart(roomTitle, { maxLength: maxTitleLength, fallback: "" })
      : "";
  const ts = formatCaptureTimestamp(date);
  const safeExt =
    String(ext || "png")
      .trim()
      .toLowerCase()
      .replace(/^\.+/, "")
      .replace(/[^a-z0-9]/g, "") || "png";

  const parts = [safePrefix, safeRid];
  if (safeTitle && safeTitle !== safeRid) {
    parts.push(safeTitle);
  }
  parts.push(ts);

  return `${parts.join("_")}.${safeExt}`;
}

/**
 * 按优先级选择当前浏览器支持的 `MediaRecorder` WebM MIME 类型。
 * - 含音轨默认优先级：`video/webm;codecs=vp9,opus` → `video/webm;codecs=vp8,opus` → `video/webm`
 * - 无音轨（纯画面）优先：`video/webm;codecs=vp9` → `video/webm;codecs=vp8` → `video/webm`
 * - 全部不可判定或无匹配时返回 `""`（由浏览器使用默认编码器）。
 */
export function selectRecordingMimeType(
  isTypeSupported,
  { hasAudio = true, candidates = null, preferVp8 = false } = {}
) {
  if (typeof isTypeSupported !== "function") return "";

  const list = Array.isArray(candidates) && candidates.length > 0
    ? candidates
    : hasAudio
      ? PREFERRED_RECORD_MIME_TYPES
      : [...VIDEO_ONLY_RECORD_MIME_TYPES, ...PREFERRED_RECORD_MIME_TYPES];

  const seen = new Set();
  const preferred = hasAudio ? "video/webm;codecs=vp8,opus" : "video/webm;codecs=vp8";
  for (const mime of preferVp8 && !candidates ? [preferred, ...list] : list) {
    if (typeof mime !== "string" || !mime || seen.has(mime)) continue;
    seen.add(mime);
    try {
      if (isTypeSupported(mime)) return mime;
    } catch {}
  }
  return "";
}

/**
 * 根据分辨率与目标参数计算 `MediaRecorder` 构造选项（限制码率防止 1080p60/4K 录制内存暴涨 OOM）：
 * - <= 720p: 3 Mbps
 * - 1080p: 5 Mbps
 * - > 1080p: 8 Mbps
 * - 含音轨: `audioBitsPerSecond = 128_000`
 */
export function computeRecordingOptions({
  mimeType = "",
  width = 0,
  height = 0,
  fps = RECORD_FPS_DEFAULT,
  videoBitsPerSecond = null,
  audioBitsPerSecond = null,
  hasAudio = true,
} = {}) {
  const w = Math.max(0, Math.round(Number(width) || 0));
  const h = Math.max(0, Math.round(Number(height) || 0));

  let videoBps = Number(videoBitsPerSecond);
  if (!Number.isFinite(videoBps) || videoBps <= 0) {
    if (w <= 0 || h <= 0) {
      videoBps = RECORD_VIDEO_BITRATE_TIERS.hd1080;
    } else {
      const shortSide = Math.min(w, h);
      const longSide = Math.max(w, h);
      if (shortSide <= 720 && longSide <= 1280) {
        videoBps = RECORD_VIDEO_BITRATE_TIERS.sd720;
      } else if (shortSide <= 1080 && longSide <= 1920) {
        videoBps = RECORD_VIDEO_BITRATE_TIERS.hd1080;
      } else {
        videoBps = RECORD_VIDEO_BITRATE_TIERS.uhd;
      }
    }
  } else {
    videoBps = Math.round(videoBps);
  }

  const opts = {
    videoBitsPerSecond: videoBps,
  };

  if (typeof mimeType === "string" && mimeType.trim()) {
    opts.mimeType = mimeType.trim();
  }

  if (hasAudio) {
    const rawAudioBps = Number(audioBitsPerSecond);
    opts.audioBitsPerSecond =
      Number.isFinite(rawAudioBps) && rawAudioBps > 0
        ? Math.round(rawAudioBps)
        : RECORD_AUDIO_BITRATE_DEFAULT;
  }

  // 保留 fps 归一化以便上层诊断（不作为非标准属性传入 MediaRecorder）
  void fps;
  return opts;
}

/** 从源视频轨读取帧率并安全钳位至 [24, 60]（缺失或非法时回退 fallbackFps） */
export function resolveTargetRecordingFps(videoTrack = null, fallbackFps = RECORD_FPS_DEFAULT) {
  let raw = NaN;
  try {
    raw = Number(videoTrack?.getSettings?.()?.frameRate);
  } catch {
    raw = NaN;
  }
  if (Number.isFinite(raw) && raw > 0) {
    return Math.min(RECORD_FPS_MAX, Math.max(RECORD_FPS_MIN, Math.round(raw)));
  }
  const fb = Number(fallbackFps);
  if (Number.isFinite(fb) && fb > 0) {
    return Math.min(RECORD_FPS_MAX, Math.max(RECORD_FPS_MIN, Math.round(fb)));
  }
  return RECORD_FPS_DEFAULT;
}

export const SURFACE_MODE_LABELS = Object.freeze({
  mediastream: "WebCodecs 实时流 (MediaStream)",
  mse: "MSE 视频",
  "wasm-canvas": "WASM 软解画布",
  unknown: "视频画面",
});

const VALID_STREAM_MODES = new Set(["mediastream", "mse", "wasm-canvas", "unknown"]);

/**
 * 将 `streamMode` 或 `resolveSurfaceInfo` / `getMediaSurface` 结果格式化为准确的中文表面诊断标签。
 */
export function formatSurfaceModeLabel(streamModeOrSurface) {
  let mode = "unknown";
  if (typeof streamModeOrSurface === "string") {
    mode = streamModeOrSurface;
  } else if (streamModeOrSurface && typeof streamModeOrSurface === "object") {
    if (typeof streamModeOrSurface.streamMode === "string" && VALID_STREAM_MODES.has(streamModeOrSurface.streamMode)) {
      mode = streamModeOrSurface.streamMode;
    } else if (
      streamModeOrSurface.isCanvas ||
      streamModeOrSurface.mode === "canvas" ||
      streamModeOrSurface.renderMode === "wasm-canvas"
    ) {
      mode = "wasm-canvas";
    } else if (
      Boolean(streamModeOrSurface.video?.srcObject) ||
      Boolean(streamModeOrSurface.element?.srcObject)
    ) {
      mode = "mediastream";
    } else if (streamModeOrSurface.mode === "video") {
      mode = "mse";
    }
  }
  return SURFACE_MODE_LABELS[mode] || SURFACE_MODE_LABELS.unknown;
}

/**
 * 规范化 `ctx.player.getMediaSurface()` 返回结果，同时兼容 `streamMode`、`mode: "canvas"` 与 `renderMode: "wasm-canvas"`。
 */
export function resolveSurfaceInfo(surface) {
  if (!surface || typeof surface !== "object" || !surface.element) {
    return {
      element: null,
      video: surface?.video || null,
      canvas: surface?.canvas || null,
      mode: "none",
      renderMode: "none",
      streamMode: "unknown",
      surfaceLabel: SURFACE_MODE_LABELS.unknown,
      isCanvas: false,
      width: 0,
      height: 0,
      ready: false,
    };
  }

  const el = surface.element;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  const isCanvas =
    surface.mode === "canvas" ||
    surface.renderMode === "wasm-canvas" ||
    surface.renderMode === "canvas" ||
    surface.streamMode === "wasm-canvas" ||
    tag === "CANVAS";

  const videoEl = surface.video || (!isCanvas ? el : null);

  const width = isCanvas
    ? Math.max(0, Math.round(Number(el.width) || 0))
    : Math.max(0, Math.round(Number(el.videoWidth) || 0));
  const height = isCanvas
    ? Math.max(0, Math.round(Number(el.height) || 0))
    : Math.max(0, Math.round(Number(el.videoHeight) || 0));

  let streamMode = "unknown";
  if (isCanvas) {
    streamMode = "wasm-canvas";
  } else if (Boolean(videoEl?.srcObject) || surface.streamMode === "mediastream") {
    streamMode = "mediastream";
  } else if (typeof surface.streamMode === "string" && VALID_STREAM_MODES.has(surface.streamMode)) {
    streamMode = surface.streamMode;
  } else if (
    (width > 0 && height > 0) ||
    Boolean(videoEl?.src) ||
    Boolean(videoEl?.currentSrc) ||
    (videoEl?.readyState || 0) > 0 ||
    (Number(videoEl?.buffered?.length) || 0) > 0
  ) {
    streamMode = "mse";
  }

  return {
    element: el,
    video: videoEl,
    canvas: surface.canvas || (isCanvas ? el : null),
    mode: isCanvas ? "canvas" : "video",
    renderMode: isCanvas ? "wasm-canvas" : "video",
    streamMode,
    surfaceLabel: formatSurfaceModeLabel(streamMode),
    isCanvas,
    width,
    height,
    ready: width > 0 && height > 0,
  };
}

/**
 * 分类采样像素缓冲区（RGBA 扁平数组）：
 * - `"transparent-blank"`: 全透明（`alpha === 0`）或空缓冲（WebGL 未保留绘图缓冲清屏的典型特征）
 * - `"opaque-black"`: 存在不透明像素但所有可见像素均为近纯黑（`R,G,B <= 2`，常见于暗场/黑场画面）
 * - `"content"`: 含正常有效画面像素
 */
export function classifyPixelSample(rgbaData) {
  if (!rgbaData || typeof rgbaData.length !== "number" || rgbaData.length < 4) {
    return "transparent-blank";
  }
  const len = rgbaData.length - (rgbaData.length % 4);
  let hasOpaquePixel = false;
  for (let i = 0; i < len; i += 4) {
    const a = rgbaData[i + 3];
    if (a === 0) continue;
    hasOpaquePixel = true;
    if (rgbaData[i] > 2 || rgbaData[i + 1] > 2 || rgbaData[i + 2] > 2) {
      return "content";
    }
  }
  return hasOpaquePixel ? "opaque-black" : "transparent-blank";
}

/**
 * 判定采样像素缓冲区（RGBA 扁平数组）是否为空白/纯黑未保留的 WebGL 帧。
 */
export function isPixelSampleBlank(rgbaData, { treatOpaqueBlackAsBlank = true } = {}) {
  const kind = classifyPixelSample(rgbaData);
  if (kind === "transparent-blank") return true;
  if (kind === "opaque-black") return Boolean(treatOpaqueBlackAsBlank);
  return false;
}

/**
 * 计算 `getDisplayMedia({ video: { preferCurrentTab: true } })` 捕获帧中，
 * 目标媒体元素对应的像素裁剪区域，严格钳位在 `[0, frameWidth] × [0, frameHeight]` 内。
 */
export function computeDisplayCaptureCropRect(
  elementRect,
  viewport,
  frameSize,
  { devicePixelRatio = 1 } = {}
) {
  const frameW = Math.floor(Number(frameSize?.width) || 0);
  const frameH = Math.floor(Number(frameSize?.height) || 0);
  if (frameW <= 0 || frameH <= 0) return null;

  const fullFrameFallback = () => ({
    x: 0,
    y: 0,
    width: frameW,
    height: frameH,
    scaleX: 1,
    scaleY: 1,
    clamped: true,
    fallbackFullFrame: true,
  });

  if (!elementRect || typeof elementRect !== "object") {
    return fullFrameFallback();
  }

  const rectLeft = Number(elementRect.left);
  const rectTop = Number(elementRect.top);
  const rectW = Number(elementRect.width);
  const rectH = Number(elementRect.height);

  if (
    !Number.isFinite(rectLeft) ||
    !Number.isFinite(rectTop) ||
    !isFinitePositive(rectW) ||
    !isFinitePositive(rectH)
  ) {
    return fullFrameFallback();
  }

  const dpr = isFinitePositive(Number(devicePixelRatio)) ? Number(devicePixelRatio) : 1;
  const vpW = Number(viewport?.width);
  const vpH = Number(viewport?.height);

  const scaleX = isFinitePositive(vpW) ? frameW / vpW : dpr;
  const scaleY = isFinitePositive(vpH) ? frameH / vpH : dpr;

  const rawX1 = Math.round(rectLeft * scaleX);
  const rawY1 = Math.round(rectTop * scaleY);
  const rawX2 = Math.round((rectLeft + rectW) * scaleX);
  const rawY2 = Math.round((rectTop + rectH) * scaleY);

  const x1 = Math.max(0, Math.min(frameW, rawX1));
  const y1 = Math.max(0, Math.min(frameH, rawY1));
  const x2 = Math.max(0, Math.min(frameW, rawX2));
  const y2 = Math.max(0, Math.min(frameH, rawY2));

  const width = x2 - x1;
  const height = y2 - y1;

  if (width < 1 || height < 1) {
    return fullFrameFallback();
  }

  const clamped = x1 !== rawX1 || y1 !== rawY1 || x2 !== rawX2 || y2 !== rawY2;
  return {
    x: x1,
    y: y1,
    width,
    height,
    scaleX,
    scaleY,
    clamped,
    fallbackFullFrame: false,
  };
}

function isLiveTrack(track) {
  if (!track || typeof track !== "object") return false;
  if (typeof track.readyState === "string" && track.readyState === "ended") return false;
  return true;
}

function isMediaStreamLike(obj) {
  if (!obj || typeof obj !== "object") return false;
  return (
    typeof obj.getTracks === "function" ||
    typeof obj.getVideoTracks === "function" ||
    typeof obj.getAudioTracks === "function"
  );
}

function extractStreamTracks(stream) {
  if (!isMediaStreamLike(stream)) return [];
  try {
    if (typeof stream.getTracks === "function") {
      const tracks = stream.getTracks();
      return Array.isArray(tracks) ? tracks.filter((t) => t && typeof t === "object") : [];
    }
    const out = [];
    if (typeof stream.getVideoTracks === "function") {
      const vt = stream.getVideoTracks();
      if (Array.isArray(vt)) out.push(...vt);
    }
    if (typeof stream.getAudioTracks === "function") {
      const at = stream.getAudioTracks();
      if (Array.isArray(at)) out.push(...at);
    }
    return out.filter((t) => t && typeof t === "object");
  } catch {
    return [];
  }
}

function addTracksToProtected(source, trackSet, trackIds) {
  if (!source) return;
  if (isMediaStreamLike(source)) {
    for (const t of extractStreamTracks(source)) {
      trackSet.add(t);
      if (typeof t.id === "string" && t.id !== "") trackIds.add(t.id);
    }
    return;
  }
  if (Array.isArray(source) || source instanceof Set) {
    for (const item of source) {
      if (typeof item === "string" && item !== "") {
        trackIds.add(item);
      } else if (item && typeof item === "object") {
        trackSet.add(item);
        if (typeof item.id === "string" && item.id !== "") trackIds.add(item.id);
      }
    }
  }
}

function normalizeProtectedInfo(protectedTracks) {
  const trackSet = new Set();
  const trackIds = new Set();
  if (!protectedTracks) return { trackSet, trackIds };

  if (
    typeof protectedTracks === "object" &&
    !Array.isArray(protectedTracks) &&
    !(protectedTracks instanceof Set) &&
    (protectedTracks.trackSet instanceof Set || protectedTracks.trackIds instanceof Set)
  ) {
    if (protectedTracks.trackSet instanceof Set) {
      for (const t of protectedTracks.trackSet) {
        if (t && typeof t === "object") {
          trackSet.add(t);
          if (typeof t.id === "string" && t.id !== "") trackIds.add(t.id);
        }
      }
    }
    if (protectedTracks.trackIds instanceof Set) {
      for (const id of protectedTracks.trackIds) {
        if (typeof id === "string" && id !== "") trackIds.add(id);
      }
    }
    return { trackSet, trackIds };
  }

  addTracksToProtected(protectedTracks, trackSet, trackIds);
  return { trackSet, trackIds };
}

/**
 * 收集所有受保护的宿主/共享轨道集合与 ID（严禁在录制结束或异常清理时调用 `.stop()`）：
 * - `element.srcObject`（抖音 WebCodecs `MediaStreamTrackGenerator` 实时流）
 * - `video.srcObject`（传入的独立视频引用）
 * - `enhancedAudioTracks`（F031 `AudioBoost` 共享增强音频轨）
 */
export function collectProtectedTracks({
  element = null,
  video = null,
  enhancedAudioTracks = [],
  extraProtectedTracks = [],
} = {}) {
  const trackSet = new Set();
  const trackIds = new Set();

  addTracksToProtected(element?.srcObject, trackSet, trackIds);
  if (video && video !== element) {
    addTracksToProtected(video?.srcObject, trackSet, trackIds);
  }
  addTracksToProtected(enhancedAudioTracks, trackSet, trackIds);
  addTracksToProtected(extraProtectedTracks, trackSet, trackIds);

  return { trackSet, trackIds };
}

/** 快捷返回受保护轨道 ID 集合（便于日志与断言） */
export function collectProtectedTrackIds(element, enhancedAudioTracks = [], { video = null } = {}) {
  return collectProtectedTracks({ element, video, enhancedAudioTracks }).trackIds;
}

/** 判断轨道是否命中受保护集合（按对象引用 OR 非空 track.id 双重比对） */
export function isProtectedTrack(track, protectedTracks) {
  if (!track || typeof track !== "object") return false;
  const info = normalizeProtectedInfo(protectedTracks);
  if (info.trackSet.has(track)) return true;
  if (typeof track.id === "string" && track.id !== "" && info.trackIds.has(track.id)) {
    return true;
  }
  return false;
}

/**
 * 过滤出可安全 `.stop()` 的自建/克隆轨道（双重守卫：排除一切引用或 ID 命中受保护集合的别名轨道）。
 */
export function selectOwnedStoppableTracks(tracks, protectedTracks) {
  if (!Array.isArray(tracks) || tracks.length === 0) return [];
  const info = normalizeProtectedInfo(protectedTracks);
  const seen = new Set();
  const owned = [];
  for (const track of tracks) {
    if (!track || typeof track !== "object") continue;
    if (seen.has(track)) continue;
    seen.add(track);
    if (isProtectedTrack(track, info)) continue;
    owned.push(track);
  }
  return owned;
}

/**
 * 安全停止自建/克隆录制轨道：
 * - 合并静态 `protectedTracks` 与调用瞬间实时读取的 `element.srcObject` / `video.srcObject` / `enhancedAudioTracks`
 * - 严禁对任何受保护或同 ID 别名轨道调用 `.stop()`
 */
export function stopOwnedTracksSafely(
  tracks,
  protectedTracks = null,
  { element = null, video = null, enhancedAudioTracks = [] } = {}
) {
  if (!Array.isArray(tracks) || tracks.length === 0) {
    return { stopped: 0, skipped: 0 };
  }

  const base = normalizeProtectedInfo(protectedTracks);
  const live = collectProtectedTracks({ element, video, enhancedAudioTracks });
  for (const t of live.trackSet) base.trackSet.add(t);
  for (const id of live.trackIds) base.trackIds.add(id);

  const seen = new Set();
  let stopped = 0;
  let skipped = 0;

  for (const track of tracks) {
    if (!track || typeof track !== "object") continue;
    if (seen.has(track)) continue;
    seen.add(track);

    if (isProtectedTrack(track, base)) {
      skipped += 1;
      continue;
    }

    if (typeof track.stop === "function") {
      try {
        track.stop();
        stopped += 1;
      } catch {}
    }
  }

  return { stopped, skipped };
}

function trySafeCloneTrack(orig, protectedTracks) {
  if (!orig || typeof orig !== "object" || typeof orig.clone !== "function") return null;
  let candidate = null;
  try {
    candidate = orig.clone();
  } catch {
    return null;
  }
  if (!candidate || typeof candidate !== "object") return null;
  if (candidate === orig) return null;
  if (!isLiveTrack(candidate)) return null;
  if (orig.kind && candidate.kind && candidate.kind !== orig.kind) return null;

  const origId = typeof orig.id === "string" ? orig.id : "";
  const candId = typeof candidate.id === "string" ? candidate.id : "";
  if (origId && (!candId || candId === origId)) {
    return null;
  }
  if (isProtectedTrack(candidate, protectedTracks)) {
    return null;
  }
  return candidate;
}

// 用两条已授权音轨的短时音量包络，估计播放器回放到标签页混音的额外延迟。
// 只保留每 5 ms 的电平，不保留 PCM。静音、不相干、周期性多峰均不猜测。
export function estimateTabLagMs(source, shared) {
  const scores = [];
  for (let lag = 0; lag <= 40; lag++) {
    let n = 0, x = 0, y = 0, xx = 0, yy = 0, xy = 0;
    for (const [t, a] of source) {
      const b = shared.get(t + lag);
      if (b === undefined) continue;
      n++;
      x += a; y += b; xx += a * a; yy += b * b; xy += a * b;
    }
    // 要求至少 600 ms 重叠、两路均有明显起伏，排除恒定底噪。
    const vx = n * xx - x * x, vy = n * yy - y * y;
    if (n >= 120 && vx > 0.01 * x * x && vy > 0.01 * y * y) {
      scores.push({ lag, r: (n * xy - x * y) / Math.sqrt(vx * vy) });
    }
  }
  scores.sort((a, b) => b.r - a.r);
  const best = scores[0];
  if (!best || best.r < 0.8 || best.lag === 40 ||
      scores.some(s => Math.abs(s.lag - best.lag) > 6 && s.r > best.r - 0.08)) return 0;
  return best.lag * 5;
}

export async function measureTabLagMs(original, shared, signal) {
  if (signal.aborted || typeof MediaStreamTrackProcessor !== "function") return 0;
  const readers = [], clones = [];
  let timer, cancel;
  const collect = async (track, levels) => {
    const copy = trySafeCloneTrack(track, [original, shared]);
    if (!copy) throw new Error("Cannot isolate audio");
    clones.push(copy);
    const reader = new MediaStreamTrackProcessor({ track: copy }).readable.getReader();
    readers.push(reader);
    while (!signal.aborted) {
      const { value: block, done } = await reader.read();
      if (done) return;
      try {
        const samples = new Float32Array(block.numberOfFrames);
        block.copyTo(samples, { planeIndex: 0, format: "f32-planar" });
        const count = Math.round(block.sampleRate / 200);
        if (count < 1 || !Number.isFinite(block.timestamp)) return;
        for (let i = 0; i + count <= samples.length; i += count) {
          let power = 0;
          for (let j = i; j < i + count; j++) power += samples[j] ** 2;
          const t = Math.round(block.timestamp / 5000 + i / count);
          levels.set(t, Math.sqrt(power / count));
        }
      } finally { block.close(); }
    }
  };
  try {
    const a = new Map(), b = new Map();
    const until = new Promise(resolve => {
      cancel = resolve;
      timer = setTimeout(resolve, 1600);
      signal.addEventListener("abort", cancel, { once: true });
    });
    await Promise.race([until, collect(original, a), collect(shared, b)]);
    return signal.aborted ? 0 : estimateTabLagMs(a, b);
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", cancel);
    for (const reader of readers) {
      try { reader.cancel().catch(() => {}); } catch {}
    }
    stopOwnedTracksSafely(clones, [original, shared]);
  }
}

/**
 * 离屏 2D `<canvas>` 逐帧绘制兜底捕获：
 * 对 WebCodecs 生成轨或无法安全克隆的轨道，
 * 通过 `requestVideoFrameCallback`（或 `setInterval`）将 `<video>` 帧绘制到离屏画布，
 * 优先在支持 `CanvasCaptureMediaStreamTrack.requestFrame()` 时走按帧推送模式 `captureStream(0)`
 * 以降低帧率拍频丢帧与音画漂移，并在视频分辨率变更时同步画布尺寸，完全不触碰原始 `video.srcObject`。
 */
export function createOffscreenVideoCanvasCapture(
  videoEl,
  {
    fps = RECORD_FPS_DEFAULT,
    createCanvas = null,
    setIntervalFn = setInterval,
    clearIntervalFn = clearInterval,
    preferPushMode = null,
    videoDelayMs = 0,
  } = {}
) {
  if (!videoEl || typeof videoEl !== "object") return null;

  const width = Math.max(0, Math.round(Number(videoEl.videoWidth) || Number(videoEl.width) || 0));
  const height = Math.max(0, Math.round(Number(videoEl.videoHeight) || Number(videoEl.height) || 0));
  if (width <= 0 || height <= 0) return null;

  const factory =
    typeof createCanvas === "function"
      ? createCanvas
      : typeof document !== "undefined" && typeof document.createElement === "function"
        ? () => document.createElement("canvas")
        : null;
  if (!factory) return null;

  let canvas = null;
  try {
    canvas = factory();
  } catch {
    return null;
  }
  if (!canvas || typeof canvas.getContext !== "function") return null;

  const hasCapture =
    typeof canvas.captureStream === "function" || typeof canvas.mozCaptureStream === "function";
  if (!hasCapture) return null;

  canvas.width = width;
  canvas.height = height;

  let ctx2d = null;
  try {
    ctx2d = canvas.getContext("2d");
  } catch {
    return null;
  }
  if (!ctx2d || typeof ctx2d.drawImage !== "function") return null;

  // 先试绘首帧（若跨域污染立即失败退出，避免泄漏流与定时器）
  try {
    ctx2d.drawImage(videoEl, 0, 0, width, height);
  } catch {
    return null;
  }

  const safeFps =
    Number.isFinite(Number(fps)) && Number(fps) > 0
      ? Math.min(RECORD_FPS_MAX, Math.max(RECORD_FPS_MIN, Math.round(Number(fps))))
      : RECORD_FPS_DEFAULT;
  const intervalMs = Math.max(16, Math.round(1000 / safeFps));
  const framePeriodMs = 1000 / safeFps;

  const hasRvfc = typeof videoEl.requestVideoFrameCallback === "function";
  const envHasRequestFrame =
    typeof CanvasCaptureMediaStreamTrack === "function" &&
    typeof CanvasCaptureMediaStreamTrack.prototype?.requestFrame === "function";
  const wantPushMode =
    hasRvfc &&
    typeof canvas.captureStream === "function" &&
    (preferPushMode === true || (preferPushMode === null && envHasRequestFrame));

  let stream = null;
  let pushTrack = null;
  let tracks = [];
  let videoTracks = [];

  if (wantPushMode) {
    try {
      const candidateStream = canvas.captureStream(0);
      const candidateTracks = extractStreamTracks(candidateStream);
      const candidateVideos = candidateTracks.filter((t) => isLiveTrack(t) && t.kind === "video");
      if (candidateVideos.length > 0 && typeof candidateVideos[0].requestFrame === "function") {
        stream = candidateStream;
        tracks = candidateTracks;
        videoTracks = candidateVideos;
        pushTrack = candidateVideos[0];
        try {
          pushTrack.requestFrame();
        } catch {}
      } else {
        stopOwnedTracksSafely(candidateTracks);
      }
    } catch {}
  }

  if (!stream) {
    try {
      stream =
        typeof canvas.captureStream === "function"
          ? canvas.captureStream(safeFps)
          : canvas.mozCaptureStream(safeFps);
    } catch {
      return null;
    }
    tracks = extractStreamTracks(stream);
    videoTracks = tracks.filter((t) => isLiveTrack(t) && t.kind === "video");
    if (videoTracks.length === 0) {
      stopOwnedTracksSafely(tracks);
      return null;
    }
  }

  let stopped = false;
  let rvfcId = null;
  let intervalId = null;
  let nextFrameTs = null;

  // 仅延后独立画布副本，绝不持有宿主解码帧。限制在 64 MiB 内，避免排队积压。
  const pending = new Map();
  let staging = null;
  if (videoDelayMs > 0 && videoDelayMs <= 200 && typeof VideoFrame === "function") {
    try {
      const buffer = factory();
      if (buffer && buffer !== canvas) staging = buffer.getContext("2d");
    } catch {}
  }
  const present = (image) => {
    ctx2d.drawImage(image, 0, 0, canvas.width, canvas.height);
    pushTrack?.requestFrame();
  };
  const flush = () => {
    for (const [timer, frame] of pending) {
      clearTimeout(timer);
      frame.close();
    }
    pending.clear();
  };

  const drawFrame = () => {
    if (stopped) return;
    try {
      const nextW = Math.max(0, Math.round(Number(videoEl.videoWidth) || Number(videoEl.width) || 0));
      const nextH = Math.max(0, Math.round(Number(videoEl.videoHeight) || Number(videoEl.height) || 0));
      if (nextW > 0 && nextH > 0 && (nextW !== canvas.width || nextH !== canvas.height)) {
        canvas.width = nextW;
        canvas.height = nextH;
      }
      if (!nextW || !nextH) return;
      if (staging) {
        const buffer = staging.canvas;
        const maxFrames = Math.ceil(videoDelayMs / framePeriodMs) + 2;
        try {
          if (buffer.width !== nextW || buffer.height !== nextH) {
            flush();
            buffer.width = nextW;
            buffer.height = nextH;
          }
          if (maxFrames * nextW * nextH * 4 <= 64 * 1024 * 1024) {
            if (pending.size >= maxFrames) return;
            staging.drawImage(videoEl, 0, 0);
            const copy = new VideoFrame(buffer, { timestamp: Math.round(performance.now() * 1000) });
            const timer = setTimeout(() => {
              pending.delete(timer);
              try {
                if (!stopped) present(copy);
              } catch {
                staging = null;
                flush();
              } finally { copy.close(); }
            }, videoDelayMs);
            pending.set(timer, copy);
            return;
          }
        } catch {
          flush();
          staging = null;
        }
      }
      present(videoEl);
    } catch {}
  };

  const scheduleRvfc = () => {
    if (stopped) return;
    try {
      rvfcId = videoEl.requestVideoFrameCallback((now) => {
        rvfcId = null;
        if (stopped) return;
        const ts = Number(now);
        if (Number.isFinite(ts)) {
          // 用单调时钟的累计截止时间。不能每帧从实际回调时刻重新计时，
          // 否则 30fps 的 31/36ms 交替回调会丢掉近一半画面。
          // 容忍显示器刷新引起的提前回调。落后时跳过错过的周期，不突发补帧。
          const deadline = nextFrameTs ?? ts;
          const delta = ts + framePeriodMs / 3 - deadline;
          if (delta < 0) {
            scheduleRvfc();
            return;
          }
          // 直播 30fps 的回调间隔可能在 20.8–50ms 之间交替。一次迟到不能
          // 消耗下一帧的名额，否则起录相位不利时每三帧会固定漏掉一帧。
          // 最多保留一个周期的余量，长停顿直接从当前时刻重新计时。
          nextFrameTs = (delta >= 2 * framePeriodMs ? ts : deadline) + framePeriodMs;
        }
        drawFrame();
        scheduleRvfc();
      });
    } catch {
      rvfcId = null;
      if (!stopped && intervalId === null) {
        intervalId = setIntervalFn(drawFrame, intervalMs);
      }
    }
  };

  if (hasRvfc) {
    scheduleRvfc();
  } else {
    intervalId = setIntervalFn(drawFrame, intervalMs);
  }

  const cleanup = () => {
    if (stopped) return;
    stopped = true;
    flush();
    staging = null;
    if (rvfcId !== null && typeof videoEl.cancelVideoFrameCallback === "function") {
      try {
        videoEl.cancelVideoFrameCallback(rvfcId);
      } catch {}
    }
    rvfcId = null;
    if (intervalId !== null) {
      try {
        clearIntervalFn(intervalId);
      } catch {}
    }
    intervalId = null;
  };

  return {
    canvas,
    stream,
    tracks,
    videoTracks,
    pushMode: Boolean(pushTrack),
    fps: safeFps,
    cleanup,
  };
}

/**
 * 安全获取录制轨道（根治 Chromium WebCodecs `video.srcObject` 停轨击穿直播流 Bug）：
 * 1. 当 `!isCanvas` 且 `element.srcObject` 为 `MediaStream` 时，严禁调用 `element.captureStream()`
 *    （Chromium 会原样返回同一 `MediaStreamTrackGenerator` 实例，后续 `.stop()` 会直接击穿直播流），
 *    生成视频轨优先用独立画布采样，其他轨道逐一 `.clone()` 并严格校验引用和 ID；
 * 2. 若视频轨 `.clone()` 不可用/抛错/返回同 ID 别名，自动回退离屏 2D `<canvas>` 逐帧绘制 + `canvas.captureStream(30)`；
 *    若连离屏画布也不可用，宁可保持 `ownedTracks` 不含原轨，绝不把未克隆的 `srcObject` 轨道标记为可停止；
 * 3. 当走 `element.captureStream()`（MSE `<video>` 或 WASM `<canvas>`）时，仍用 `selectOwnedStoppableTracks`
 *    双重守卫剔除所有命中 `protectedTracks`（`srcObject` 与 `AudioBoost`）的轨道。
 */
export function acquireSafeRecordingTracks({
  element = null,
  video = null,
  isCanvas = false,
  enhancedAudioTracks = [],
  fps = RECORD_FPS_DEFAULT,
  createCanvas = null,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  preferPushMode = null,
  videoDelayMs = 0,
} = {}) {
  const noop = () => {};
  const protectedTracks = collectProtectedTracks({ element, video, enhancedAudioTracks });

  if (!element || typeof element !== "object") {
    return {
      ok: false,
      reason: "no-element",
      error: null,
      strategy: "none",
      surfaceTracks: [],
      ownedTracks: [],
      sourceVideoTrack: null,
      protectedTracks,
      cleanup: noop,
    };
  }

  // 路径 1：WebCodecs / MediaStream <video srcObject> —— 绝不调用 element.captureStream()
  if (!isCanvas && isMediaStreamLike(element.srcObject)) {
    const liveSrcTracks = extractStreamTracks(element.srcObject).filter(isLiveTrack);
    const liveSrcVideo = liveSrcTracks.filter((t) => t.kind === "video");
    const liveSrcAudio = liveSrcTracks.filter(isRecordingAudioTrack);

    if (liveSrcVideo.length === 0) {
      return {
        ok: false,
        reason: "no-video-track",
        error: null,
        strategy: "none",
        surfaceTracks: [],
        ownedTracks: [],
        sourceVideoTrack: null,
        protectedTracks,
        cleanup: noop,
      };
    }

    const clonedVideoTracks = [];
    const clonedAudioTracks = [];
    const unclonedAudioTracks = [];

    // WebCodecs 生成轨的 clone 仍共享底层帧源。优先采样已经呈现的画面，
    // 让编码器只持有画布帧，避免对直播解码施加背压。普通 MediaStream 仍优先克隆。
    const generated = liveSrcVideo[0].constructor?.name === "MediaStreamTrackGenerator";
    const effectiveFps = resolveTargetRecordingFps(liveSrcVideo[0], fps);
    const captureFrames = () => createOffscreenVideoCanvasCapture(element, {
      // 生成轨的 frameRate 可能只是浏览器估计值，以呈现回调为准，最多推送 30fps。
      fps: generated ? 30 : effectiveFps,
      videoDelayMs: generated ? videoDelayMs : 0,
      createCanvas,
      setIntervalFn,
      clearIntervalFn,
      preferPushMode,
    });
    const isolated = generated ? captureFrames() : null;
    if (!isolated) {
      for (const orig of liveSrcVideo) {
        const cloned = trySafeCloneTrack(orig, protectedTracks);
        if (cloned) clonedVideoTracks.push(cloned);
      }
    }
    for (const orig of liveSrcAudio) {
      const cloned = trySafeCloneTrack(orig, protectedTracks);
      if (cloned) clonedAudioTracks.push(cloned);
      else unclonedAudioTracks.push(orig);
    }

    // 1a. 成功克隆出独立视频轨
    if (clonedVideoTracks.length > 0) {
      const surfaceTracks = [...clonedVideoTracks, ...clonedAudioTracks, ...unclonedAudioTracks];
      const ownedTracks = selectOwnedStoppableTracks(
        [...clonedVideoTracks, ...clonedAudioTracks],
        protectedTracks
      );
      return {
        ok: true,
        reason: null,
        error: null,
        strategy: "srcObject-clone",
        surfaceTracks,
        ownedTracks,
        sourceVideoTrack: liveSrcVideo[0],
        protectedTracks,
        cleanup: noop,
      };
    }

    // 1b. 生成轨复用上面的采样流，其余轨道在克隆失败时才创建画布。
    const fallback = generated ? isolated : captureFrames();
    if (fallback && fallback.videoTracks.length > 0) {
      const surfaceTracks = [...fallback.videoTracks, ...clonedAudioTracks, ...unclonedAudioTracks];
      const ownedTracks = selectOwnedStoppableTracks(
        [...fallback.tracks, ...clonedAudioTracks],
        protectedTracks
      );
      return {
        ok: true,
        reason: null,
        error: null,
        strategy: isolated ? "canvas-sampled" : "canvas-fallback",
        surfaceTracks,
        ownedTracks,
        sourceVideoTrack: liveSrcVideo[0],
        protectedTracks,
        fps: fallback.fps,
        pushMode: fallback.pushMode,
        cleanup: fallback.cleanup,
      };
    }

    // 1c. 极端环境离屏画布也不可用 -> 拒绝将原轨纳入 ownedTracks（只读引用，停录绝不 stop 原轨）
    return {
      ok: true,
      reason: null,
      error: null,
      strategy: "srcObject-unowned",
      surfaceTracks: [...liveSrcVideo, ...clonedAudioTracks, ...unclonedAudioTracks],
      ownedTracks: selectOwnedStoppableTracks(clonedAudioTracks, protectedTracks),
      sourceVideoTrack: liveSrcVideo[0],
      protectedTracks,
      cleanup: noop,
    };
  }

  // 路径 2：MSE <video>（无 MediaStream srcObject）或 H.265 WASM <canvas>
  let surfaceStream = null;
  try {
    if (typeof element.captureStream === "function") {
      surfaceStream = isCanvas ? element.captureStream(fps) : element.captureStream();
    } else if (typeof element.mozCaptureStream === "function") {
      surfaceStream = element.mozCaptureStream();
    } else {
      return {
        ok: false,
        reason: "unsupported",
        error: null,
        strategy: "none",
        surfaceTracks: [],
        ownedTracks: [],
        sourceVideoTrack: null,
        protectedTracks,
        cleanup: noop,
      };
    }
  } catch (err) {
    return {
      ok: false,
      reason: "capture-error",
      error: err,
      strategy: "none",
      surfaceTracks: [],
      ownedTracks: [],
      sourceVideoTrack: null,
      protectedTracks,
      cleanup: noop,
    };
  }

  const capturedTracks = extractStreamTracks(surfaceStream);
  // 双重守卫：即便 captureStream() 意外返回与 srcObject/AudioBoost 同引或同 ID 的轨道，也严禁划入 ownedTracks
  const ownedTracks = selectOwnedStoppableTracks(capturedTracks, protectedTracks);
  const hasLiveVideo = capturedTracks.some((t) => isLiveTrack(t) && t.kind === "video");

  if (!hasLiveVideo) {
    stopOwnedTracksSafely(ownedTracks, protectedTracks, { element, video, enhancedAudioTracks });
    return {
      ok: false,
      reason: "no-video-track",
      error: null,
      strategy: "none",
      surfaceTracks: [],
      ownedTracks: [],
      sourceVideoTrack: null,
      protectedTracks,
      cleanup: noop,
    };
  }

  return {
    ok: true,
    reason: null,
    error: null,
    strategy: "capture-stream",
    surfaceTracks: capturedTracks,
    ownedTracks,
    sourceVideoTrack: null,
    protectedTracks,
    cleanup: noop,
  };
}

export function isRecordingAudioTrack(track) {
  return isLiveTrack(track) && track.kind === "audio" && track.enabled !== false;
}

/**
 * WebCodecs 的 audioContext 输出模式下，video.srcObject 可能只有视频，
 * _audioTrack.track 也可能是未连接的静音轨。只认当前播放器的音量输出。
 */
export function getPlayerAudioOutput(player, video) {
  try {
    if (!video?.srcObject?.getVideoTracks || video.mediaKeys) return null;
    const core = player?.getPlayerProxy?.()?._core;
    if (core?._media !== video || core._mediaStream !== video.srcObject ||
        core._cfg?.audioOutputMode !== "audioContext") return null;
    const audio = core._audioTrack;
    const node = audio?.gainNode;
    if (!node || !audio.ctx || node.context !== audio.ctx || audio.ctx.state === "closed" ||
        typeof node.connect !== "function" || typeof node.disconnect !== "function" ||
        typeof audio.ctx.createMediaStreamDestination !== "function") return null;
    const silent = video.muted || video.volume === 0 || node.gain?.value === 0 ||
      audio.ctx.state !== "running";
    return { node, silent };
  } catch {
    // 播放器实现变化或沙箱无法访问时，保留原有其他取音路径。
    return null;
  }
}

/** 仅添加录制分支，既不接管扬声器，也不关闭宿主 AudioContext。 */
export function acquirePlayerOutputTrack(node, acquired) {
  let destination;
  try {
    destination = node.context.createMediaStreamDestination();
    const tracks = destination.stream.getAudioTracks();
    const owned = selectOwnedStoppableTracks(tracks, acquired.protectedTracks);
    acquired.ownedTracks.push(...owned);
    const track = owned.find(isRecordingAudioTrack);
    if (!track) return null;
    node.connect(destination);
    const cleanup = acquired.cleanup;
    acquired.cleanup = () => {
      try { node.disconnect(destination); } catch {}
      cleanup();
    };
    return track;
  } catch {
    if (destination) {
      try { node.disconnect(destination); } catch {}
    }
    return null;
  }
}

/**
 * 仅在同一播放器内存在唯一正在发声的候选 <audio> 时补录。
 * 不扫描全页、不接管元素的 Web Audio 输出，不停止播放器原轨。
 */
export function acquirePlayerAudio(container, acquired) {
  if (!container?.querySelectorAll) return null;
  try {
    const candidates = Array.from(container.querySelectorAll("audio")).filter(
      (el) => !el.paused && !el.ended && !el.muted && el.volume > 0 && el.readyState >= 2
    );
    if (candidates.length !== 1) return null;
    const el = candidates[0];
    const guard = acquired.protectedTracks;
    if (isMediaStreamLike(el.srcObject)) {
      const source = extractStreamTracks(el.srcObject);
      addTracksToProtected(source, guard.trackSet, guard.trackIds);
      const audio = source.filter((t) => isRecordingAudioTrack(t) && !t.muted);
      if (audio.length !== 1) return null;
      const clone = trySafeCloneTrack(audio[0], guard);
      if (clone) acquired.ownedTracks.push(clone);
      return clone || audio[0];
    }
    const stream = (el.captureStream || el.mozCaptureStream)?.call(el);
    const tracks = extractStreamTracks(stream);
    acquired.ownedTracks.push(...selectOwnedStoppableTracks(tracks, guard));
    return tracks.find(isRecordingAudioTrack) || null;
  } catch {
    // 跨域、加密或浏览器不支持时保留原画录制。
    return null;
  }
}

/**
 * 规划录制用音视频轨道合并方案（零耦合兼容 F031 `AudioBoost`）：
 * - 视频轨来自播放表面 `captureStream()`
 * - 若存在活跃的增强音频流轨道（`ctx.player.getEnhancedAudioStream(video)`），优先采用并取代原生音轨，防止 Web Audio 接管后录出无声或双重回声
 * - 若无任何可用音轨（包括 `wasm-canvas` 或未暴露音轨的 WebCodecs `MediaStream`），标记 `warnNoAudio: true` 供 UI 明确提示
 */
export function planRecordingTracks({
  surfaceMode = "video",
  surfaceTracks = [],
  enhancedAudioTracks = [],
} = {}) {
  const isCanvas = surfaceMode === "canvas" || surfaceMode === "wasm-canvas";
  const liveSurface = Array.isArray(surfaceTracks) ? surfaceTracks.filter(isLiveTrack) : [];
  const videoTracks = liveSurface.filter((t) => t.kind === "video");
  const surfaceAudioTracks = liveSurface.filter(isRecordingAudioTrack);
  const liveEnhancedAudio = Array.isArray(enhancedAudioTracks)
    ? enhancedAudioTracks.filter(isRecordingAudioTrack)
    : [];

  if (videoTracks.length === 0) {
    return {
      ok: false,
      reason: "no-video-track",
      videoTracks: [],
      audioTracks: [],
      tracks: [],
      hasAudio: false,
      audioSource: "none",
      warnNoAudio: false,
      isCanvas,
    };
  }

  // MediaRecorder 只使用一路音频。临时 muted 的轨道稍后可能恢复，优先用可用原声。
  const candidates = [...liveEnhancedAudio, ...surfaceAudioTracks];
  const audio = candidates.find((t) => !t.muted) || candidates[0];
  const audioTracks = audio ? [audio] : [];
  const audioSource = !audio ? "none" : liveEnhancedAudio.includes(audio) ? "enhanced" : "surface";

  const hasAudio = audioTracks.length > 0;
  const warnNoAudio = !hasAudio;

  return {
    ok: true,
    reason: null,
    videoTracks,
    audioTracks,
    tracks: [...videoTracks, ...audioTracks],
    hasAudio,
    audioSource,
    warnNoAudio,
    isCanvas,
  };
}
