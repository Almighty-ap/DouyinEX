/**
 * VideoVisual 房间级运行控制器（F016 比例/影院 + F017 色彩滤镜 + F018 镜像/旋转 + F021 缩放/平移）：
 * - 全部 DOM 判定统一使用跨 realm 安全的 `isElement`
 * - 仅对 `ctx.player.getMediaSurface()` 返回的 `<video>` / WASM `<canvas>` 施加滤镜与变换（绝不影响 `#dyex-dm-layer`）
 * - F018 + F021 通过 `composeVideoTransformSpec` 统一计算并推入单层 `ctx.player.setTransformLayer("video-visual", ...)`
 * - 全屏/窗口尺寸变化通过 `ResizeObserver` + `onFullscreenChange` 实时重算旋转缩放比与平移边界
 * - `Ctrl + wheel` / `Ctrl + 左键拖拽` 严格限定在播放器画面舞台内，不影响页面其他区域原生浏览器缩放
 */

import visualCss from "./VideoVisual.css";
import { isElement, player as defaultPlayer } from "../../core/player.js";
import { storage as defaultStorage } from "../../core/storage.js";
import * as defaultStyles from "../../core/styles.js";
import {
  ZOOM_MIN,
  ZOOM_MAX,
  normalizeFitMode,
  resolveFitPlan,
  resolveFilterPreset,
  matchFilterPreset,
  buildFilterLayerSpec,
  normalizeRotation,
  stepRotation,
  computeRotateScale,
  clampZoom,
  computeNextZoom,
  computeZoomAtPoint,
  computePanByDelta,
  composeVideoTransformSpec,
  hasActiveVisualTransform,
} from "../../lib/videoVisual.js";

export const VISUAL_LAYER_ID = "video-visual";
const VISUAL_STYLE_ID = "dyex-video-visual";
const OSD_ID = "dyex-vv-osd";

const EXCLUDED_STAGE_SELECTOR = [
  ".douyin-player-controls",
  ".douyin-player-controls-right",
  "#dyex-panel-host",
  "#dyex-toolbar-btn",
  "#dyex-toolbar-menu",
  ".dyex-toolbar-trigger",
  ".dyex-toolbar-popover",
  ".dyex-tb-menu",
  ".dyex-dm-actions",
  "#chatroom",
  '[role="dialog"]',
  "button",
  "input",
  "textarea",
  "select",
  "a",
].join(", ");

const OVERLAY_GUARD_SELECTOR =
  "#dyex-dm-layer, #DanmakuLayout, .CanvasDanmakuPlugin, .douyin-player-controls, .douyin-player-controls-right";

let activeController = null;
const globalUiListeners = new Set();

export function getActiveVideoVisual() {
  return activeController;
}

/**
 * 订阅当前活跃房间控制器的状态快照（支持面板早于房间控制器挂载的场景，绑定 signal 自动退订）。
 */
export function subscribeActiveVideoVisual(fn, { signal } = {}) {
  if (typeof fn !== "function" || signal?.aborted) return () => {};
  globalUiListeners.add(fn);
  const off = () => {
    globalUiListeners.delete(fn);
    signal?.removeEventListener?.("abort", off);
  };
  signal?.addEventListener?.("abort", off, { once: true });
  return off;
}

function readSettingsFrom(ctx) {
  if (typeof ctx?.getSettings === "function") return ctx.getSettings() || {};
  if (typeof ctx?.storage?.getSettings === "function") return ctx.storage.getSettings() || {};
  return defaultStorage.getSettings() || {};
}

function writeSettingTo(ctx, key, value) {
  if (typeof ctx?.setSetting === "function") return ctx.setSetting(key, value);
  if (typeof ctx?.storage?.setSetting === "function") return ctx.storage.setSetting(key, value);
  return defaultStorage.setSetting(key, value);
}

function notifyToast(ctx, message, type = "info") {
  if (!message) return;
  if (typeof ctx?.toast === "function") {
    ctx.toast(message, type);
    return;
  }
  if (ctx?.eventBus?.listenerCount?.("ui:toast") > 0) {
    ctx.eventBus.emit("ui:toast", { message, msg: message, text: message, type });
  }
}

/**
 * 判定目标表面节点的父容器是否为独立媒体容器（如 `<xg-video-container>`），
 * 且内部不包含弹幕层或控制栏，从而可安全应用 `overflow: hidden` 与 2.39:1 `clip-path`。
 */
function isIsolatedMediaWrapper(surfaceEl, containerEl) {
  const parent = surfaceEl?.parentElement;
  if (!isElement(parent) || parent === containerEl) return false;
  if (typeof parent.querySelector !== "function") return false;
  if (isElement(containerEl) && typeof containerEl.contains === "function" && !containerEl.contains(parent)) {
    return false;
  }
  try {
    if (parent.querySelector(OVERLAY_GUARD_SELECTOR)) return false;
  } catch {
    return false;
  }
  return true;
}

