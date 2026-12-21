/**
 * 播放器抽象层：
 * - 跨 realm 安全的 `isElement(node)`（修复 BUG-4）
 * - 媒体表面探测：区分 WebCodecs MediaStream、MSE `<video>` 与 WASM 软解 `<canvas>`
 * - 统一 CSS `transform` 合成器（保证 F018 镜像/旋转 与 F021 缩放/拖拽永不互盖）
 * - 统一 CSS `filter` 合成器（保证 F017 色彩滤镜与后续扩展有序叠加）
 * - 音频增强流插槽（供 `AudioBoost` 与 `CameraCapture` 零耦合互通）
 * - 全屏状态统一广播器（修复 BUG-8）
 */

function getDefaultDoc() {
  return typeof document !== "undefined" ? document : null;
}

function getDefaultWin() {
  if (typeof unsafeWindow !== "undefined") return unsafeWindow;
  if (typeof window !== "undefined") return window;
  return globalThis;
}

/** 跨 realm / 油猴沙箱安全的 DOM Element 判定（替代裸 instanceof Element） */
export function isElement(node) {
  return (
    !!node &&
    typeof node === "object" &&
    node.nodeType === 1 &&
    typeof node.matches === "function"
  );
}

export function getPlayerContainer(doc = getDefaultDoc()) {
  if (!doc || typeof doc.querySelector !== "function") return null;
  return (
    doc.querySelector(".douyin-player") ||
    doc.querySelector('[data-e2e="living-container"] .xgplayer') ||
    null
  );
}

function isBackgroundVideo(video) {
  if (!video || typeof video !== "object") return false;
  try {
    if (
      typeof video.matches === "function" &&
      video.matches("#BackgroundLayout, #BackgroundLayout video")
    ) {
      return true;
    }
    if (typeof video.closest === "function" && video.closest("#BackgroundLayout")) {
      return true;
    }
  } catch {}
  return false;
}

function isHiddenVideo(video, doc = null) {
  if (!video || typeof video !== "object") return false;
  try {
    if (video.hidden === true) return true;
    if (video.style) {
      if (String(video.style.display || "").trim().toLowerCase() === "none") return true;
      if (String(video.style.visibility || "").trim().toLowerCase() === "hidden") return true;
    }
    const view = doc?.defaultView || getDefaultWin();
    if (view && typeof view.getComputedStyle === "function" && isElement(video)) {
      const cs = view.getComputedStyle(video);
      if (cs && (cs.display === "none" || cs.visibility === "hidden")) {
        return true;
      }
    }
  } catch {}
  return false;
}

function isActiveVideoCandidate(video) {
  if (!video || typeof video !== "object") return false;
  return (
    (Number(video.videoWidth) || 0) > 0 ||
    !!video.srcObject ||
    (Number(video.readyState) || 0) > 0 ||
    !!video.currentSrc ||
    !!video.src
  );
}

function getVideoArea(video) {
  if (!video || typeof video !== "object") return 0;
  try {
    if (typeof video.getBoundingClientRect === "function") {
      const rect = video.getBoundingClientRect();
      if (rect && Number.isFinite(Number(rect.width)) && Number.isFinite(Number(rect.height))) {
        const w = Number(rect.width);
        const h = Number(rect.height);
        return w > 0 && h > 0 ? w * h : 0;
      }
    }
  } catch {}
  const cw = Number(video.clientWidth) || 0;
  const ch = Number(video.clientHeight) || 0;
  if (cw > 0 && ch > 0) return cw * ch;
  const vw = Number(video.videoWidth) || 0;
  const vh = Number(video.videoHeight) || 0;
  if (vw > 0 && vh > 0) return vw * vh;
  return 0;
}

function pickLargestVideo(list) {
  let best = list[0] || null;
  let bestArea = best ? getVideoArea(best) : -1;
  for (let i = 1; i < list.length; i += 1) {
    const area = getVideoArea(list[i]);
    if (area > bestArea) {
      best = list[i];
      bestArea = area;
    }
  }
  return best;
}

