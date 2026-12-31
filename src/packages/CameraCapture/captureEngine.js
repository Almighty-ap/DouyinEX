/**
 * CameraCapture 运行时引擎（F022）：
 * - 原画分辨率截图（PNG / JPEG / WebP），兼容 WebCodecs MediaStream、MSE `<video>` 与 H.265 WASM `<canvas>`
 * - 剪贴板 PNG 写入（拒绝权限时优雅降级仅下载）
 * - CORS 污染 / WebGL 空帧自动回退 `getDisplayMedia({ video: { preferCurrentTab: true } })` 区域裁剪（截完 1 帧立即停轨）
 * - 原生 `MediaRecorder` WebM 短视频录制（零 Worker / CSP 安全），自动联动 F031 `AudioBoost` 增强音频流
 * - 悬浮录制计时角标、硬上限自动停止（<= 300s 防 OOM）及 SPA 切房安全落盘防泄漏
 */

import captureCss from "./CameraCapture.css";
import { isElement } from "../../core/player.js";
import { toast as fallbackToast } from "../../common/dom.js";
import {
  RECORD_MAX_BYTES_DEFAULT,
  acquireSafeRecordingTracks,
  buildCaptureFilename,
  clampRecordMaxSeconds,
  classifyPixelSample,
  computeDisplayCaptureCropRect,
  computeRecordingOptions,
  formatByteSize,
  formatDuration,
  getCaptureFormatSpec,
  planRecordingTracks,
  resolveSurfaceInfo,
  resolveTargetRecordingFps,
  selectRecordingMimeType,
  stopOwnedTracksSafely,
} from "../../lib/capture.js";

const STYLE_ID = "dyex-camera-capture";
const BADGE_ID = "dyex-rec-badge";

export function notify(ctx, message, type = "info", duration = 2600) {
  if (!message) return;
  if (typeof ctx?.toast === "function") {
    ctx.toast(message, type, duration);
    return;
  }
  if (ctx?.eventBus?.listenerCount?.("ui:toast") > 0) {
    ctx.eventBus.emit("ui:toast", { message, msg: message, text: message, type, duration });
    return;
  }
  fallbackToast(message, type);
}

function getSettingsFromCtx(ctx) {
  if (typeof ctx?.getSettings === "function") return ctx.getSettings() || {};
  if (typeof ctx?.storage?.getSettings === "function") return ctx.storage.getSettings() || {};
  return {};
}

function getCurrentWebRid(ctx) {
  return (
    ctx?.webRid ||
    ctx?.router?.getCurrentRoute?.()?.webRid ||
    ctx?.route?.webRid ||
    ""
  );
}

function canvasToBlob(canvas, mime, quality) {
  return new Promise((resolve, reject) => {
    if (!canvas || typeof canvas.toBlob !== "function") {
      reject(new Error("Canvas toBlob unavailable"));
      return;
    }
    try {
      canvas.toBlob(
        (blob) => {
          if (blob) resolve(blob);
          else reject(new Error("Canvas toBlob returned null"));
        },
        mime,
        quality
      );
    } catch (err) {
      reject(err);
    }
  });
}

function triggerBlobDownload(blob, filename) {
  if (typeof document === "undefined" || typeof URL === "undefined" || !blob) return false;
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  const host = document.body || document.documentElement;
  if (!host) {
    URL.revokeObjectURL(url);
    return false;
  }
  host.appendChild(a);
  try {
    a.click();
  } finally {
    a.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }, 10000);
  }
  return true;
}

async function copyPngBlobToClipboard(pngBlob) {
  if (
    !pngBlob ||
    typeof navigator === "undefined" ||
    !navigator.clipboard ||
    typeof navigator.clipboard.write !== "function" ||
    typeof ClipboardItem !== "function"
  ) {
    return { copied: false, reason: "unsupported" };
  }
  try {
    await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
    return { copied: true, reason: null };
  } catch (err) {
    return { copied: false, reason: err?.name || "denied" };
  }
}

function stopMediaStream(stream) {
  if (!stream || typeof stream.getTracks !== "function") return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {}
  }
}

function isSecurityOrBlankError(err) {
  if (!err) return false;
  const name = String(err.name || "");
  const msg = String(err.message || "");
  return (
    name === "SecurityError" ||
    msg === "BLANK_WEBGL_FRAME" ||
    /tainted|cross-origin|insecure|security/i.test(msg)
  );
}

/** 采样 16×16 缩小画布，区分跨域污染（抛 SecurityError）、全透明未保留缓冲与不透明暗场/黑场 */
function probeCanvasFrameKind(sourceCanvas) {
  const probe = document.createElement("canvas");
  probe.width = 16;
  probe.height = 16;
  const pCtx = probe.getContext("2d", { willReadFrequently: true });
  if (!pCtx) return "content";
  pCtx.drawImage(sourceCanvas, 0, 0, 16, 16);
  const imgData = pCtx.getImageData(0, 0, 16, 16);
  return classifyPixelSample(imgData.data);
}

