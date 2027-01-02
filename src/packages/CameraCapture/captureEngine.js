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
  acquirePlayerAudio,
  acquirePlayerOutputTrack,
  acquireSafeRecordingTracks,
  buildCaptureFilename,
  clampRecordMaxSeconds,
  classifyPixelSample,
  computeDisplayCaptureCropRect,
  computeRecordingOptions,
  collectProtectedTracks,
  formatByteSize,
  formatDuration,
  getCaptureFormatSpec,
  getPlayerAudioOutput,
  isRecordingAudioTrack,
  measureTabLagMs,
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
    if (track.readyState === "ended") continue;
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
  let pendingTab = null;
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
        pendingTab: !!pendingTab,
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
    const output = !info.isCanvas && getPlayerAudioOutput(ctx.player, videoEl);
    return { ...info, hasEnhancedAudio, hasPlayerOutput: !!output, outputSilent: !!output?.silent };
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
  // 轨道 live 不代表有声音。短时旁路抽样，不连接扬声器，不改播放器音量或图节点。
  function checkAudioSignal(session, stream, outputNode) {
    if (!outputNode && typeof AudioContext !== "function") return;
    let audioCtx, analyser, timer;
    const close = () => {
      clearInterval(timer);
      session.stopAudioCheck = null;
      // 只断开本次检测支路，绝不关闭播放器的时钟或断开到扬声器的连接。
      if (outputNode) {
        if (analyser) {
          try { outputNode.disconnect(analyser); } catch {}
        }
      } else {
        try { audioCtx?.close().catch(() => {}); } catch {}
      }
    };
    try {
      // 已有播放器输出时直接测量同一时钟的信号，避免再建音频设备和回读录制流。
      audioCtx = outputNode ? outputNode.context : new AudioContext();
      const source = outputNode || audioCtx.createMediaStreamSource(stream);
      analyser = audioCtx.createAnalyser();
      source.connect(analyser);
      const samples = new Float32Array(analyser.fftSize);
      session.stopAudioCheck = close;
      let checks = 0;
      timer = setInterval(() => {
        if (audioCtx.state !== "running" || session.stopping) return close();
        analyser.getFloatTimeDomainData(samples);
        if (samples.some((x) => Math.abs(x) > 0.0001)) return close();
        if (++checks >= 30) {
          close();
          const hint = session.audioSource === "tab"
            ? "请检查所选标签页及播放器是否静音"
            : "若能听到直播，请停止后改用「标签页声音录制」";
          notify(session.ctx, `录制开头约 3 秒未检测到声音，可能是直播暂时安静。${hint}`, "warn", 5500);
        }
      }, 100);
    } catch {
      close();
    }
  }

  function cleanupSessionResources(session) {
    if (!session) return;
    session.stopAudioCheck?.();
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
    } else if (reason === "audio-ended") {
      notify(activeCtx, "录制音轨已结束，已停止并保存已录片段", "warn", 3200);
    } else if (reason === "error") {
      notify(activeCtx, "已尝试保存出错前的片段，文件可能不完整", "warn", 3200);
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
    pendingTab?.sync?.abort();
    pendingTab = null;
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

  // 只允许用户显式点击发起共享。用户选择的标签页可能包含直播以外的声音。
  async function startTabRecording(callerCtx = null) {
    const activeCtx = callerCtx || ctx;
    if (disposed || ctx?.signal?.aborted || recSession || pendingTab) return false;
    const devices = typeof navigator !== "undefined" && navigator.mediaDevices;
    if (!devices?.getDisplayMedia) {
      notify(activeCtx, "浏览器不支持标签页共享，请使用支持共享标签页音频的桌面浏览器", "warn");
      return false;
    }
    const surface = resolveSurfaceInfo(ctx.player?.getMediaSurface?.());
    if (!surface.ready) {
      notify(activeCtx, "请等待直播画面加载后再录制", "warn");
      return false;
    }
    if (!surface.isCanvas && getPlayerAudioOutput(ctx.player, surface.video)?.silent) {
      notify(activeCtx, "播放器已静音或音频尚未启动，请先打开直播声音再录制", "warn", 4000);
      return false;
    }
    const request = { webRid: getCurrentWebRid(ctx) };
    pendingTab = request;
    emitState();
    let stream;
    try {
      stream = await devices.getDisplayMedia({
        video: { displaySurface: "browser" },
        // 标签页是已经混好的节目声。禁用语音通话处理，避免额外缓冲和增益变化。
        // 仅给出偏好，不强制采样率或缓冲长度，也不改变本地播放。
        audio: {
          suppressLocalAudioPlayback: false,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
        },
        preferCurrentTab: true,
        selfBrowserSurface: "include",
        systemAudio: "exclude",
        surfaceSwitching: "exclude",
      });
      if (pendingTab !== request || disposed || ctx?.signal?.aborted) return false;
      if (request.webRid !== getCurrentWebRid(ctx) ||
          ctx.player?.getMediaSurface?.()?.element !== surface.element) {
        notify(activeCtx, "直播画面已切换，请重新选择标签页录制", "warn");
        return false;
      }
      const screen = stream.getVideoTracks()[0];
      if (screen?.getSettings?.()?.displaySurface !== "browser") {
        notify(activeCtx, "未确认共享的是浏览器标签页，已取消录制。请选择当前直播标签页", "warn", 4000);
        return false;
      }
      const audio = stream.getAudioTracks().find((t) => isRecordingAudioTrack(t) && !t.muted);
      if (!audio) {
        notify(activeCtx, "未获取到标签页声音，未开始录制。请勾选「共享标签页音频」并取消静音", "warn", 4500);
        return false;
      }
      // 浏览器要求同时申请画面。立即释放共享画面，只将声音混入原画。
      for (const track of stream.getTracks()) if (track !== audio) track.stop();
      if (!isRecordingAudioTrack(audio)) {
        notify(activeCtx, "浏览器已结束标签页声音共享，未开始录制", "warn");
        return false;
      }
      let delay = 0;
      const source = surface.video?.srcObject;
      if (!surface.isCanvas && !surface.video?.mediaKeys && !surface.video?.muted &&
          source?.getVideoTracks?.()[0]?.constructor?.name === "MediaStreamTrackGenerator" &&
          typeof MediaStreamTrackProcessor === "function" && typeof VideoFrame === "function") {
        // 只读预检。录制仍使用用户选中的标签页声音，绝不把参考轨混入文件。
        const probe = {
          protectedTracks: collectProtectedTracks({ video: surface.video, enhancedAudioTracks: [audio] }),
          ownedTracks: [],
          cleanup() {},
        };
        try {
          const output = getPlayerAudioOutput(ctx.player, surface.video);
          const reference = source.getAudioTracks?.().find(t => isRecordingAudioTrack(t) && !t.muted)
            || (output && !output.silent && acquirePlayerOutputTrack(output.node, probe));
          if (reference) {
            request.sync = new AbortController();
            notify(activeCtx, "正在测量标签页声音延迟，请保持直播播放", "info", 1600);
            delay = await measureTabLagMs(reference, audio, request.sync.signal);
          }
        } finally {
          probe.cleanup();
          stopOwnedTracksSafely(probe.ownedTracks, probe.protectedTracks);
        }
        if (pendingTab !== request || disposed || ctx?.signal?.aborted) return false;
        if (request.webRid !== getCurrentWebRid(ctx) || surface.video.srcObject !== source ||
            ctx.player?.getMediaSurface?.()?.element !== surface.element || !isRecordingAudioTrack(audio)) {
          notify(activeCtx, "直播画面或共享音轨已变化，请重新选择标签页录制", "warn");
          return false;
        }
      }
      if (!startRecording(activeCtx, audio, delay)) return false;
      stream = null; // 音轨所有权转交录制会话
      return true;
    } catch (err) {
      if (pendingTab === request) {
        notify(activeCtx, err?.name === "NotAllowedError"
          ? "已取消共享或浏览器未授权，未开始录制" : "无法获取标签页声音，未开始录制", "warn");
      }
      return false;
    } finally {
      if (stream) stopMediaStream(stream);
      if (pendingTab === request) pendingTab = null;
      if (!disposed) emitState();
    }
  }

  function startRecording(callerCtx = null, tabAudio = null, videoDelayMs = 0) {
    const activeCtx = callerCtx || ctx;
    if (disposed || ctx?.signal?.aborted) return false;
    if (pendingTab && !tabAudio) {
      notify(activeCtx, "请先完成或取消标签页共享", "info");
      return false;
    }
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
      videoDelayMs,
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

    let plan = planRecordingTracks({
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

    let alternate = tabAudio;
    let outputNode = null;
    if (!alternate && (!plan.hasAudio || plan.audioTracks[0].muted)) {
      const output = !info.isCanvas && getPlayerAudioOutput(ctx.player, videoEl);
      if (output?.silent) {
        try { acquired.cleanup(); } catch {}
        stopOwnedTracksSafely(acquired.ownedTracks, acquired.protectedTracks, {
          element: info.element, video: videoEl, enhancedAudioTracks,
        });
        notify(activeCtx, "播放器已静音或音频尚未启动，请先打开直播声音再录制", "warn", 4000);
        return false;
      }
      if (output) {
        alternate = acquirePlayerOutputTrack(output.node, acquired);
        if (alternate) outputNode = output.node;
      } else {
        const container = ctx.player?.getPlayerContainer?.();
        if (container?.contains?.(info.element)) alternate = acquirePlayerAudio(container, acquired);
      }
    }
    if (alternate) {
      if (tabAudio) acquired.ownedTracks.push(tabAudio);
      plan = {
        ...plan,
        audioSource: tabAudio ? "tab" : outputNode ? "web-audio" : "player",
        audioTracks: [alternate],
        tracks: [...plan.videoTracks, alternate],
        hasAudio: true,
        warnNoAudio: false,
      };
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

    const preferredMime = selectRecordingMimeType(
      typeof MediaRecorder.isTypeSupported === "function"
        ? (m) => MediaRecorder.isTypeSupported(m)
        : null,
      {
        hasAudio: plan.hasAudio,
        // 实时 WebCodecs 录制优先较轻的 VP8，避免高分辨率 VP9 软件编码积压。
        preferVp8: acquired.strategy === "canvas-sampled",
      }
    );
    const recorderOpts = computeRecordingOptions({
      mimeType: preferredMime,
      width: info.width,
      height: info.height,
      fps: acquired.fps || targetFps,
      hasAudio: plan.hasAudio,
    });

    let recorder, combinedStream;
    try {
      combinedStream = new MediaStream(plan.tracks);
      try {
        recorder = new MediaRecorder(combinedStream, recorderOpts);
      } catch {
        try {
          recorder = new MediaRecorder(combinedStream, { mimeType: preferredMime });
        } catch {
          recorder = new MediaRecorder(combinedStream);
        }
      }
    } catch (err) {
      try { acquired.cleanup(); } catch {}
      stopOwnedTracksSafely(sessionOwnedTracks, acquired.protectedTracks, {
        element: info.element, video: videoEl, enhancedAudioTracks,
      });
      notify(activeCtx, `初始化 MediaRecorder 失败：${err?.message || String(err)}`, "error", 3200);
      return false;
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
      if (session.finalized) return;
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
      if (recSession === session && !session.stopping) stopRecording({ reason: "error" });
    };

    recorder.onstop = () => {
      finalizeSession(session);
    };

    // 监听原始视频与录制轨道，结束共享、断流时保存已录片段。
    const watchTargets = [];
    if (acquired.sourceVideoTrack) watchTargets.push(acquired.sourceVideoTrack);
    if (plan.videoTracks[0] && plan.videoTracks[0] !== acquired.sourceVideoTrack) {
      watchTargets.push(plan.videoTracks[0]);
    }
    watchTargets.push(...plan.audioTracks);
    for (const track of watchTargets) {
      if (track && typeof track.addEventListener === "function") {
        const handler = () => {
          if (recSession === session && !session.stopping) {
            stopRecording({ reason: track.kind === "audio" ? "audio-ended" : "track-ended" });
          }
        };
        try {
          track.addEventListener("ended", handler, { once: true });
          session.endedWatchers.push({ track, handler });
        } catch {}
      }
    }

    pendingTab = null;
    recSession = session;

    try {
      recorder.start(1000);
    } catch (err) {
      recSession = null;
      cleanupSessionResources(session);
      notify(activeCtx, `启动录制失败：${err?.message || String(err)}`, "error", 3200);
      return false;
    }

    if (plan.hasAudio) checkAudioSignal(session, combinedStream, outputNode);
    session.tickTimer = setInterval(() => {
      if (recSession !== session || session.stopping) return;
      if (outputNode && getPlayerAudioOutput(ctx.player, videoEl)?.node !== outputNode) {
        stopRecording({ reason: "audio-ended" });
        return;
      }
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
      const source = info.isCanvas ? "画布" : info.element.srcObject?.getTracks ? "播放器媒体流" : "视频捕获流";
      const hint = typeof navigator !== "undefined" && navigator.mediaDevices?.getDisplayMedia
        ? "若能听到声音，请停止后在「截图与短视频录制」中选择「标签页声音录制」"
        : "当前浏览器不支持标签页声音录制，请换用支持共享标签页音频的浏览器";
      notify(activeCtx, `${source}没有可用音轨，本次仅录画面。${hint}`, "warn", 6000);
    } else if (plan.audioSource === "tab") {
      notify(activeCtx, "开始录制直播画面和所选标签页的全部声音", "info", 3200);
    } else if (plan.audioSource === "web-audio") {
      notify(activeCtx, "已接入播放器声音，录制期间请保持直播声音开启", "info", 3500);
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
    if (pendingTab) {
      pendingTab?.sync?.abort();
      pendingTab = null;
      emitState();
      return true;
    }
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
      if (session.finalized) return true;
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
    pendingTab?.sync?.abort();
    pendingTab = null;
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
    startTabRecording,
    stopRecording,
    toggleRecording,
    isRecording: () => !!(recSession && !recSession.stopping),
    getRecordingState,
    getSurfaceDiagnostics,
    subscribe,
    dispose,
  };
}