const VIDEO_SELECTORS = [
  ".douyin-player video",
  '[data-e2e="living-container"] video',
  "video",
];

export function getVideo(doc = getDefaultDoc()) {
  if (!doc) return null;
  if (typeof doc.querySelectorAll === "function") {
    let fallback = null;
    for (const sel of VIDEO_SELECTORS) {
      let rawList = null;
      try {
        rawList = doc.querySelectorAll(sel);
      } catch {
        rawList = null;
      }
      const candidates = rawList ? Array.from(rawList).filter(Boolean) : [];
      if (candidates.length === 0) continue;
      if (!fallback) fallback = candidates[0];

      const visible = candidates.filter((v) => !isBackgroundVideo(v) && !isHiddenVideo(v, doc));
      const active = visible.filter(isActiveVideoCandidate);
      if (active.length > 0) return pickLargestVideo(active);
      if (visible.length > 0) return pickLargestVideo(visible);
    }
    if (fallback) return fallback;
  }
  if (typeof doc.querySelector !== "function") return null;
  return (
    doc.querySelector(".douyin-player video") ||
    doc.querySelector('[data-e2e="living-container"] video') ||
    doc.querySelector("video") ||
    null
  );
}

function getProxyFromContainer(container) {
  if (!container || typeof container !== "object") return null;
  const raw = container.wrappedJSObject || container;
  return raw?._player?.proxy || null;
}

function readProxyCoreType(proxy) {
  try {
    return typeof proxy?.coreType === "string" ? proxy.coreType.trim().toLowerCase() : "";
  } catch {
    return "";
  }
}

function hasBufferedRanges(video) {
  try {
    return !!(video && video.buffered && Number(video.buffered.length) > 0);
  } catch {
    return false;
  }
}

export function getPlayerProxy(targetWin = getDefaultWin()) {
  const doc = targetWin?.document || getDefaultDoc();
  return getProxyFromContainer(getPlayerContainer(doc));
}

function isDanmakuCanvas(canvas) {
  if (!isElement(canvas)) return false;
  try {
    if (canvas.matches(".CanvasDanmakuPlugin, .CanvasDanmakuPlugin canvas, #DanmakuLayout canvas")) {
      return true;
    }
    if (canvas.closest && (canvas.closest(".CanvasDanmakuPlugin") || canvas.closest("#DanmakuLayout"))) {
      return true;
    }
  } catch {}
  return false;
}

/**
 * 识别当前媒体承载表面的底层流传输/解码模式：
 * `"mediastream"`（2026 WebCodecs FLV Worker）| `"mse"` | `"wasm-canvas"` | `"unknown"`。
 */
export function detectStreamMode({ mode = "none", video = null, proxy = null } = {}) {
  if (mode === "canvas") return "wasm-canvas";
  if (mode !== "video" || !video) return "unknown";

  const coreType = readProxyCoreType(proxy);
  if (Boolean(video.srcObject) || coreType === "mediastream") {
    return "mediastream";
  }

  const src = String(video.currentSrc || video.src || "").trim().toLowerCase();
  if (
    coreType === "mse" ||
    src.startsWith("blob:") ||
    src.startsWith("mediasource:") ||
    hasBufferedRanges(video) ||
    (video.videoWidth || 0) > 0 ||
    (video.readyState || 0) > 0 ||
    Boolean(src)
  ) {
    return "mse";
  }

  return "unknown";
}

/**
 * 探测当前直播画面承载表面（WebCodecs MediaStream / MSE `<video>` vs WASM 软解 `<canvas>`）。
 * 保持 `mode: "video" | "canvas" | "none"` 100% 向后兼容，并附加 `streamMode` 字段。
 */