function waitOneAnimationFrame() {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(() => resolve());
    } else {
      setTimeout(resolve, 16);
    }
  });
}

function waitForOneVideoFrame(video) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(guard);
      resolve();
    };
    const guard = setTimeout(finish, 700);

    const afterMeta = () => {
      const p = typeof video.play === "function" ? video.play() : null;
      const scheduleFrame = () => {
        if (typeof video.requestVideoFrameCallback === "function") {
          try {
            video.requestVideoFrameCallback(() => finish());
            return;
          } catch {}
        }
        requestAnimationFrame(() => requestAnimationFrame(finish));
      };
      if (p && typeof p.then === "function") {
        p.then(scheduleFrame, scheduleFrame);
      } else {
        scheduleFrame();
      }
    };

    if ((video.readyState || 0) >= 2 && (video.videoWidth || 0) > 0) {
      afterMeta();
      return;
    }
    video.addEventListener("loadeddata", afterMeta, { once: true });
    video.addEventListener("loadedmetadata", afterMeta, { once: true });
  });
}

async function exportCanvasAndDeliver(canvas, { formatSpec, copyClipboard, webRid }) {
  const downloadBlob = await canvasToBlob(canvas, formatSpec.mime, formatSpec.quality);
  const filename = buildCaptureFilename({
    webRid,
    ext: formatSpec.ext,
  });
  triggerBlobDownload(downloadBlob, filename);

  let clipResult = { copied: false, reason: "disabled" };
  if (copyClipboard) {
    try {
      const pngBlob =
        formatSpec.format === "png"
          ? downloadBlob
          : await canvasToBlob(canvas, "image/png");
      clipResult = await copyPngBlobToClipboard(pngBlob);
    } catch {
      clipResult = { copied: false, reason: "encode-failed" };
    }
  }

  return {
    ok: true,
    filename,
    width: canvas.width,
    height: canvas.height,
    bytes: downloadBlob.size,
    copied: clipResult.copied,
    clipboardReason: clipResult.reason,
  };
}

/**
 * 兜底截屏：当直接抓帧遭遇跨域污染（SecurityError）或 WebGL 缓冲清空时，
 * 调用 `getDisplayMedia({ video: { preferCurrentTab: true }, audio: false })` 按媒体元素区域裁剪 1 帧并立即停轨。
 */
async function captureViaDisplayMedia(element, { formatSpec, copyClipboard, webRid, ctx }) {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getDisplayMedia !== "function"
  ) {
    notify(ctx, "画面受跨域/WebGL 保护且当前浏览器不支持标签页捕获兜底", "error", 3200);
    return { ok: false, reason: "display-media-unsupported" };
  }

  notify(
    ctx,
    "直接抓帧受限（跨域或 WebGL 缓冲已清空），正在通过标签页捕获兜底...",
    "warn",
    3000
  );

  let stream = null;
  try {
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { preferCurrentTab: true },
        audio: false,
      });
    } catch (err) {
      if (err?.name === "TypeError") {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: false,
        });
      } else {
        throw err;
      }
    }
  } catch (err) {
    if (err?.name === "NotAllowedError" || err?.name === "AbortError") {
      notify(ctx, "已取消标签页捕获截图", "info");
      return { ok: false, reason: "user-cancelled" };
    }
    notify(ctx, `标签页捕获失败：${err?.message || err?.name || "未知错误"}`, "error", 3200);
    return { ok: false, reason: "display-media-failed" };
  }

  const tempVideo = document.createElement("video");
  tempVideo.muted = true;
  tempVideo.playsInline = true;
  tempVideo.autoplay = true;
  tempVideo.srcObject = stream;

  try {
    await waitForOneVideoFrame(tempVideo);
    const frameW = tempVideo.videoWidth || 0;
    const frameH = tempVideo.videoHeight || 0;
    if (frameW <= 0 || frameH <= 0) {
      notify(ctx, "标签页捕获未能读取到有效画面帧", "error");
      return { ok: false, reason: "empty-display-frame" };
    }

    const rect =
      element && typeof element.getBoundingClientRect === "function"
        ? element.getBoundingClientRect()
        : null;
    const crop = computeDisplayCaptureCropRect(
      rect,
      {
        width: typeof window !== "undefined" ? window.innerWidth : 0,
        height: typeof window !== "undefined" ? window.innerHeight : 0,
      },
      { width: frameW, height: frameH },
      { devicePixelRatio: typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1 }
    );

    if (!crop) {
      notify(ctx, "标签页捕获裁剪尺寸无效", "error");
      return { ok: false, reason: "invalid-crop" };
    }

    const outCanvas = document.createElement("canvas");
    outCanvas.width = crop.width;
    outCanvas.height = crop.height;
    const outCtx = outCanvas.getContext("2d");
    if (!outCtx) {
      notify(ctx, "无法创建离屏画布上下文", "error");
      return { ok: false, reason: "no-2d-context" };
    }
    outCtx.drawImage(
      tempVideo,
      crop.x,
      crop.y,
      crop.width,
      crop.height,
      0,
      0,
      crop.width,
      crop.height
    );

    const res = await exportCanvasAndDeliver(outCanvas, {
      formatSpec,
      copyClipboard,
      webRid,
    });

    const clipSuffix = copyClipboard
      ? res.copied
        ? "，已复制剪贴板"
        : "，剪贴板未授权"
      : "";
    notify(
      ctx,
      `已通过标签页捕获兜底保存截图 ${res.width}×${res.height}${clipSuffix}`,
      "success",
      2800
    );
    return { ...res, fallback: true };
  } catch (err) {
    notify(ctx, `标签页捕获处理失败：${err?.message || String(err)}`, "error", 3200);
    return { ok: false, reason: "display-process-failed" };
  } finally {
    stopMediaStream(stream);
    try {
      tempVideo.pause?.();
      tempVideo.srcObject = null;
      tempVideo.remove();
    } catch {}
  }
}