/**
 * 严格判定交互事件是否发生在播放器视频舞台内部（排除控制栏、弹窗、聊天区、输入框与弹幕按钮）。
 */
function isEventInsidePlayerStage(event, containerEl) {
  if (!event || !isElement(containerEl)) return false;
  const path = typeof event.composedPath === "function" ? event.composedPath() : [event.target];
  let reachedContainer = false;

  for (const node of path) {
    if (node === containerEl) {
      reachedContainer = true;
      break;
    }
    if (!isElement(node)) continue;
    if (node.isContentEditable) return false;
    try {
      if (node.matches(EXCLUDED_STAGE_SELECTOR)) return false;
    } catch {}
  }

  if (reachedContainer) return true;
  if (isElement(event.target) && typeof containerEl.contains === "function" && containerEl.contains(event.target)) {
    if (event.target.isContentEditable) return false;
    try {
      if (event.target.closest?.(EXCLUDED_STAGE_SELECTOR)) return false;
    } catch {}
    return true;
  }
  return false;
}

function readMediaDimensions(surface) {
  const el = surface?.element;
  if (!isElement(el)) return { width: 0, height: 0 };
  if (surface.mode === "video") {
    const vw = Number(el.videoWidth) || 0;
    const vh = Number(el.videoHeight) || 0;
    if (vw > 0 && vh > 0) return { width: vw, height: vh };
  }
  const cw = Number(el.width) || Number(el.clientWidth) || 0;
  const ch = Number(el.height) || Number(el.clientHeight) || 0;
  return { width: cw, height: ch };
}

function readStageSize(containerEl, surfaceEl) {
  const target = isElement(containerEl) ? containerEl : isElement(surfaceEl) ? surfaceEl : null;
  if (!target) return { width: 0, height: 0 };
  try {
    const rect = target.getBoundingClientRect();
    if (rect && rect.width > 0 && rect.height > 0) {
      return { width: rect.width, height: rect.height };
    }
  } catch {}
  return {
    width: Number(target.clientWidth) || 0,
    height: Number(target.clientHeight) || 0,
  };
}

/**
 * 挂载房间级 VideoVisual 控制器，绑定全部监听/观察者至 `ctx.signal` / `ctx.onCleanup`。
 */