export function getMediaSurface(doc = getDefaultDoc()) {
  const container = getPlayerContainer(doc);
  const proxy = getProxyFromContainer(container);
  const video = getVideo(doc);

  let renderCanvas = null;
  if (container && typeof container.querySelectorAll === "function") {
    const canvases = Array.from(container.querySelectorAll("canvas"));
    renderCanvas =
      canvases.find((c) => !isDanmakuCanvas(c) && (c.width > 0 || c.clientWidth > 0)) || null;
  }

  const coreType = readProxyCoreType(proxy);
  const videoActive =
    !!video &&
    ((video.videoWidth || 0) > 0 ||
      !!video.src ||
      !!video.currentSrc ||
      !!video.srcObject ||
      (video.readyState || 0) > 0 ||
      coreType === "mediastream");

  if (renderCanvas && !videoActive) {
    return {
      element: renderCanvas,
      mode: "canvas",
      streamMode: "wasm-canvas",
      video,
      canvas: renderCanvas,
    };
  }
  if (video) {
    return {
      element: video,
      mode: "video",
      streamMode: detectStreamMode({ mode: "video", video, proxy }),
      video,
      canvas: renderCanvas,
    };
  }
  if (renderCanvas) {
    return {
      element: renderCanvas,
      mode: "canvas",
      streamMode: "wasm-canvas",
      video: null,
      canvas: renderCanvas,
    };
  }
  return { element: null, mode: "none", streamMode: "unknown", video: null, canvas: null };
}

function fmtNum(n) {
  const v = Math.round(Number(n) * 10000) / 10000;
  return Object.is(v, -0) ? 0 : v;
}

/**
 * 将多个 transform 图层按 `(order, id)` 合成为单条 CSS transform 字符串。
 */
export function composeTransform(layersMapOrEntries) {
  const entries =
    layersMapOrEntries instanceof Map
      ? Array.from(layersMapOrEntries.entries())
      : Array.isArray(layersMapOrEntries)
        ? layersMapOrEntries
        : Object.entries(layersMapOrEntries || {});

  const sorted = entries
    .filter(([, spec]) => spec && typeof spec === "object")
    .sort(([idA, a], [idB, b]) => {
      const diff = (Number(a.order) || 0) - (Number(b.order) || 0);
      return diff !== 0 ? diff : String(idA).localeCompare(String(idB));
    });

  const tokens = [];
  let transformOrigin = "";

  for (const [, spec] of sorted) {
    if (typeof spec.transformOrigin === "string" && spec.transformOrigin.trim()) {
      transformOrigin = spec.transformOrigin.trim();
    }

    const tx = Number(spec.translateX) || 0;
    const ty = Number(spec.translateY) || 0;
    if (tx !== 0 || ty !== 0) {
      tokens.push(`translate(${fmtNum(tx)}px, ${fmtNum(ty)}px)`);
    }

    const rot = Number(spec.rotate) || 0;
    if (rot !== 0) {
      tokens.push(`rotate(${fmtNum(rot)}deg)`);
    }

    const baseScale =
      spec.scale !== undefined && Number.isFinite(Number(spec.scale)) ? Number(spec.scale) : 1;
    const sx =
      baseScale *
      (spec.scaleX !== undefined && Number.isFinite(Number(spec.scaleX))
        ? Number(spec.scaleX)
        : 1) *
      (spec.flipX ? -1 : 1);
    const sy =
      baseScale *
      (spec.scaleY !== undefined && Number.isFinite(Number(spec.scaleY))
        ? Number(spec.scaleY)
        : 1) *
      (spec.flipY ? -1 : 1);

    const rsx = fmtNum(sx);
    const rsy = fmtNum(sy);
    if (rsx !== 1 || rsy !== 1) {
      if (rsx === rsy) tokens.push(`scale(${rsx})`);
      else if (rsy === 1 && rsx === -1) tokens.push("scaleX(-1)");
      else if (rsx === 1 && rsy === -1) tokens.push("scaleY(-1)");
      else tokens.push(`scale(${rsx}, ${rsy})`);
    }

    if (typeof spec.raw === "string" && spec.raw.trim()) {
      tokens.push(spec.raw.trim());
    }
  }

  return {
    transform: tokens.join(" "),
    transformOrigin,
  };
}