/**
 * 创建房间级截图与录制控制器实例。
 */
export function createCaptureController(ctx) {
  let disposed = false;
  let capturing = false;
  let recSession = null;
  let lastCaptureRestriction = null;
  let badgeEl = null;
  let badgeTimeEl = null;
  let badgeTagEl = null;
  let unsubFs = () => {};

  const stateListeners = new Set();

  function getRecordingState() {
    if (!recSession) {
      return {
        recording: false,
        elapsedSeconds: 0,
        maxSeconds: clampRecordMaxSeconds(getSettingsFromCtx(ctx).recordMaxSeconds),
        totalBytes: 0,
        maxBytes: RECORD_MAX_BYTES_DEFAULT,
        mimeType: "",
        audioSource: "none",
        warnNoAudio: false,
        webRid: getCurrentWebRid(ctx),
        lastCaptureRestriction,
      };
    }
    return {
      recording: true,
      elapsedSeconds: recSession.elapsedSeconds,
      maxSeconds: recSession.maxSeconds,
      totalBytes: recSession.totalBytes,
      maxBytes: recSession.maxBytes,
      mimeType: recSession.mimeType,
      audioSource: recSession.audioSource,
      warnNoAudio: recSession.warnNoAudio,
      webRid: recSession.webRid,
      lastCaptureRestriction,
    };
  }

  function emitState() {
    const snap = getRecordingState();
    stateListeners.forEach((fn) => {
      try {
        fn(snap);
      } catch {}
    });
    ctx?.eventBus?.emit?.("camera-capture:state", snap);
  }

  function subscribe(fn) {
    if (typeof fn !== "function") return () => {};
    stateListeners.add(fn);
    return () => stateListeners.delete(fn);
  }

  function getSurfaceDiagnostics() {
    const surface = ctx?.player?.getMediaSurface?.();
    const info = resolveSurfaceInfo(surface);
    const videoEl = info.video || ctx?.player?.getVideo?.() || null;
    const enhancedStream = videoEl ? ctx?.player?.getEnhancedAudioStream?.(videoEl) : null;
    const hasEnhancedAudio = !!(
      enhancedStream &&
      typeof enhancedStream.getAudioTracks === "function" &&
      enhancedStream.getAudioTracks().some((t) => t.readyState !== "ended")
    );
    return { ...info, hasEnhancedAudio };
  }

  // ==================== 原画截图 ====================
  async function captureScreenshot(callerCtx = null) {
    const activeCtx = callerCtx || ctx;
    if (typeof document === "undefined") {
      return { ok: false, reason: "no-document" };
    }
    if (capturing) {
      notify(activeCtx, "正在处理上一张截图，请稍候...", "info", 1600);
      return { ok: false, reason: "busy" };
    }

    const settings = getSettingsFromCtx(activeCtx);
    const formatSpec = getCaptureFormatSpec(settings.captureFormat);
    const copyClipboard = settings.captureCopyClipboard !== false;
    const webRid = getCurrentWebRid(activeCtx);

    const surface = activeCtx?.player?.getMediaSurface?.() || ctx?.player?.getMediaSurface?.();
    const info = resolveSurfaceInfo(surface);

    if (!info.element || !info.ready) {
      notify(activeCtx, "未检测到正在播放的直播画面，无法截图", "warn");
      return { ok: false, reason: "no-surface" };
    }

    capturing = true;
    try {
      const offscreen = document.createElement("canvas");
      offscreen.width = info.width;
      offscreen.height = info.height;
      const c2d = offscreen.getContext("2d");
      if (!c2d) {
        notify(activeCtx, "无法初始化离屏 2D 画布", "error");
        return { ok: false, reason: "no-2d-context" };
      }

      try {
        c2d.drawImage(info.element, 0, 0, info.width, info.height);
        if (info.isCanvas) {
          const preserveBuf = settings.preserveDrawingBuffer !== false;
          let frameKind = probeCanvasFrameKind(offscreen);
          if (frameKind === "transparent-blank") {
            throw new Error("BLANK_WEBGL_FRAME");
          }
          if (frameKind === "opaque-black" && !preserveBuf) {
            // 关闭 preserveDrawingBuffer 时先等 1 帧 rAF 重绘确认，避免误判暗场/黑场画面
            await waitOneAnimationFrame();
            c2d.drawImage(info.element, 0, 0, info.width, info.height);
            frameKind = probeCanvasFrameKind(offscreen);
            if (frameKind === "transparent-blank" || frameKind === "opaque-black") {
              throw new Error("BLANK_WEBGL_FRAME");
            }
          }
        }
        const res = await exportCanvasAndDeliver(offscreen, {
          formatSpec,
          copyClipboard,
          webRid,
        });

        if (lastCaptureRestriction) {
          lastCaptureRestriction = null;
          emitState();
        }

        const clipSuffix = copyClipboard
          ? res.copied
            ? "（已复制剪贴板）"
            : "（剪贴板未授权，已下载文件）"
          : "";
        notify(
          activeCtx,
          `已保存原画截图 ${res.width}×${res.height} [${formatSpec.format.toUpperCase()}]${clipSuffix}`,
          "success",
          2600
        );
        return { ...res, fallback: false };
      } catch (err) {
        if (isSecurityOrBlankError(err)) {
          const isBlank = String(err?.message || "") === "BLANK_WEBGL_FRAME";
          const detailMsg = isBlank
            ? "WebGL 画布缓冲为空（建议开启「保留 WebGL 绘图缓冲」并刷新），或在面板点击「标签页捕获截图」手动兜底"
            : "画面受跨域 (CORS) 保护无法直接抓帧，可在「截图与短视频录制」面板点击「标签页捕获截图」手动兜底";
          lastCaptureRestriction = {
            reason: isBlank ? "blank-webgl-frame" : "cors-tainted",
            message: detailMsg,
            at: Date.now(),
          };
          emitState();
          notify(activeCtx, detailMsg, "warn", 3800);
          return {
            ok: false,
            reason: "capture-restricted",
            detail: lastCaptureRestriction.reason,
            canManualDisplayCapture: true,
          };
        }
        notify(activeCtx, `截图失败：${err?.message || String(err)}`, "error", 3000);
        return { ok: false, reason: "capture-error" };
      }
    } finally {
      capturing = false;
    }
  }

  /** 用户在面板显式触发的标签页捕获手动兜底（绝不在普通截图失败时自动弹出录屏授权框） */
  async function captureViaDisplayMediaManual(callerCtx = null) {
    const activeCtx = callerCtx || ctx;
    if (typeof document === "undefined") {
      return { ok: false, reason: "no-document" };
    }
    if (capturing) {
      notify(activeCtx, "正在处理上一张截图，请稍候...", "info", 1600);
      return { ok: false, reason: "busy" };
    }
    const settings = getSettingsFromCtx(activeCtx);
    const formatSpec = getCaptureFormatSpec(settings.captureFormat);
    const copyClipboard = settings.captureCopyClipboard !== false;
    const webRid = getCurrentWebRid(activeCtx);
    const surface = activeCtx?.player?.getMediaSurface?.() || ctx?.player?.getMediaSurface?.();
    const info = resolveSurfaceInfo(surface);

    capturing = true;
    try {
      const res = await captureViaDisplayMedia(info.element || null, {
        formatSpec,
        copyClipboard,
        webRid,
        ctx: activeCtx,
      });
      if (res?.ok && lastCaptureRestriction) {
        lastCaptureRestriction = null;
        emitState();
      }
      return res;
    } finally {
      capturing = false;
    }
  }

  // ==================== 悬浮录制计时角标 ====================
  function ensureStyleApplied() {
    if (typeof document === "undefined" || !document.head) return;
    ctx?.styles?.applyStyle?.(document.head, STYLE_ID, captureCss);
  }

  function resolveBadgeParent() {
    if (typeof document === "undefined") return { parent: null, fixed: true };
    const fsEl = document.fullscreenElement || document.webkitFullscreenElement || null;
    if (fsEl && isElement(fsEl) && fsEl.tagName !== "VIDEO" && fsEl.tagName !== "IFRAME") {
      return { parent: fsEl, fixed: false };
    }
    const container = ctx?.player?.getPlayerContainer?.();
    if (container && isElement(container)) {
      return { parent: container, fixed: false };
    }
    return { parent: document.body || document.documentElement, fixed: true };
  }

  function removeBadge() {
    if (badgeEl) {
      try {
        badgeEl.remove();
      } catch {}
    }
    badgeEl = null;
    badgeTimeEl = null;
    badgeTagEl = null;
  }

  function mountOrUpdateBadge() {
    if (!recSession || typeof document === "undefined") {
      removeBadge();
      return;
    }
    ensureStyleApplied();

    if (!badgeEl) {
      const existing = document.getElementById(BADGE_ID);
      if (existing) existing.remove();

      badgeEl = document.createElement("div");
      badgeEl.id = BADGE_ID;
      badgeEl.setAttribute("role", "status");
      badgeEl.setAttribute("aria-live", "polite");

      const dot = document.createElement("span");
      dot.className = "dyex-rec-dot";

      badgeTimeEl = document.createElement("span");
      badgeTimeEl.className = "dyex-rec-time";

      badgeTagEl = document.createElement("span");
      badgeTagEl.className = "dyex-rec-tag";
      badgeTagEl.textContent = "无声";
      badgeTagEl.style.display = "none";

      const stopBtn = document.createElement("button");
      stopBtn.type = "button";
      stopBtn.className = "dyex-rec-stop";
      stopBtn.textContent = "停止";
      stopBtn.title = "停止并保存 WebM 视频";
      stopBtn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        stopRecording({ reason: "manual" });
      });

      badgeEl.addEventListener("click", (e) => e.stopPropagation());
      badgeEl.addEventListener("dblclick", (e) => e.stopPropagation());
      badgeEl.addEventListener("pointerdown", (e) => e.stopPropagation());
      badgeEl.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });
      badgeEl.append(dot, badgeTimeEl, badgeTagEl, stopBtn);
    }

    const { parent, fixed } = resolveBadgeParent();
    if (parent && badgeEl.parentNode !== parent) {
      try {
        parent.appendChild(badgeEl);
      } catch {}
    }
    badgeEl.classList.toggle("is-fixed", fixed);

    if (badgeTimeEl) {
      badgeTimeEl.textContent = `REC ${formatDuration(recSession.elapsedSeconds)} / ${formatDuration(recSession.maxSeconds)}`;
    }
    if (badgeTagEl) {
      badgeTagEl.style.display = recSession.warnNoAudio ? "inline-flex" : "none";
    }
  }

  // ==================== 原生 MediaRecorder 短视频录制 ====================
  function cleanupSessionResources(session) {
    if (!session) return;
    if (session.tickTimer) {
      clearInterval(session.tickTimer);
      session.tickTimer = null;
    }
    if (session.maxTimer) {
      clearTimeout(session.maxTimer);
      session.maxTimer = null;
    }
    if (session.stopFallbackTimer) {
      clearTimeout(session.stopFallbackTimer);
      session.stopFallbackTimer = null;
    }
    if (Array.isArray(session.endedWatchers)) {
      for (const item of session.endedWatchers) {
        try {
          item.track?.removeEventListener?.("ended", item.handler);
        } catch {}
      }
      session.endedWatchers = [];
    }
    if (typeof session.acquireCleanup === "function") {
      const fn = session.acquireCleanup;
      session.acquireCleanup = null;
      try {
        fn();
      } catch {}
    }
    // 仅停止经双重守卫验证的自建/克隆轨道，严禁停止 video.srcObject 直播轨或 AudioBoost 共享音频轨
    stopOwnedTracksSafely(session.ownedTracks, session.protectedTracks, {
      element: session.sourceElement,
      video: session.sourceVideo,
      enhancedAudioTracks: session.enhancedAudioTracks,
    });
    session.ownedTracks = [];
  }

  function finalizeSession(session) {
    if (!session || session.finalized) return;
    session.finalized = true;

    const reason = session.stopReason || "manual";
    const elapsed = Math.max(
      1,
      session.elapsedSeconds || Math.round((Date.now() - session.startedAt) / 1000)
    );
    const chunks = session.chunks;
    session.chunks = [];
    const mimeType = session.recorder?.mimeType || session.mimeType || "video/webm";
    const webRid = session.webRid;
    const maxSeconds = session.maxSeconds;
    const maxBytes = session.maxBytes || RECORD_MAX_BYTES_DEFAULT;
    const activeCtx = session.ctx || ctx;

    cleanupSessionResources(session);
    if (recSession === session) {
      recSession = null;
      removeBadge();
      emitState();
    }

    if (reason === "unload") {
      return;
    }

    if (!chunks || chunks.length === 0) {
      if (reason !== "error") {
        notify(activeCtx, "录制时长过短，未产生有效视频数据", "warn");
      }
      return;
    }

    const blob = new Blob(chunks, { type: mimeType });
    chunks.length = 0;
    if (blob.size <= 0) {
      if (reason !== "error") {
        notify(activeCtx, "录制数据为空，未生成视频文件", "warn");
      }
      return;
    }

    const filename = buildCaptureFilename({ webRid, ext: "webm" });
    triggerBlobDownload(blob, filename);
    const sizeText = formatByteSize(blob.size);

    if (reason === "max-size") {
      notify(
        activeCtx,
        `已达到单次录制内存上限（${formatByteSize(maxBytes)}），自动保存视频（${sizeText}）`,
        "warn",
        3400
      );
    } else if (reason === "max-duration") {
      notify(
        activeCtx,
        `已达到最长录制时长（${maxSeconds}秒），自动保存视频（${sizeText}）`,
        "success",
        3200
      );
    } else if (reason === "route-change") {
      notify(
        activeCtx,
        `切房自动停止录制，已保存已完成片段（${elapsed}秒，${sizeText}）`,
        "info",
        3200
      );
    } else if (reason === "track-ended") {
      notify(
        activeCtx,
        `直播视频流已结束，已自动保存录制片段（${elapsed}秒，${sizeText}）`,
        "info",
        3200
      );
    } else {
      notify(
        activeCtx,
        `已保存录制视频（${elapsed}秒，${sizeText}）`,
        "success",
        2800
      );
    }
  }

  /**
   * 页面刷新/卸载时的同步应急清理（pagehide / beforeunload）：
   * 立即停止 MediaRecorder、清除定时器与离屏绘制循环、仅释放已校验的克隆/自建轨道，
   * 绝不触碰 video.srcObject 宿主直播轨，不阻断卸载，也不触发残余下载弹窗。
   */
  function abortRecordingForUnload() {
    const session = recSession;
    if (!session) return;

    recSession = null;
    session.stopping = true;
    session.stopReason = "unload";
    session.finalized = true;
    session.chunks = [];

    const rec = session.recorder;
    if (rec) {
      try {
        rec.ondataavailable = null;
        rec.onerror = null;
        rec.onstop = null;
      } catch {}
      const state = rec.state;
      if (state === "recording" || state === "paused") {
        try {
          rec.stop();
        } catch {}
      }
    }

    cleanupSessionResources(session);
    removeBadge();
  }

  function startRecording(callerCtx = null) {
    const activeCtx = callerCtx || ctx;
    if (disposed || ctx?.signal?.aborted) return false;
    if (recSession) {
      notify(activeCtx, "当前正在录制中", "info");
      return true;
    }

    if (typeof MediaRecorder !== "function" || typeof MediaStream !== "function") {
      notify(activeCtx, "当前浏览器不支持原生 MediaRecorder 录制", "error", 3200);
      return false;
    }

    const surface = activeCtx?.player?.getMediaSurface?.() || ctx?.player?.getMediaSurface?.();
    const info = resolveSurfaceInfo(surface);
    if (!info.element || !info.ready) {
      notify(activeCtx, "未检测到正在播放的直播画面，无法开始录制", "warn");
      return false;
    }

    const videoEl = info.video || ctx?.player?.getVideo?.() || null;
    const enhancedStream = videoEl ? ctx?.player?.getEnhancedAudioStream?.(videoEl) : null;
    const enhancedAudioTracks =
      enhancedStream && typeof enhancedStream.getAudioTracks === "function"
        ? enhancedStream.getAudioTracks()
        : [];

    const srcVideoTrack =
      !info.isCanvas && typeof videoEl?.srcObject?.getVideoTracks === "function"
        ? videoEl.srcObject.getVideoTracks().find((t) => t && t.readyState !== "ended") || null
        : null;
    const targetFps = resolveTargetRecordingFps(srcVideoTrack, 30);

    const acquired = acquireSafeRecordingTracks({
      element: info.element,
      video: videoEl,
      isCanvas: info.isCanvas,
      enhancedAudioTracks,
      fps: targetFps,
      createCanvas: typeof activeCtx?.createCanvas === "function" ? activeCtx.createCanvas : null,
      preferPushMode: activeCtx?.preferPushMode ?? null,
    });

    if (!acquired.ok) {
      if (acquired.reason === "unsupported") {
        notify(activeCtx, "当前播放表面不支持 captureStream 录制", "error", 3200);
      } else if (acquired.reason === "capture-error") {
        notify(
          activeCtx,
          `无法捕获播放流（可能受跨域保护）：${acquired.error?.message || acquired.error?.name || "未知错误"}`,
          "error",
          3400
        );
      } else {
        notify(activeCtx, "无法获取直播视频轨道，录制启动失败", "error");
      }
      return false;
    }

    const plan = planRecordingTracks({
      surfaceMode: info.renderMode,
      surfaceTracks: acquired.surfaceTracks,
      enhancedAudioTracks,
    });

    if (!plan.ok) {
      try {
        acquired.cleanup();
      } catch {}
      stopOwnedTracksSafely(acquired.ownedTracks, acquired.protectedTracks, {
        element: info.element,
        video: videoEl,
        enhancedAudioTracks,
      });
      notify(activeCtx, "无法获取直播视频轨道，录制启动失败", "error");
      return false;
    }

    // 若 AudioBoost 替代了已克隆的原生音轨，立即安全释放多余克隆轨避免录制期间泄漏
    const selectedTrackSet = new Set(plan.tracks);
    const sessionOwnedTracks = [];
    const unusedOwnedTracks = [];
    for (const t of acquired.ownedTracks) {
      if (selectedTrackSet.has(t)) sessionOwnedTracks.push(t);
      else unusedOwnedTracks.push(t);
    }
    if (unusedOwnedTracks.length > 0) {
      stopOwnedTracksSafely(unusedOwnedTracks, acquired.protectedTracks, {
        element: info.element,
        video: videoEl,
        enhancedAudioTracks,
      });
    }

    const combinedStream = new MediaStream(plan.tracks);
    const preferredMime = selectRecordingMimeType(
      typeof MediaRecorder.isTypeSupported === "function"
        ? (m) => MediaRecorder.isTypeSupported(m)
        : null,
      { hasAudio: plan.hasAudio }
    );
    const recorderOpts = computeRecordingOptions({
      mimeType: preferredMime,
      width: info.width,
      height: info.height,
      fps: acquired.fps || targetFps,
      hasAudio: plan.hasAudio,
    });

    let recorder = null;
    try {
      recorder = new MediaRecorder(combinedStream, recorderOpts);
    } catch {
      try {
        recorder = preferredMime
          ? new MediaRecorder(combinedStream, { mimeType: preferredMime })
          : new MediaRecorder(combinedStream);
      } catch {
        try {
          recorder = new MediaRecorder(combinedStream);
        } catch (err) {
          try {
            acquired.cleanup();
          } catch {}
          stopOwnedTracksSafely(sessionOwnedTracks, acquired.protectedTracks, {
            element: info.element,
            video: videoEl,
            enhancedAudioTracks,
          });
          notify(activeCtx, `初始化 MediaRecorder 失败：${err?.message || String(err)}`, "error", 3200);
          return false;
        }
      }
    }

    const settings = getSettingsFromCtx(activeCtx);
    const maxSeconds = clampRecordMaxSeconds(settings.recordMaxSeconds);
    const rawMaxBytes = Number(activeCtx?.recordMaxBytes);
    const maxBytes =
      Number.isFinite(rawMaxBytes) && rawMaxBytes > 0
        ? Math.round(rawMaxBytes)
        : RECORD_MAX_BYTES_DEFAULT;
    const webRid = getCurrentWebRid(activeCtx);

    const session = {
      ctx: activeCtx,
      recorder,
      ownedTracks: sessionOwnedTracks,
      protectedTracks: acquired.protectedTracks,
      sourceElement: info.element,
      sourceVideo: videoEl,
      enhancedAudioTracks,
      acquireCleanup: acquired.cleanup,
      acquireStrategy: acquired.strategy,
      chunks: [],
      totalBytes: 0,
      maxBytes,
      startedAt: Date.now(),
      elapsedSeconds: 0,
      maxSeconds,
      mimeType: recorder.mimeType || preferredMime || "video/webm",
      audioSource: plan.audioSource,
      warnNoAudio: plan.warnNoAudio,
      webRid,
      stopping: false,
      finalized: false,
      stopReason: "manual",
      tickTimer: null,
      maxTimer: null,
      stopFallbackTimer: null,
      endedWatchers: [],
    };

    recorder.ondataavailable = (e) => {
      if (e?.data && e.data.size > 0) {
        session.chunks.push(e.data);
        session.totalBytes += e.data.size;
        if (session.totalBytes >= session.maxBytes && !session.stopping) {
          stopRecording({ reason: "max-size" });
        }
      }
    };

    recorder.onerror = (e) => {
      const msg = e?.error?.message || e?.message || "编码器异常";
      notify(activeCtx, `录制过程出错：${msg}`, "error", 3200);
      session.stopReason = "error";
      finalizeSession(session);
    };

    recorder.onstop = () => {
      finalizeSession(session);
    };

    // 监听原始 srcObject 视频轨与录制视频轨的 ended 事件，流断时优雅收尾且绝不 stop 原始轨道
    const watchTargets = [];
    if (acquired.sourceVideoTrack) watchTargets.push(acquired.sourceVideoTrack);
    if (plan.videoTracks[0] && plan.videoTracks[0] !== acquired.sourceVideoTrack) {
      watchTargets.push(plan.videoTracks[0]);
    }
    for (const track of watchTargets) {
      if (track && typeof track.addEventListener === "function") {
        const handler = () => {
          if (recSession === session && !session.stopping) {
            stopRecording({ reason: "track-ended" });
          }
        };
        try {
          track.addEventListener("ended", handler, { once: true });
          session.endedWatchers.push({ track, handler });
        } catch {}
      }
    }

    recSession = session;

    try {
      recorder.start(1000);
    } catch (err) {
      recSession = null;
      cleanupSessionResources(session);
      notify(activeCtx, `启动录制失败：${err?.message || String(err)}`, "error", 3200);
      return false;
    }

    session.tickTimer = setInterval(() => {
      if (recSession !== session || session.stopping) return;
      session.elapsedSeconds = Math.min(
        session.maxSeconds,
        Math.floor((Date.now() - session.startedAt) / 1000)
      );
      mountOrUpdateBadge();
      emitState();
      if (session.elapsedSeconds >= session.maxSeconds) {
        stopRecording({ reason: "max-duration" });
      }
    }, 1000);

    session.maxTimer = setTimeout(() => {
      if (recSession === session && !session.stopping) {
        session.elapsedSeconds = session.maxSeconds;
        stopRecording({ reason: "max-duration" });
      }
    }, maxSeconds * 1000 + 250);

    mountOrUpdateBadge();
    emitState();

    if (plan.warnNoAudio) {
      notify(
        activeCtx,
        info.isCanvas
          ? "当前为 H.265 WASM 画布渲染，未检测到音频增强流，本次录制将仅包含画面（无声）"
          : "当前直播流未暴露独立音频轨，本次录制将仅包含画面（无声）",
        "warn",
        3800
      );
    } else if (plan.audioSource === "enhanced") {
      notify(
        activeCtx,
        `开始录制短视频（最长 ${maxSeconds} 秒，已联动音频增强流）`,
        "success",
        2400
      );
    } else {
      notify(activeCtx, `开始录制短视频（最长 ${maxSeconds} 秒）`, "success", 2200);
    }

    return true;
  }

  function stopRecording({ reason = "manual" } = {}) {
    const session = recSession;
    if (!session || session.stopping) return false;

    session.stopping = true;
    session.stopReason = reason;
    session.elapsedSeconds = Math.min(
      session.maxSeconds,
      Math.max(session.elapsedSeconds, Math.floor((Date.now() - session.startedAt) / 1000))
    );

    if (session.tickTimer) {
      clearInterval(session.tickTimer);
      session.tickTimer = null;
    }
    if (session.maxTimer) {
      clearTimeout(session.maxTimer);
      session.maxTimer = null;
    }

    removeBadge();

    const state = session.recorder?.state;
    if (state === "recording" || state === "paused") {
      try {
        session.recorder.requestData?.();
      } catch {}
      try {
        session.recorder.stop();
      } catch {
        finalizeSession(session);
        return true;
      }
      // 兜底防 onstop 失联导致音视频轨泄漏
      session.stopFallbackTimer = setTimeout(() => {
        finalizeSession(session);
      }, 2000);
    } else {
      finalizeSession(session);
    }

    return true;
  }

  function toggleRecording(callerCtx = null) {
    if (recSession && !recSession.stopping) {
      return stopRecording({ reason: "manual" });
    }
    return startRecording(callerCtx);
  }

  // 页面刷新/关闭时同步应急停录，防止 WebCodecs / MediaRecorder 轨道悬挂或污染重载管线
  const lifecycleTarget =
    ctx?.window && typeof ctx.window.addEventListener === "function"
      ? ctx.window
      : typeof window !== "undefined" && typeof window.addEventListener === "function"
        ? window
        : null;
  const onPageUnload = () => {
    abortRecordingForUnload();
  };
  if (lifecycleTarget) {
    try {
      lifecycleTarget.addEventListener("pagehide", onPageUnload);
      lifecycleTarget.addEventListener("beforeunload", onPageUnload);
    } catch {}
  }

  // 全屏切换时自动迁移角标宿主，避免原生全屏遮挡
  if (typeof ctx?.player?.onFullscreenChange === "function") {
    unsubFs = ctx.player.onFullscreenChange(
      () => {
        if (recSession) mountOrUpdateBadge();
      },
      { signal: ctx?.signal }
    );
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    unsubFs();
    if (lifecycleTarget && typeof lifecycleTarget.removeEventListener === "function") {
      try {
        lifecycleTarget.removeEventListener("pagehide", onPageUnload);
        lifecycleTarget.removeEventListener("beforeunload", onPageUnload);
      } catch {}
    }
    if (recSession && !recSession.stopping) {
      stopRecording({ reason: "route-change" });
    }
    removeBadge();
    if (typeof document !== "undefined" && document.head) {
      ctx?.styles?.removeStyle?.(document.head, STYLE_ID);
    }
    stateListeners.clear();
  }

  return {
    captureScreenshot,
    captureViaDisplayMediaManual,
    startRecording,
    stopRecording,
    toggleRecording,
    isRecording: () => !!(recSession && !recSession.stopping),
    getRecordingState,
    getSurfaceDiagnostics,
    subscribe,
    dispose,
  };
}