export function mountVideoVisual(ctx = {}) {
  const playerSvc = ctx.player || defaultPlayer;
  const styleSvc = ctx.styles || defaultStyles;
  const externalSignal = ctx.signal || null;
  const localAc = new AbortController();
  const signal = localAc.signal;

  const onExternalAbort = () => localAc.abort();
  if (externalSignal) {
    if (externalSignal.aborted) localAc.abort();
    else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
  }

  if (activeController && activeController !== null) {
    try {
      activeController.dispose();
    } catch {}
    activeController = null;
  }

  let disposed = false;
  let playerContainer = null;
  let currentSurfaceEl = null;
  let currentWrapEl = null;
  let surfaceListenerAc = null;
  let resizeObserver = null;
  let mutationObserver = null;
  let rafSyncId = null;
  let settingBatchDepth = 0;
  let osdTimer = null;
  let osdEl = null;
  let hasAppliedTransformLayer = false;
  let hasAppliedFilterLayer = false;
  const ownedClipPathTargets = new WeakSet();

  function runSettingBatch(fn) {
    settingBatchDepth += 1;
    try {
      return fn();
    } finally {
      settingBatchDepth -= 1;
    }
  }

  // 房间内瞬时状态（切房自动归零）
  let zoom = ZOOM_MIN;
  let panX = 0;
  let panY = 0;
  let userChoseFitInRoom = false;
  let previewFilter = null;
  let ctrlHeld = false;
  let activeDragCleanup = null;
  let suppressClickTimer = null;
  let suppressClickHandler = null;

  let lastStageSize = { width: 0, height: 0 };
  let lastMediaSize = { width: 0, height: 0 };
  let lastFitPlan = resolveFitPlan({ mode: "default" });

  const uiListeners = new Set();

  function emitUiState() {
    if (disposed) return;
    const snapshot = getSnapshot();
    for (const fn of Array.from(uiListeners)) {
      try {
        fn(snapshot);
      } catch {}
    }
    for (const fn of Array.from(globalUiListeners)) {
      try {
        fn(snapshot);
      } catch {}
    }
  }

  function isAborted() {
    return disposed || !!signal?.aborted;
  }

  function getSettings() {
    return readSettingsFrom(ctx);
  }

  function setSetting(key, value) {
    return writeSettingTo(ctx, key, value);
  }

  function getCurrentFilterValues() {
    if (previewFilter) return previewFilter;
    const s = getSettings();
    return {
      brightness: s.videoBrightness,
      contrast: s.videoContrast,
      saturate: s.videoSaturate,
      hue: s.videoHue,
      grayscale: s.videoGrayscale,
      sepia: s.videoSepia,
    };
  }

  // ==================== OSD 轻量浮层提示 ====================
  function showOsd(text) {
    if (isAborted() || !text || typeof document === "undefined") return;
    const host = isElement(playerContainer) ? playerContainer : playerSvc.getPlayerContainer();
    if (!isElement(host)) return;

    if (!isElement(osdEl) || !osdEl.isConnected || osdEl.parentNode !== host) {
      osdEl?.remove?.();
      osdEl = document.createElement("div");
      osdEl.id = OSD_ID;
      osdEl.setAttribute("role", "status");
      osdEl.setAttribute("aria-live", "polite");
      host.appendChild(osdEl);
    }

    osdEl.textContent = String(text);
    osdEl.classList.add("is-show");
    clearTimeout(osdTimer);
    osdTimer = setTimeout(() => {
      osdEl?.classList?.remove("is-show");
    }, 1100);
  }

  // ==================== 媒体表面与独立容器清理 ====================
  function setAttrIfDiff(el, name, value) {
    if (!isElement(el) || typeof el.setAttribute !== "function") return;
    const next = String(value);
    if (typeof el.getAttribute === "function" && el.getAttribute(name) === next) {
      return;
    }
    el.setAttribute(name, next);
  }

  function removeAttrIfPresent(el, name) {
    if (!isElement(el) || typeof el.removeAttribute !== "function") return;
    if (typeof el.hasAttribute === "function") {
      if (!el.hasAttribute(name)) return;
    } else if (typeof el.getAttribute === "function") {
      if (el.getAttribute(name) === null) return;
    }
    el.removeAttribute(name);
  }

  function applyOwnedClipPath(el, value) {
    if (!isElement(el) || !el.style) return;
    const next = typeof value === "string" ? value : "";
    if (next) {
      if (el.style.clipPath !== next) {
        el.style.clipPath = next;
      }
      ownedClipPathTargets.add(el);
    } else if (ownedClipPathTargets.has(el)) {
      if (el.style.clipPath !== "") {
        el.style.clipPath = "";
      }
      ownedClipPathTargets.delete(el);
    }
  }

  function clearElementFitAttrs(surfaceEl, wrapEl) {
    if (isElement(surfaceEl)) {
      removeAttrIfPresent(surfaceEl, "data-dyex-vv-surface");
      removeAttrIfPresent(surfaceEl, "data-dyex-vv-fit");
      applyOwnedClipPath(surfaceEl, "");
    }
    if (isElement(wrapEl)) {
      removeAttrIfPresent(wrapEl, "data-dyex-vv-wrap");
      removeAttrIfPresent(wrapEl, "data-dyex-vv-fit");
      applyOwnedClipPath(wrapEl, "");
    }
  }

  function bindSurfaceListeners(surface) {
    surfaceListenerAc?.abort();
    surfaceListenerAc = null;
    const el = surface?.element;
    if (!isElement(el) || surface.mode !== "video") return;

    surfaceListenerAc = new AbortController();
    const sSig = surfaceListenerAc.signal;
    const onMeta = () => scheduleSync();
    el.addEventListener("loadedmetadata", onMeta, { signal: sSig });
    el.addEventListener("resize", onMeta, { signal: sSig });
  }

  function ensureSurfaceAndContainer() {
    const container = playerSvc.getPlayerContainer();
    if (isElement(container) && container !== playerContainer) {
      attachContainerObservers(container);
    }
    const surface = playerSvc.getMediaSurface();
    const surfaceEl = isElement(surface?.element) ? surface.element : null;

    if (surfaceEl !== currentSurfaceEl) {
      if (isElement(currentSurfaceEl)) {
        if (hasAppliedTransformLayer) {
          playerSvc.removeTransformLayer(VISUAL_LAYER_ID, currentSurfaceEl);
          hasAppliedTransformLayer = false;
        }
        if (hasAppliedFilterLayer) {
          playerSvc.removeFilterLayer(VISUAL_LAYER_ID, currentSurfaceEl);
          hasAppliedFilterLayer = false;
        }
        clearElementFitAttrs(currentSurfaceEl, currentWrapEl);
      }
      currentSurfaceEl = surfaceEl;
      currentWrapEl = surfaceEl && isIsolatedMediaWrapper(surfaceEl, playerContainer)
        ? surfaceEl.parentElement
        : null;
      if (surfaceEl) {
        bindSurfaceListeners(surface);
      }
    } else if (surfaceEl) {
      const nextWrap = isIsolatedMediaWrapper(surfaceEl, playerContainer)
        ? surfaceEl.parentElement
        : null;
      if (nextWrap !== currentWrapEl) {
        clearElementFitAttrs(null, currentWrapEl);
        currentWrapEl = nextWrap;
      }
    }

    return { container: playerContainer, surface, surfaceEl, wrapEl: currentWrapEl };
  }

  // ==================== 核心同步：Fit + Filter + Transform ====================
  function updatePanCursorHint() {
    if (!isElement(playerContainer)) return;
    const canPan = ctrlHeld && zoom > 1 && !!getSettings().videoZoomEnabled;
    playerContainer.classList.toggle("dyex-vv-can-pan", canPan);
  }

  function syncVisualState() {
    if (isAborted()) return;
    if (rafSyncId !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafSyncId);
      }
      rafSyncId = null;
    }
    const { container, surface, surfaceEl, wrapEl } = ensureSurfaceAndContainer();
    const s = getSettings();

    lastStageSize = readStageSize(container, surfaceEl);
    lastMediaSize = readMediaDimensions(surface);

    // 1. F016 画面比例与影院模式
    const fitPlan = resolveFitPlan({
      mode: s.videoFitMode,
      stageWidth: lastStageSize.width,
      stageHeight: lastStageSize.height,
      mediaWidth: lastMediaSize.width,
      mediaHeight: lastMediaSize.height,
      allowVerticalOverride: !!s.videoFitForceVertical || userChoseFitInRoom,
    });
    lastFitPlan = fitPlan;

    // 2. F018 + F021 统一 Transform 合成
    const composed = composeVideoTransformSpec(
      {
        flipX: !!s.videoFlipX,
        rotate: s.videoRotate,
        zoom,
        panX,
        panY,
      },
      lastStageSize
    );
    panX = composed.panX;
    panY = composed.panY;

    // 3. F017 色彩滤镜合成
    const filterSpec = buildFilterLayerSpec(getCurrentFilterValues());

    if (isElement(surfaceEl)) {
      const isIdle =
        fitPlan.effectiveMode === "default" &&
        zoom <= 1 &&
        composed.isIdentity &&
        filterSpec === null;

      if (isIdle) {
        removeAttrIfPresent(surfaceEl, "data-dyex-vv-surface");
      } else {
        setAttrIfDiff(surfaceEl, "data-dyex-vv-surface", "1");
      }

      // 仅对独立媒体容器或媒体表面施加 fit / clip-path，绝不触碰弹幕层与控制栏
      const needsClipWrap = fitPlan.effectiveMode !== "default" || zoom > 1;
      const cinemaClip = fitPlan.effectiveMode === "cinema" ? fitPlan.clipPath : "";
      if (isElement(wrapEl)) {
        if (needsClipWrap) setAttrIfDiff(wrapEl, "data-dyex-vv-wrap", "1");
        else removeAttrIfPresent(wrapEl, "data-dyex-vv-wrap");

        if (fitPlan.effectiveMode !== "default") {
          setAttrIfDiff(wrapEl, "data-dyex-vv-fit", fitPlan.effectiveMode);
        } else {
          removeAttrIfPresent(wrapEl, "data-dyex-vv-fit");
        }
        applyOwnedClipPath(wrapEl, cinemaClip);
        applyOwnedClipPath(surfaceEl, "");
      } else {
        applyOwnedClipPath(surfaceEl, cinemaClip);
      }

      if (fitPlan.effectiveMode !== "default") {
        setAttrIfDiff(surfaceEl, "data-dyex-vv-fit", fitPlan.effectiveMode);
      } else {
        removeAttrIfPresent(surfaceEl, "data-dyex-vv-fit");
      }

      if (composed.layerSpec !== null) {
        playerSvc.setTransformLayer(VISUAL_LAYER_ID, composed.layerSpec, surfaceEl);
        hasAppliedTransformLayer = true;
      } else if (hasAppliedTransformLayer) {
        playerSvc.setTransformLayer(VISUAL_LAYER_ID, null, surfaceEl);
        hasAppliedTransformLayer = false;
      }

      if (filterSpec !== null) {
        playerSvc.setFilterLayer(VISUAL_LAYER_ID, filterSpec, surfaceEl);
        hasAppliedFilterLayer = true;
      } else if (hasAppliedFilterLayer) {
        playerSvc.setFilterLayer(VISUAL_LAYER_ID, null, surfaceEl);
        hasAppliedFilterLayer = false;
      }
    }

    updatePanCursorHint();
    emitUiState();
  }

  function scheduleSync() {
    if (isAborted()) return;
    if (rafSyncId !== null) return;
    if (typeof requestAnimationFrame === "function") {
      rafSyncId = requestAnimationFrame(() => {
        rafSyncId = null;
        syncVisualState();
      });
    } else {
      syncVisualState();
    }
  }

  function nodeHasMediaSurface(node) {
    if (!node || typeof node !== "object" || node.nodeType !== 1) return false;
    const tag = typeof node.tagName === "string" ? node.tagName.toUpperCase() : "";
    if (tag === "VIDEO" || tag === "CANVAS") return true;
    if (typeof node.querySelector === "function") {
      try {
        if (node.querySelector("video, canvas")) return true;
      } catch {}
    }
    return false;
  }

  function isMediaRelatedMutationRecords(records) {
    if (!Array.isArray(records) || records.length === 0) return true;
    if (!isElement(currentSurfaceEl) || !currentSurfaceEl.isConnected) return true;
    if (
      isElement(currentWrapEl) &&
      (!currentWrapEl.isConnected || currentSurfaceEl.parentElement !== currentWrapEl)
    ) {
      return true;
    }
    for (const record of records) {
      if (!record || typeof record !== "object") continue;
      const lists = [record.addedNodes, record.removedNodes];
      for (const list of lists) {
        if (!list || typeof list.length !== "number") continue;
        for (let i = 0; i < list.length; i += 1) {
          if (nodeHasMediaSurface(list[i])) return true;
        }
      }
    }
    return false;
  }

  // ==================== 容器 ResizeObserver / MutationObserver ====================
  function attachContainerObservers(container) {
    resizeObserver?.disconnect();
    resizeObserver = null;
    mutationObserver?.disconnect();
    mutationObserver = null;

    if (isElement(playerContainer)) {
      playerContainer.classList.remove("dyex-vv-can-pan", "dyex-vv-panning");
    }

    playerContainer = container;
    if (!isElement(container)) return;

    if (typeof ResizeObserver === "function") {
      try {
        resizeObserver = new ResizeObserver(() => scheduleSync());
        resizeObserver.observe(container);
      } catch {}
    }

    if (typeof MutationObserver === "function") {
      try {
        mutationObserver = new MutationObserver((records) => {
          if (isMediaRelatedMutationRecords(records)) {
            scheduleSync();
          }
        });
        mutationObserver.observe(container, { childList: true, subtree: true });
      } catch {}
    }
  }

  // ==================== 交互事件：Ctrl+滚轮缩放 / Ctrl+拖拽平移 / 双击复位 ====================
  function clearClickSuppression() {
    if (suppressClickTimer) {
      clearTimeout(suppressClickTimer);
      suppressClickTimer = null;
    }
    if (suppressClickHandler && typeof document !== "undefined") {
      document.removeEventListener("click", suppressClickHandler, true);
      suppressClickHandler = null;
    }
  }

  function suppressTrailingClick() {
    clearClickSuppression();
    if (typeof document === "undefined") return;
    suppressClickHandler = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      clearClickSuppression();
    };
    document.addEventListener("click", suppressClickHandler, true);
    suppressClickTimer = setTimeout(clearClickSuppression, 120);
  }

  function onWheel(e) {
    if (isAborted() || !e.ctrlKey) return;
    const s = getSettings();
    if (!s.videoZoomEnabled) return;

    const container = isElement(playerContainer) ? playerContainer : playerSvc.getPlayerContainer();
    if (!isEventInsidePlayerStage(e, container)) return;

    e.preventDefault();
    e.stopPropagation();

    const rect = container.getBoundingClientRect();
    const nextZoom = computeNextZoom(zoom, e.deltaY);
    const rotate = normalizeRotation(s.videoRotate);
    const rotateScale = computeRotateScale(rotate, rect.width, rect.height);
    const next = computeZoomAtPoint({
      currentZoom: zoom,
      targetZoom: nextZoom,
      panX,
      panY,
      cursorX: e.clientX,
      cursorY: e.clientY,
      stageRect: rect,
      rotate,
      rotateScale,
    });

    zoom = next.zoom;
    panX = next.panX;
    panY = next.panY;
    syncVisualState();
    showOsd(zoom <= 1 ? "缩放 1.00x（已还原）" : `缩放 ${zoom.toFixed(2)}x`);
  }

  function onPointerDown(e) {
    if (isAborted() || e.button !== 0 || !e.ctrlKey || zoom <= 1) return;
    const s = getSettings();
    if (!s.videoZoomEnabled) return;

    const container = isElement(playerContainer) ? playerContainer : playerSvc.getPlayerContainer();
    if (!isEventInsidePlayerStage(e, container)) return;

    e.preventDefault();
    e.stopPropagation();

    activeDragCleanup?.();

    const startX = e.clientX;
    const startY = e.clientY;
    const startPanX = panX;
    const startPanY = panY;
    let moved = false;

    container.classList.add("dyex-vv-panning");

    const onMove = (ev) => {
      if (isAborted()) return finishDrag();
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > 2) moved = true;

      const rect = container.getBoundingClientRect();
      const rotate = normalizeRotation(getSettings().videoRotate);
      const rotateScale = computeRotateScale(rotate, rect.width, rect.height);
      const clamped = computePanByDelta({
        panX: startPanX,
        panY: startPanY,
        deltaX: dx,
        deltaY: dy,
        zoom,
        rotate,
        rotateScale,
        stageWidth: rect.width,
        stageHeight: rect.height,
      });

      panX = clamped.panX;
      panY = clamped.panY;
      syncVisualState();
    };

    const finishDrag = () => {
      container.classList.remove("dyex-vv-panning");
      if (typeof window !== "undefined") {
        window.removeEventListener("pointermove", onMove, true);
        window.removeEventListener("pointerup", finishDrag, true);
        window.removeEventListener("pointercancel", finishDrag, true);
      }
      activeDragCleanup = null;
      if (moved) suppressTrailingClick();
    };

    activeDragCleanup = finishDrag;
    if (typeof window !== "undefined") {
      window.addEventListener("pointermove", onMove, true);
      window.addEventListener("pointerup", finishDrag, true);
      window.addEventListener("pointercancel", finishDrag, true);
    }
  }

  function onDblClick(e) {
    if (isAborted()) return;
    const container = isElement(playerContainer) ? playerContainer : playerSvc.getPlayerContainer();
    if (!isEventInsidePlayerStage(e, container)) return;

    const s = getSettings();
    const active = hasActiveVisualTransform({
      flipX: s.videoFlipX,
      rotate: s.videoRotate,
      zoom,
    });
    // 无任何缩放/旋转/镜像时保留抖音原生双击全屏，仅在有画面变换或按住 Ctrl 时接管复位
    if (!active && !e.ctrlKey) return;

    e.preventDefault();
    e.stopPropagation();
    resetTransform({ silentToast: true });
    showOsd("已重置画面（1.00x / 0°）");
  }

  function onKeyDown(e) {
    if (e.key === "Control" && !ctrlHeld) {
      ctrlHeld = true;
      updatePanCursorHint();
    }
  }

  function onKeyUp(e) {
    if (e.key === "Control" && ctrlHeld) {
      ctrlHeld = false;
      updatePanCursorHint();
    }
  }

  function onWindowBlur() {
    if (ctrlHeld) {
      ctrlHeld = false;
      updatePanCursorHint();
    }
  }

  // ==================== 对外动作方法（供面板与工具栏调用） ====================
  function setFitMode(mode, { userInitiated = true } = {}) {
    const next = normalizeFitMode(mode);
    if (userInitiated) {
      userChoseFitInRoom = next !== "default";
    }
    runSettingBatch(() => {
      if (normalizeFitMode(getSettings().videoFitMode) !== next) {
        setSetting("videoFitMode", next);
      }
    });
    syncVisualState();
    return next;
  }

  function resetFit() {
    userChoseFitInRoom = false;
    runSettingBatch(() => {
      setSetting("videoFitMode", "default");
      setSetting("videoFitForceVertical", false);
    });
    syncVisualState();
    showOsd("已重置画面比例");
  }

  function toggleFlipX() {
    const next = !getSettings().videoFlipX;
    runSettingBatch(() => {
      setSetting("videoFlipX", next);
    });
    syncVisualState();
    showOsd(next ? "水平镜像：开启" : "水平镜像：关闭");
    return next;
  }

  function setRotate(deg) {
    const next = normalizeRotation(deg);
    runSettingBatch(() => {
      setSetting("videoRotate", next);
    });
    syncVisualState();
    showOsd(`旋转 ${next}°`);
    return next;
  }

  function rotateBy(deltaDeg = 90) {
    const next = stepRotation(getSettings().videoRotate, deltaDeg);
    return setRotate(next);
  }

  function setZoom(nextZoom, { showFeedback = false } = {}) {
    const z = clampZoom(nextZoom);
    const container = isElement(playerContainer) ? playerContainer : playerSvc.getPlayerContainer();
    const rect = isElement(container) ? container.getBoundingClientRect() : lastStageSize;
    const rotate = normalizeRotation(getSettings().videoRotate);
    const rotateScale = computeRotateScale(rotate, rect.width, rect.height);

    // 面板滑块缩放以舞台中心为锚点，平滑收敛
    const result = computeZoomAtPoint({
      currentZoom: zoom,
      targetZoom: z,
      panX,
      panY,
      cursorX: (rect.left || 0) + (rect.width || 0) / 2,
      cursorY: (rect.top || 0) + (rect.height || 0) / 2,
      stageRect: rect,
      rotate,
      rotateScale,
    });
    zoom = result.zoom;
    panX = result.panX;
    panY = result.panY;
    syncVisualState();
    if (showFeedback) {
      showOsd(zoom <= 1 ? "缩放 1.00x" : `缩放 ${zoom.toFixed(2)}x`);
    }
    return zoom;
  }

  function resetTransform({ silentToast = false } = {}) {
    zoom = ZOOM_MIN;
    panX = 0;
    panY = 0;
    runSettingBatch(() => {
      setSetting("videoFlipX", false);
      setSetting("videoRotate", 0);
    });
    syncVisualState();
    if (!silentToast) showOsd("已重置变换（1.00x / 0°）");
  }

  function applyFilterPreset(presetId) {
    previewFilter = null;
    const preset = resolveFilterPreset(presetId);
    runSettingBatch(() => {
      setSetting("videoBrightness", preset.brightness);
      setSetting("videoContrast", preset.contrast);
      setSetting("videoSaturate", preset.saturate);
      setSetting("videoHue", preset.hue);
      setSetting("videoGrayscale", preset.grayscale);
      setSetting("videoSepia", preset.sepia);
      setSetting("videoFilterPreset", preset.preset);
    });
    syncVisualState();
    showOsd(`滤镜预设：${preset.label}`);
    return preset;
  }

  const MANUAL_FILTER_PREVIEW_KEYS = ["brightness", "contrast", "saturate", "hue"];
  const MANUAL_FILTER_SETTING_KEYS = new Set([
    "videoBrightness",
    "videoContrast",
    "videoSaturate",
    "videoHue",
  ]);

  function setFilterPreview(partial = null) {
    if (!partial) {
      previewFilter = null;
    } else {
      const current = getCurrentFilterValues();
      const isManualSliderPreview = MANUAL_FILTER_PREVIEW_KEYS.some(
        (k) => Object.prototype.hasOwnProperty.call(partial, k) && partial[k] !== undefined
      );
      const hiddenReset =
        isManualSliderPreview && (Number(current.grayscale) > 0 || Number(current.sepia) > 0)
          ? {
              ...(partial.grayscale === undefined ? { grayscale: 0 } : {}),
              ...(partial.sepia === undefined ? { sepia: 0 } : {}),
            }
          : {};
      previewFilter = {
        ...current,
        ...hiddenReset,
        ...partial,
      };
    }
    syncVisualState();
  }

  function commitFilterField(key, value) {
    previewFilter = null;
    runSettingBatch(() => {
      setSetting(key, value);
      const before = getSettings();
      let clearedHidden = false;
      if (MANUAL_FILTER_SETTING_KEYS.has(key)) {
        if (Number(before.videoGrayscale) > 0) {
          setSetting("videoGrayscale", 0);
          clearedHidden = true;
        }
        if (Number(before.videoSepia) > 0) {
          setSetting("videoSepia", 0);
          clearedHidden = true;
        }
      }
      const s = getSettings();
      const matched = clearedHidden
        ? "custom"
        : matchFilterPreset({
            brightness: s.videoBrightness,
            contrast: s.videoContrast,
            saturate: s.videoSaturate,
            hue: s.videoHue,
            grayscale: s.videoGrayscale,
            sepia: s.videoSepia,
          });
      if (s.videoFilterPreset !== matched) {
        setSetting("videoFilterPreset", matched);
      }
    });
    syncVisualState();
  }

  function resetFilter() {
    applyFilterPreset("default");
  }

  function resetAll() {
    previewFilter = null;
    userChoseFitInRoom = false;
    zoom = ZOOM_MIN;
    panX = 0;
    panY = 0;
    const def = resolveFilterPreset("default");
    runSettingBatch(() => {
      setSetting("videoFitMode", "default");
      setSetting("videoFitForceVertical", false);
      setSetting("videoFlipX", false);
      setSetting("videoRotate", 0);
      setSetting("videoBrightness", def.brightness);
      setSetting("videoContrast", def.contrast);
      setSetting("videoSaturate", def.saturate);
      setSetting("videoHue", def.hue);
      setSetting("videoGrayscale", def.grayscale);
      setSetting("videoSepia", def.sepia);
      setSetting("videoFilterPreset", "default");
    });
    syncVisualState();
    showOsd("已重置全部画面与滤镜");
    notifyToast(ctx, "已重置全部画面与滤镜设置", "success");
  }

  function getSnapshot() {
    const s = getSettings();
    return {
      fitMode: normalizeFitMode(s.videoFitMode),
      fitPlan: lastFitPlan,
      flipX: !!s.videoFlipX,
      rotate: normalizeRotation(s.videoRotate),
      zoom,
      panX,
      panY,
      zoomEnabled: !!s.videoZoomEnabled,
      filterPreset: s.videoFilterPreset || "default",
      mediaSize: { ...lastMediaSize },
      stageSize: { ...lastStageSize },
    };
  }

  function subscribe(fn, { signal: subSignal } = {}) {
    if (typeof fn !== "function" || subSignal?.aborted) return () => {};
    uiListeners.add(fn);
    const off = () => {
      uiListeners.delete(fn);
      subSignal?.removeEventListener?.("abort", off);
    };
    subSignal?.addEventListener?.("abort", off, { once: true });
    return off;
  }

  // ==================== 启动挂载与完整卸载清理 ====================
  if (typeof document !== "undefined" && document.head) {
    styleSvc.applyStyle(document.head, VISUAL_STYLE_ID, visualCss);
  }

  if (typeof document !== "undefined") {
    document.addEventListener("wheel", onWheel, { passive: false, capture: true, signal });
    document.addEventListener("pointerdown", onPointerDown, { capture: true, signal });
    document.addEventListener("dblclick", onDblClick, { capture: true, signal });
  }
  if (typeof window !== "undefined") {
    window.addEventListener("resize", scheduleSync, { signal });
    window.addEventListener("keydown", onKeyDown, { signal });
    window.addEventListener("keyup", onKeyUp, { signal });
    window.addEventListener("blur", onWindowBlur, { signal });
  }

  const unsubFs = playerSvc.onFullscreenChange?.(() => scheduleSync(), { signal }) || (() => {});
  const unsubSettings =
    ctx.onSettingChange?.((key) => {
      if (settingBatchDepth > 0) return;
      if (typeof key === "string" && key.startsWith("video")) {
        // 设置变更直接同步施加 transform / filter，避免标签页被遮挡时 rAF 暂停导致状态失步
        syncVisualState();
      }
    }) || (() => {});

  // 初始探测并挂载观察者（兼容异步渲染的 .douyin-player）
  const initialContainer = playerSvc.getPlayerContainer();
  if (isElement(initialContainer)) {
    attachContainerObservers(initialContainer);
    syncVisualState();
  } else if (typeof ctx.waitFor === "function") {
    ctx.waitFor(".douyin-player", 15000).then((el) => {
      if (isAborted() || !isElement(el)) return;
      attachContainerObservers(el);
      syncVisualState();
    });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;

    externalSignal?.removeEventListener?.("abort", onExternalAbort);
    try {
      localAc.abort();
    } catch {}

    activeDragCleanup?.();
    activeDragCleanup = null;
    clearClickSuppression();

    if (rafSyncId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafSyncId);
      rafSyncId = null;
    }
    clearTimeout(osdTimer);
    osdTimer = null;

    surfaceListenerAc?.abort();
    surfaceListenerAc = null;
    resizeObserver?.disconnect();
    resizeObserver = null;
    mutationObserver?.disconnect();
    mutationObserver = null;

    unsubFs();
    unsubSettings();
    uiListeners.clear();

    if (isElement(playerContainer)) {
      playerContainer.classList.remove("dyex-vv-can-pan", "dyex-vv-panning");
    }
    osdEl?.remove?.();
    osdEl = null;

    // 卸载时彻底清除视频表面上的 transform/filter 图层与 fit 属性
    const surfaceTarget = isElement(currentSurfaceEl)
      ? currentSurfaceEl
      : playerSvc.getMediaSurface()?.element || null;
    if (hasAppliedTransformLayer) {
      playerSvc.removeTransformLayer(VISUAL_LAYER_ID, surfaceTarget);
      hasAppliedTransformLayer = false;
    }
    if (hasAppliedFilterLayer) {
      playerSvc.removeFilterLayer(VISUAL_LAYER_ID, surfaceTarget);
      hasAppliedFilterLayer = false;
    }
    clearElementFitAttrs(currentSurfaceEl, currentWrapEl);
    currentSurfaceEl = null;
    currentWrapEl = null;
    playerContainer = null;

    if (typeof document !== "undefined" && document.head) {
      styleSvc.removeStyle(document.head, VISUAL_STYLE_ID);
    }

    if (activeController === controller) {
      activeController = null;
    }
  }

  const controller = {
    setFitMode,
    resetFit,
    toggleFlipX,
    setRotate,
    rotateBy,
    setZoom,
    resetTransform,
    applyFilterPreset,
    setFilterPreview,
    commitFilterField,
    resetFilter,
    resetAll,
    syncVisualState,
    getSnapshot,
    subscribe,
    dispose,
  };

  activeController = controller;
  ctx.onCleanup?.(dispose);
  return controller;
}