/**
 * 将多个 filter 图层按 `(order, id)` 合成为单条 CSS filter 字符串。
 */
export function composeFilter(layersMapOrEntries) {
  const entries =
    layersMapOrEntries instanceof Map
      ? Array.from(layersMapOrEntries.entries())
      : Array.isArray(layersMapOrEntries)
        ? layersMapOrEntries
        : Object.entries(layersMapOrEntries || {});

  const sorted = entries
    .filter(([, spec]) => spec && typeof spec === "object")
    .sort(([idA, a], [idB, b]) => {
      const diff = (Number(a.order) || 0) - (Number(b.order) || 0);
      return diff !== 0 ? diff : String(idA).localeCompare(String(idB));
    });

  const tokens = [];
  for (const [, spec] of sorted) {
    if (spec.brightness !== undefined && Number.isFinite(Number(spec.brightness))) {
      const v = fmtNum(spec.brightness);
      if (v !== 1) tokens.push(`brightness(${v})`);
    }
    if (spec.contrast !== undefined && Number.isFinite(Number(spec.contrast))) {
      const v = fmtNum(spec.contrast);
      if (v !== 1) tokens.push(`contrast(${v})`);
    }
    if (spec.saturate !== undefined && Number.isFinite(Number(spec.saturate))) {
      const v = fmtNum(spec.saturate);
      if (v !== 1) tokens.push(`saturate(${v})`);
    }
    if (spec.hueRotate !== undefined && Number.isFinite(Number(spec.hueRotate))) {
      const v = fmtNum(spec.hueRotate);
      if (v !== 0) tokens.push(`hue-rotate(${v}deg)`);
    }
    if (spec.grayscale !== undefined && Number.isFinite(Number(spec.grayscale))) {
      const v = fmtNum(spec.grayscale);
      if (v !== 0) tokens.push(`grayscale(${v})`);
    }
    if (spec.sepia !== undefined && Number.isFinite(Number(spec.sepia))) {
      const v = fmtNum(spec.sepia);
      if (v !== 0) tokens.push(`sepia(${v})`);
    }
    if (spec.invert !== undefined && Number.isFinite(Number(spec.invert))) {
      const v = fmtNum(spec.invert);
      if (v !== 0) tokens.push(`invert(${v})`);
    }
    if (spec.blur !== undefined && Number.isFinite(Number(spec.blur))) {
      const v = fmtNum(spec.blur);
      if (v > 0) tokens.push(`blur(${v}px)`);
    }
    if (typeof spec.raw === "string" && spec.raw.trim()) {
      tokens.push(spec.raw.trim());
    }
  }
  return tokens.join(" ");
}

/**
 * 创建播放器状态与合成器实例（支持多实例独立单测）。
 */
export function createPlayerController({ doc = null, win = null } = {}) {
  const resolveDoc = () => doc || getDefaultDoc();
  const resolveWin = () => win || getDefaultWin();

  const transformLayers = new Map();
  const filterLayers = new Map();
  const ownedTransformTargets = new WeakSet();
  const ownedTransformOriginTargets = new WeakSet();
  const ownedFilterTargets = new WeakSet();
  const audioProviders = new Set();
  const fsListeners = new Set();

  let softFull = false;
  let lastFsSignature = "";
  let monitorCleanup = null;

  function applyTransformToSurface(surfaceEl) {
    const target = surfaceEl || getMediaSurface(resolveDoc()).element;
    const { transform, transformOrigin } = composeTransform(transformLayers);
    if (target && typeof target === "object" && target.style) {
      if (transform) {
        if (target.style.transform !== transform) {
          target.style.transform = transform;
        }
        ownedTransformTargets.add(target);
      } else if (ownedTransformTargets.has(target)) {
        if (target.style.transform !== "") {
          target.style.transform = "";
        }
        ownedTransformTargets.delete(target);
      }

      if (transformOrigin) {
        if (target.style.transformOrigin !== transformOrigin) {
          target.style.transformOrigin = transformOrigin;
        }
        ownedTransformOriginTargets.add(target);
      } else if (ownedTransformOriginTargets.has(target)) {
        if (target.style.transformOrigin !== "") {
          target.style.transformOrigin = "";
        }
        ownedTransformOriginTargets.delete(target);
      }
    }
    return { transform, transformOrigin };
  }

  function setTransformLayer(id, spec, surfaceEl) {
    if (!id) return { transform: "", transformOrigin: "" };
    if (!spec) transformLayers.delete(id);
    else transformLayers.set(id, { ...spec });
    return applyTransformToSurface(surfaceEl);
  }

  function removeTransformLayer(id, surfaceEl) {
    transformLayers.delete(id);
    return applyTransformToSurface(surfaceEl);
  }

  function clearTransformLayers(surfaceEl) {
    transformLayers.clear();
    return applyTransformToSurface(surfaceEl);
  }

  function applyFilterToSurface(surfaceEl) {
    const target = surfaceEl || getMediaSurface(resolveDoc()).element;
    const filter = composeFilter(filterLayers);
    if (target && typeof target === "object" && target.style) {
      if (filter) {
        if (target.style.filter !== filter) {
          target.style.filter = filter;
        }
        ownedFilterTargets.add(target);
      } else if (ownedFilterTargets.has(target)) {
        if (target.style.filter !== "") {
          target.style.filter = "";
        }
        ownedFilterTargets.delete(target);
      }
    }
    return filter;
  }

  function setFilterLayer(id, spec, surfaceEl) {
    if (!id) return "";
    if (!spec) filterLayers.delete(id);
    else filterLayers.set(id, { ...spec });
    return applyFilterToSurface(surfaceEl);
  }

  function removeFilterLayer(id, surfaceEl) {
    filterLayers.delete(id);
    return applyFilterToSurface(surfaceEl);
  }

  function clearFilterLayers(surfaceEl) {
    filterLayers.clear();
    return applyFilterToSurface(surfaceEl);
  }

  function registerAudioStreamProvider(fn) {
    if (typeof fn !== "function") return () => {};
    audioProviders.add(fn);
    return () => audioProviders.delete(fn);
  }

  function getEnhancedAudioStream(video = getVideo(resolveDoc())) {
    if (!video) return null;
    for (const provider of Array.from(audioProviders)) {
      try {
        const stream = provider(video);
        if (stream) return stream;
      } catch {}
    }
    return null;
  }

  function getFullscreenState(d = resolveDoc()) {
    const fsEl = (d && (d.fullscreenElement || d.webkitFullscreenElement)) || null;
    const isNative = !!fsEl;
    let isTipFull = false;
    if (!isNative && !softFull && d && typeof d.querySelector === "function") {
      const tip = d.querySelector(".douyin-player-fullscreen .douyin-player-popup");
      if (tip && typeof tip.textContent === "string" && tip.textContent.includes("退出全屏")) {
        isTipFull = true;
      }
    }
    const isFull = isNative || softFull || isTipFull;
    return {
      isFullscreen: isFull,
      isNative,
      isSoft: softFull,
      fullscreenElement: fsEl,
    };
  }

  function notifyFullscreenIfChanged(eventBus = null, d = resolveDoc()) {
    const state = getFullscreenState(d);
    const sig = `${state.isFullscreen ? 1 : 0}:${state.isNative ? 1 : 0}:${state.isSoft ? 1 : 0}`;
    if (sig === lastFsSignature) return state;
    lastFsSignature = sig;
    fsListeners.forEach((fn) => {
      try {
        fn(state);
      } catch {}
    });
    eventBus?.emit?.("fullscreenChange", state);
    return state;
  }

  function setSoftFullscreen(active, eventBus = null) {
    softFull = !!active;
    return notifyFullscreenIfChanged(eventBus);
  }

  function onFullscreenChange(fn, { signal } = {}) {
    if (typeof fn !== "function" || signal?.aborted) return () => {};
    fsListeners.add(fn);
    const unsub = () => {
      fsListeners.delete(fn);
      signal?.removeEventListener?.("abort", unsub);
    };
    signal?.addEventListener?.("abort", unsub, { once: true });
    return unsub;
  }

  function startFullscreenMonitor({
    doc: overrideDoc = null,
    eventBus = null,
    signal = null,
    interval = 500,
  } = {}) {
    monitorCleanup?.();
    const d = overrideDoc || resolveDoc();
    if (!d) return () => {};

    const check = () => notifyFullscreenIfChanged(eventBus, d);
    if (typeof d.addEventListener === "function") {
      d.addEventListener("fullscreenchange", check);
      d.addEventListener("webkitfullscreenchange", check);
    }
    const timer = interval > 0 ? setInterval(check, interval) : null;
    check();

    const stop = () => {
      if (typeof d.removeEventListener === "function") {
        d.removeEventListener("fullscreenchange", check);
        d.removeEventListener("webkitfullscreenchange", check);
      }
      if (timer) clearInterval(timer);
      signal?.removeEventListener?.("abort", stop);
      if (monitorCleanup === stop) monitorCleanup = null;
    };

    monitorCleanup = stop;
    signal?.addEventListener?.("abort", stop, { once: true });
    return stop;
  }

  return {
    isElement,
    getPlayerContainer: () => getPlayerContainer(resolveDoc()),
    getVideo: () => getVideo(resolveDoc()),
    getMediaSurface: () => getMediaSurface(resolveDoc()),
    getPlayerProxy: () => getPlayerProxy(resolveWin()),
    composeTransform,
    composeFilter,
    setTransformLayer,
    removeTransformLayer,
    clearTransformLayers,
    getTransformString: () => composeTransform(transformLayers).transform,
    applyTransformToSurface,
    setFilterLayer,
    removeFilterLayer,
    clearFilterLayers,
    getFilterString: () => composeFilter(filterLayers),
    applyFilterToSurface,
    registerAudioStreamProvider,
    getEnhancedAudioStream,
    isSoftFullscreen: () => softFull,
    setSoftFullscreen,
    isFullscreen: () => getFullscreenState(resolveDoc()).isFullscreen,
    getFullscreenState: () => getFullscreenState(resolveDoc()),
    onFullscreenChange,
    startFullscreenMonitor,
    reconcileFullscreen: (eventBus) => notifyFullscreenIfChanged(eventBus),
  };
}

export const player = createPlayerController();

export const setTransformLayer = (id, spec, el) => player.setTransformLayer(id, spec, el);
export const removeTransformLayer = (id, el) => player.removeTransformLayer(id, el);
export const clearTransformLayers = (el) => player.clearTransformLayers(el);
export const getTransformString = () => player.getTransformString();
export const setFilterLayer = (id, spec, el) => player.setFilterLayer(id, spec, el);
export const removeFilterLayer = (id, el) => player.removeFilterLayer(id, el);
export const clearFilterLayers = (el) => player.clearFilterLayers(el);
export const getFilterString = () => player.getFilterString();
export const registerAudioStreamProvider = (fn) => player.registerAudioStreamProvider(fn);
export const getEnhancedAudioStream = (video) => player.getEnhancedAudioStream(video);
export const isSoftFullscreen = () => player.isSoftFullscreen();
export const setSoftFullscreen = (active, bus) => player.setSoftFullscreen(active, bus);
export const isFullscreen = () => player.isFullscreen();
export const getFullscreenState = () => player.getFullscreenState();
export const onFullscreenChange = (fn, opts) => player.onFullscreenChange(fn, opts);
export const startFullscreenMonitor = (opts) => player.startFullscreenMonitor(opts);
