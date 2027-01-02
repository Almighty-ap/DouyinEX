import test from "node:test";
import assert from "node:assert/strict";
import { build as esbuild } from "esbuild";
import {
  CAPTURE_FORMATS,
  PREFERRED_RECORD_MIME_TYPES,
  RECORD_DEFAULT_SECONDS,
  RECORD_MAX_BYTES_DEFAULT,
  RECORD_MAX_SECONDS,
  RECORD_MIN_SECONDS,
  RECORD_VIDEO_BITRATE_TIERS,
  SURFACE_MODE_LABELS,
  acquireSafeRecordingTracks,
  buildCaptureFilename,
  clampRecordMaxSeconds,
  classifyPixelSample,
  collectProtectedTrackIds,
  collectProtectedTracks,
  computeDisplayCaptureCropRect,
  computeRecordingOptions,
  estimateTabLagMs,
  createOffscreenVideoCanvasCapture,
  formatByteSize,
  formatCaptureTimestamp,
  formatDuration,
  formatSurfaceModeLabel,
  getCaptureFormatSpec,
  isPixelSampleBlank,
  isProtectedTrack,
  normalizeCaptureFormat,
  planRecordingTracks,
  resolveSurfaceInfo,
  resolveTargetRecordingFps,
  sanitizeFilenamePart,
  selectOwnedStoppableTracks,
  selectRecordingMimeType,
  stopOwnedTracksSafely,
} from "../src/lib/capture.js";

test("formatCaptureTimestamp 输出本地 YYYYMMDD_HHmmss 格式", () => {
  const d = new Date(2026, 0, 5, 9, 4, 7); // 2026-01-05 09:04:07
  assert.equal(formatCaptureTimestamp(d), "20260105_090407");

  const d2 = new Date(2026, 11, 31, 23, 59, 59);
  assert.equal(formatCaptureTimestamp(d2), "20261231_235959");

  // 非法日期不抛异常并回退当前时间
  assert.match(formatCaptureTimestamp("not-a-date"), /^\d{8}_\d{6}$/);
});

test("sanitizeFilenamePart 清洗 Windows 非法字符、控制字符、尾随点号、保留设备名与安全截断", () => {
  assert.equal(sanitizeFilenamePart('room<>:"/\\|?*123'), "room_123");
  assert.equal(sanitizeFilenamePart("  ..hello\x00\x1f world...  "), "hello_world");
  assert.equal(sanitizeFilenamePart("CON"), "_CON");
  assert.equal(sanitizeFilenamePart("nul"), "_nul");
  assert.equal(sanitizeFilenamePart("LPT9"), "_LPT9");
  assert.equal(sanitizeFilenamePart("???***", { fallback: "live" }), "live");

  // Unicode 码点安全截断（不拆断 emoji 代理对）
  const emojiTitle = "🎮直播间🎉".repeat(10);
  const truncated = sanitizeFilenamePart(emojiTitle, { maxLength: 8 });
  assert.equal(Array.from(truncated).length, 8);
  assert.equal(truncated, "🎮直播间🎉🎮直播");
});

test("buildCaptureFilename 构造标准 DouyinEX_<webRid>_<YYYYMMDD_HHmmss>.<ext> 并支持标题截断", () => {
  const date = new Date(2026, 5, 18, 14, 30, 5);
  assert.equal(
    buildCaptureFilename({ webRid: "80017709309", ext: "png", date }),
    "DouyinEX_80017709309_20260618_143005.png"
  );

  // webRid 含非法字符与超长时清洗并截断（截断后尾随下划线自动剔除，不产生双下划线）
  const dirtyRid = "rid:123/456*789_" + "a".repeat(50);
  const name1 = buildCaptureFilename({ webRid: dirtyRid, ext: ".WebP", date, maxWebRidLength: 16 });
  assert.equal(name1, "DouyinEX_rid_123_456_789_20260618_143005.webp");

  // 空 webRid 回退 live
  assert.equal(
    buildCaptureFilename({ webRid: "", ext: "webm", date }),
    "DouyinEX_live_20260618_143005.webm"
  );

  // 可选房间标题自动清洗与截断（"今晚_打游戏_巅峰赛" 恰好 10 字符）
  const nameWithTitle = buildCaptureFilename({
    webRid: "123456",
    roomTitle: '今晚<打游戏>:"巅峰赛" | 超长标题测试1234567890',
    ext: "jpg",
    date,
    maxTitleLength: 10,
  });
  assert.equal(nameWithTitle, "DouyinEX_123456_今晚_打游戏_巅峰赛_20260618_143005.jpg");
});

test("normalizeCaptureFormat & getCaptureFormatSpec 正确归一化格式与回退 png", () => {
  assert.equal(normalizeCaptureFormat("PNG"), "png");
  assert.equal(normalizeCaptureFormat("jpeg"), "jpeg");
  assert.equal(normalizeCaptureFormat("JPG"), "jpeg");
  assert.equal(normalizeCaptureFormat("webp"), "webp");
  assert.equal(normalizeCaptureFormat("gif"), "png");
  assert.equal(normalizeCaptureFormat(null), "png");

  assert.equal(getCaptureFormatSpec("jpeg").mime, "image/jpeg");
  assert.equal(getCaptureFormatSpec("jpeg").ext, "jpg");
  assert.equal(getCaptureFormatSpec("webp").mime, "image/webp");
  assert.equal(getCaptureFormatSpec("invalid"), CAPTURE_FORMATS.png);
});

test("clampRecordMaxSeconds 严格钳位在 [10, 300] 秒防止 OOM", () => {
  assert.equal(RECORD_MIN_SECONDS, 10);
  assert.equal(RECORD_MAX_SECONDS, 300);
  assert.equal(RECORD_DEFAULT_SECONDS, 60);

  assert.equal(clampRecordMaxSeconds(undefined), 60);
  assert.equal(clampRecordMaxSeconds(null), 60);
  assert.equal(clampRecordMaxSeconds(""), 60);
  assert.equal(clampRecordMaxSeconds(NaN), 60);
  assert.equal(clampRecordMaxSeconds(Infinity), 60);

  assert.equal(clampRecordMaxSeconds(0), 10);
  assert.equal(clampRecordMaxSeconds(-50), 10);
  assert.equal(clampRecordMaxSeconds(9), 10);
  assert.equal(clampRecordMaxSeconds(10), 10);
  assert.equal(clampRecordMaxSeconds(60.4), 60);
  assert.equal(clampRecordMaxSeconds(60.6), 61);
  assert.equal(clampRecordMaxSeconds(300), 300);
  assert.equal(clampRecordMaxSeconds(301), 300);
  assert.equal(clampRecordMaxSeconds(99999), 300);
});

test("formatDuration 与 formatByteSize 格式化正确", () => {
  assert.equal(formatDuration(0), "00:00");
  assert.equal(formatDuration(9), "00:09");
  assert.equal(formatDuration(65), "01:05");
  assert.equal(formatDuration(300), "05:00");
  assert.equal(formatDuration(-5), "00:00");

  assert.equal(formatByteSize(0), "0 B");
  assert.equal(formatByteSize(512), "512 B");
  assert.equal(formatByteSize(2048), "2.0 KB");
  assert.equal(formatByteSize(3.5 * 1024 * 1024), "3.5 MB");
});

test("selectRecordingMimeType 按 vp9,opus → vp8,opus → video/webm 优先级选择", () => {
  assert.deepEqual(PREFERRED_RECORD_MIME_TYPES, [
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ]);

  // 全部支持时选 vp9,opus
  assert.equal(
    selectRecordingMimeType(() => true),
    "video/webm;codecs=vp9,opus"
  );

  // 仅支持 vp8,opus 与 video/webm
  const onlyVp8 = new Set(["video/webm;codecs=vp8,opus", "video/webm"]);
  assert.equal(
    selectRecordingMimeType((m) => onlyVp8.has(m)),
    "video/webm;codecs=vp8,opus"
  );

  // 仅支持通用 video/webm
  assert.equal(
    selectRecordingMimeType((m) => m === "video/webm"),
    "video/webm"
  );

  // 纯画面无音轨模式优先选择无 opus 编解码参数
  const videoOnlySupported = new Set(["video/webm;codecs=vp9", "video/webm;codecs=vp9,opus"]);
  assert.equal(
    selectRecordingMimeType((m) => videoOnlySupported.has(m), { hasAudio: false }),
    "video/webm;codecs=vp9"
  );

  // 全不支持或无检测函数返回空字符串
  assert.equal(selectRecordingMimeType(() => false), "");
  assert.equal(selectRecordingMimeType(null), "");
});

test("computeDisplayCaptureCropRect 精准映射 HiDPI 视口坐标并严格钳位至帧边界", () => {
  // 1. 标准 2x HiDPI 视口内正常裁剪
  const normal = computeDisplayCaptureCropRect(
    { left: 100, top: 50, width: 800, height: 450 },
    { width: 1280, height: 720 },
    { width: 2560, height: 1440 }
  );
  assert.deepEqual(normal, {
    x: 200,
    y: 100,
    width: 1600,
    height: 900,
    scaleX: 2,
    scaleY: 2,
    clamped: false,
    fallbackFullFrame: false,
  });

  // 2. 部分越出视口左上与右下边界时钳位至 [0, frame]
  const overflow = computeDisplayCaptureCropRect(
    { left: -50, top: -20, width: 1400, height: 800 },
    { width: 1280, height: 720 },
    { width: 1280, height: 720 }
  );
  assert.deepEqual(overflow, {
    x: 0,
    y: 0,
    width: 1280,
    height: 720,
    scaleX: 1,
    scaleY: 1,
    clamped: true,
    fallbackFullFrame: false,
  });

  // 3. 元素完全处于视口外时安全回退全帧
  const offscreen = computeDisplayCaptureCropRect(
    { left: 2000, top: 1000, width: 400, height: 300 },
    { width: 1280, height: 720 },
    { width: 1920, height: 1080 }
  );
  assert.equal(offscreen.x, 0);
  assert.equal(offscreen.y, 0);
  assert.equal(offscreen.width, 1920);
  assert.equal(offscreen.height, 1080);
  assert.equal(offscreen.fallbackFullFrame, true);

  // 4. 捕获帧尺寸无效返回 null
  assert.equal(
    computeDisplayCaptureCropRect(
      { left: 0, top: 0, width: 100, height: 100 },
      { width: 1280, height: 720 },
      { width: 0, height: 0 }
    ),
    null
  );

  // 5. 视口未知时按 devicePixelRatio 映射并钳位
  const dprFallback = computeDisplayCaptureCropRect(
    { left: 10, top: 20, width: 500, height: 300 },
    { width: 0, height: 0 },
    { width: 1920, height: 1080 },
    { devicePixelRatio: 1.5 }
  );
  assert.equal(dprFallback.x, 15);
  assert.equal(dprFallback.y, 30);
  assert.equal(dprFallback.width, 750);
  assert.equal(dprFallback.height, 450);
});

test("planRecordingTracks 正确合并视频轨与 F031 AudioBoost 增强音频轨并判定 WASM 无声告警", () => {
  const vLive = { id: "v1", kind: "video", readyState: "live" };
  const aSurface = { id: "a-surf", kind: "audio", readyState: "live" };
  const aEnhanced = { id: "a-boost", kind: "audio", readyState: "live" };
  const aEnded = { id: "a-dead", kind: "audio", readyState: "ended" };
  const vEnded = { id: "v-dead", kind: "video", readyState: "ended" };

  // 1. AudioBoost 启用时：优先使用增强音频轨，避免录出静音或双重回声
  const boosted = planRecordingTracks({
    surfaceMode: "video",
    surfaceTracks: [vLive, aSurface],
    enhancedAudioTracks: [aEnhanced],
  });
  assert.equal(boosted.ok, true);
  assert.equal(boosted.audioSource, "enhanced");
  assert.equal(boosted.hasAudio, true);
  assert.equal(boosted.warnNoAudio, false);
  assert.deepEqual(boosted.tracks, [vLive, aEnhanced]);

  // 2. Web Audio 接管导致 video.captureStream() 无原生音轨时，仍可合并增强音频轨
  const boostedSilentSurface = planRecordingTracks({
    surfaceMode: "video",
    surfaceTracks: [vLive],
    enhancedAudioTracks: [aEnhanced],
  });
  assert.equal(boostedSilentSurface.ok, true);
  assert.equal(boostedSilentSurface.audioSource, "enhanced");
  assert.deepEqual(boostedSilentSurface.tracks, [vLive, aEnhanced]);

  // 3. 未启用增强音频（或增强轨已 ended）时回退原生音轨
  const nativeAudio = planRecordingTracks({
    surfaceMode: "video",
    surfaceTracks: [vLive, aSurface],
    enhancedAudioTracks: [aEnded],
  });
  assert.equal(nativeAudio.ok, true);
  assert.equal(nativeAudio.audioSource, "surface");
  assert.deepEqual(nativeAudio.tracks, [vLive, aSurface]);

  // 4. H.265 WASM 画布无增强音频流时明确告警 warnNoAudio=true（兼容 "canvas" 与 "wasm-canvas"）
  for (const mode of ["canvas", "wasm-canvas"]) {
    const wasmNoAudio = planRecordingTracks({
      surfaceMode: mode,
      surfaceTracks: [vLive],
      enhancedAudioTracks: [],
    });
    assert.equal(wasmNoAudio.ok, true);
    assert.equal(wasmNoAudio.hasAudio, false);
    assert.equal(wasmNoAudio.audioSource, "none");
    assert.equal(wasmNoAudio.warnNoAudio, true);
    assert.deepEqual(wasmNoAudio.tracks, [vLive]);
  }

  // 5. H.265 WASM 画布但具备增强音频流时，合并音轨且不误报无声告警
  const wasmWithAudio = planRecordingTracks({
    surfaceMode: "wasm-canvas",
    surfaceTracks: [vLive],
    enhancedAudioTracks: [aEnhanced],
  });
  assert.equal(wasmWithAudio.ok, true);
  assert.equal(wasmWithAudio.hasAudio, true);
  assert.equal(wasmWithAudio.audioSource, "enhanced");
  assert.equal(wasmWithAudio.warnNoAudio, false);
  assert.deepEqual(wasmWithAudio.tracks, [vLive, aEnhanced]);

  // 5b. 非画布（video / mediastream）无任何可用音轨时同样明确告警 warnNoAudio=true
  for (const mode of ["video", "mediastream"]) {
    const videoNoAudio = planRecordingTracks({
      surfaceMode: mode,
      surfaceTracks: [vLive],
      enhancedAudioTracks: [],
    });
    assert.equal(videoNoAudio.ok, true);
    assert.equal(videoNoAudio.isCanvas, false);
    assert.equal(videoNoAudio.hasAudio, false);
    assert.equal(videoNoAudio.audioSource, "none");
    assert.equal(videoNoAudio.warnNoAudio, true);
    assert.deepEqual(videoNoAudio.tracks, [vLive]);
  }

  // 6. 无活跃视频轨时返回失败
  const noVideo = planRecordingTracks({
    surfaceMode: "video",
    surfaceTracks: [vEnded, aSurface],
    enhancedAudioTracks: [aEnhanced],
  });
  assert.equal(noVideo.ok, false);
  assert.equal(noVideo.reason, "no-video-track");
  assert.deepEqual(noVideo.tracks, []);
});

test("resolveSurfaceInfo 兼容 MSE <video> 与 H.265 WASM <canvas> 原画分辨率探测", () => {
  const videoEl = { tagName: "VIDEO", videoWidth: 1920, videoHeight: 1080 };
  const videoInfo = resolveSurfaceInfo({ element: videoEl, mode: "video", video: videoEl });
  assert.equal(videoInfo.isCanvas, false);
  assert.equal(videoInfo.renderMode, "video");
  assert.equal(videoInfo.width, 1920);
  assert.equal(videoInfo.height, 1080);
  assert.equal(videoInfo.ready, true);

  const canvasEl = { tagName: "CANVAS", width: 2560, height: 1440 };
  const canvasInfo = resolveSurfaceInfo({ element: canvasEl, mode: "canvas", canvas: canvasEl });
  assert.equal(canvasInfo.isCanvas, true);
  assert.equal(canvasInfo.renderMode, "wasm-canvas");
  assert.equal(canvasInfo.width, 2560);
  assert.equal(canvasInfo.height, 1440);
  assert.equal(canvasInfo.ready, true);

  const unready = resolveSurfaceInfo({ element: { tagName: "VIDEO", videoWidth: 0, videoHeight: 0 }, mode: "video" });
  assert.equal(unready.ready, false);

  const empty = resolveSurfaceInfo(null);
  assert.equal(empty.ready, false);
  assert.equal(empty.mode, "none");
  assert.equal(empty.streamMode, "unknown");
  assert.equal(empty.surfaceLabel, SURFACE_MODE_LABELS.unknown);
});

test("resolveSurfaceInfo & formatSurfaceModeLabel 准确区分 WebCodecs MediaStream / MSE / WASM 软解画布标签", () => {
  // 1. 显式 streamMode === "mediastream"
  const msVideo = {
    tagName: "VIDEO",
    videoWidth: 1920,
    videoHeight: 1080,
    srcObject: { id: "ms-stream" },
  };
  const msInfo = resolveSurfaceInfo({
    element: msVideo,
    mode: "video",
    streamMode: "mediastream",
    video: msVideo,
  });
  assert.equal(msInfo.streamMode, "mediastream");
  assert.equal(msInfo.surfaceLabel, "WebCodecs 实时流 (MediaStream)");
  assert.equal(formatSurfaceModeLabel(msInfo), "WebCodecs 实时流 (MediaStream)");

  // 2. 即使调用方未传 streamMode，仅凭 video.srcObject 也能准确标注为 WebCodecs 实时流而非误标为 MSE 视频
  const msAuto = resolveSurfaceInfo({ element: msVideo, mode: "video", video: msVideo });
  assert.equal(msAuto.streamMode, "mediastream");
  assert.equal(msAuto.surfaceLabel, "WebCodecs 实时流 (MediaStream)");

  // 3. MSE 视频
  const mseVideo = {
    tagName: "VIDEO",
    videoWidth: 1920,
    videoHeight: 1080,
    src: "blob:https://live.douyin.com/123",
    srcObject: null,
  };
  const mseInfo = resolveSurfaceInfo({
    element: mseVideo,
    mode: "video",
    streamMode: "mse",
    video: mseVideo,
  });
  assert.equal(mseInfo.streamMode, "mse");
  assert.equal(mseInfo.surfaceLabel, "MSE 视频");

  // 4. WASM 软解画布
  const wasmCanvas = { tagName: "CANVAS", width: 1920, height: 1080 };
  const wasmInfo = resolveSurfaceInfo({
    element: wasmCanvas,
    mode: "canvas",
    streamMode: "wasm-canvas",
    canvas: wasmCanvas,
  });
  assert.equal(wasmInfo.streamMode, "wasm-canvas");
  assert.equal(wasmInfo.surfaceLabel, "WASM 软解画布");

  // 直接字符串查询
  assert.equal(formatSurfaceModeLabel("mediastream"), "WebCodecs 实时流 (MediaStream)");
  assert.equal(formatSurfaceModeLabel("mse"), "MSE 视频");
  assert.equal(formatSurfaceModeLabel("wasm-canvas"), "WASM 软解画布");
});

test("isPixelSampleBlank 正确区分全透明/纯黑空 WebGL 缓冲与正常画面", () => {
  assert.equal(isPixelSampleBlank(new Uint8ClampedArray(16)), true); // 全 0 透明
  assert.equal(
    isPixelSampleBlank(new Uint8ClampedArray([0, 0, 0, 255, 1, 0, 2, 255])),
    true
  ); // 纯黑清屏
  assert.equal(
    isPixelSampleBlank(new Uint8ClampedArray([0, 0, 0, 255]), { treatOpaqueBlackAsBlank: false }),
    false
  );
  assert.equal(
    isPixelSampleBlank(new Uint8ClampedArray([0, 0, 0, 0, 42, 100, 210, 255])),
    false
  ); // 含有效画面像素
  assert.equal(isPixelSampleBlank(null), true);
});

// ==================== WebCodecs srcObject 安全克隆、守卫与卸载清理测试 ====================

function makeMockTrack(id, kind = "video", { cloneMode = "normal" } = {}) {
  let cloneSeq = 0;
  const listeners = new Map();
  const track = {
    id,
    kind,
    readyState: "live",
    stopCalls: 0,
    cloneCalls: 0,
    stop() {
      this.stopCalls += 1;
      this.readyState = "ended";
    },
    clone() {
      this.cloneCalls += 1;
      if (cloneMode === "throw") {
        throw new Error("clone unsupported");
      }
      if (cloneMode === "same-ref") {
        return this;
      }
      if (cloneMode === "same-id") {
        return makeMockTrack(this.id, this.kind, { cloneMode: "throw" });
      }
      cloneSeq += 1;
      return makeMockTrack(`${this.id}-clone-${cloneSeq}`, this.kind);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    _emit(type) {
      const fns = [...(listeners.get(type) || [])];
      for (const fn of fns) fn();
    },
    _listenerCount(type) {
      return listeners.get(type)?.size || 0;
    },
  };
  return track;
}

function makeMockStream(tracks) {
  return {
    getTracks: () => [...tracks],
    getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
    getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
  };
}

function makeMockCanvasFactory({ withCapture = true } = {}) {
  const created = [];
  const factory = () => {
    const drawCalls = [];
    const canvasTrack = makeMockTrack(`canvas-v-${created.length + 1}`, "video");
    const canvas = {
      width: 0,
      height: 0,
      drawCalls,
      canvasTrack,
      getContext(type) {
        if (type !== "2d") return null;
        return {
          drawImage(...args) {
            drawCalls.push(args);
          },
        };
      },
      ...(withCapture
        ? {
            captureStream(fps) {
              canvas.capturedFps = fps;
              return makeMockStream([canvasTrack]);
            },
          }
        : {}),
    };
    created.push(canvas);
    return canvas;
  };
  return { factory, created };
}

test("acquireSafeRecordingTracks 对 WebCodecs video.srcObject 强制 clone 而不调用 video.captureStream()", () => {
  const origVideo = makeMockTrack("gen-video-1", "video");
  const origAudio = makeMockTrack("gen-audio-1", "audio");
  const boostAudio = makeMockTrack("boost-audio-1", "audio");

  let captureStreamCalled = false;
  const videoEl = {
    tagName: "VIDEO",
    videoWidth: 1920,
    videoHeight: 1080,
    srcObject: makeMockStream([origVideo, origAudio]),
    captureStream() {
      captureStreamCalled = true;
      throw new Error("MUST NOT call video.captureStream() when video.srcObject has live tracks");
    },
  };

  const res = acquireSafeRecordingTracks({
    element: videoEl,
    video: videoEl,
    isCanvas: false,
    enhancedAudioTracks: [boostAudio],
  });

  assert.equal(res.ok, true);
  assert.equal(res.strategy, "srcObject-clone");
  assert.equal(captureStreamCalled, false);
  assert.equal(origVideo.cloneCalls, 1);
  assert.equal(origAudio.cloneCalls, 1);
  assert.equal(res.sourceVideoTrack, origVideo);

  // 克隆出的轨道必须与原始轨道不同引用且不同 ID
  const clonedVideo = res.surfaceTracks.find((t) => t.kind === "video");
  const clonedAudio = res.surfaceTracks.find((t) => t.kind === "audio");
  assert.ok(clonedVideo && clonedVideo !== origVideo && clonedVideo.id !== origVideo.id);
  assert.ok(clonedAudio && clonedAudio !== origAudio && clonedAudio.id !== origAudio.id);

  // ownedTracks 仅包含克隆轨道，绝不含原始 srcObject 轨或 AudioBoost 轨
  assert.deepEqual(res.ownedTracks, [clonedVideo, clonedAudio]);
  assert.equal(isProtectedTrack(origVideo, res.protectedTracks), true);
  assert.equal(isProtectedTrack(origAudio, res.protectedTracks), true);
  assert.equal(isProtectedTrack(boostAudio, res.protectedTracks), true);
  assert.equal(isProtectedTrack(clonedVideo, res.protectedTracks), false);

  // 停止 ownedTracks 后：仅克隆轨 ended，原始 WebCodecs 轨与 AudioBoost 轨完好无损
  const stopRes = stopOwnedTracksSafely(
    [...res.ownedTracks, origVideo, origAudio, boostAudio],
    res.protectedTracks
  );
  assert.equal(stopRes.stopped, 2);
  assert.equal(stopRes.skipped, 3);
  assert.equal(clonedVideo.readyState, "ended");
  assert.equal(clonedAudio.readyState, "ended");
  assert.equal(origVideo.readyState, "live");
  assert.equal(origVideo.stopCalls, 0);
  assert.equal(origAudio.readyState, "live");
  assert.equal(origAudio.stopCalls, 0);
  assert.equal(boostAudio.readyState, "live");
  assert.equal(boostAudio.stopCalls, 0);
});

test("acquireSafeRecordingTracks 在 video.srcObject 仅含视频轨时与 AudioBoost 增强音轨安全合并", () => {
  const origVideo = makeMockTrack("gen-video-only", "video");
  const boostAudio = makeMockTrack("boost-audio-shared", "audio");

  const videoEl = {
    tagName: "VIDEO",
    videoWidth: 1280,
    videoHeight: 720,
    srcObject: makeMockStream([origVideo]),
    captureStream() {
      throw new Error("should not call captureStream");
    },
  };

  const res = acquireSafeRecordingTracks({
    element: videoEl,
    video: videoEl,
    isCanvas: false,
    enhancedAudioTracks: [boostAudio],
  });
  assert.equal(res.ok, true);
  assert.equal(res.strategy, "srcObject-clone");
  assert.equal(res.ownedTracks.length, 1);

  const plan = planRecordingTracks({
    surfaceMode: "video",
    surfaceTracks: res.surfaceTracks,
    enhancedAudioTracks: [boostAudio],
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.hasAudio, true);
  assert.equal(plan.audioSource, "enhanced");
  assert.equal(plan.tracks.length, 2);
  assert.notEqual(plan.videoTracks[0].id, origVideo.id);
  assert.equal(plan.audioTracks[0], boostAudio);

  // 停录只停克隆视频轨，不动 origVideo 和 boostAudio
  stopOwnedTracksSafely(res.ownedTracks, res.protectedTracks);
  assert.equal(origVideo.stopCalls, 0);
  assert.equal(boostAudio.stopCalls, 0);
  assert.equal(res.ownedTracks[0].stopCalls, 1);
});

test("acquireSafeRecordingTracks 当 srcObject.clone() 抛错或返回同 ID 别名时回退离屏画布并正确清理循环", () => {
  // 场景 A：clone() 抛错 -> 走 requestVideoFrameCallback 离屏画布绘制循环
  const origThrow = makeMockTrack("gen-throw", "video", { cloneMode: "throw" });
  const rvfcCallbacks = new Map();
  let nextRvfcId = 1;
  const cancelledRvfcIds = [];

  const videoThrow = {
    tagName: "VIDEO",
    videoWidth: 1280,
    videoHeight: 720,
    srcObject: makeMockStream([origThrow]),
    captureStream() {
      throw new Error("MUST NOT call captureStream on srcObject video");
    },
    requestVideoFrameCallback(cb) {
      const id = nextRvfcId++;
      rvfcCallbacks.set(id, cb);
      return id;
    },
    cancelVideoFrameCallback(id) {
      cancelledRvfcIds.push(id);
      rvfcCallbacks.delete(id);
    },
  };

  const { factory: factoryA, created: createdA } = makeMockCanvasFactory();
  const resA = acquireSafeRecordingTracks({
    element: videoThrow,
    video: videoThrow,
    isCanvas: false,
    fps: 30,
    createCanvas: factoryA,
  });

  assert.equal(resA.ok, true);
  assert.equal(resA.strategy, "canvas-fallback");
  assert.equal(createdA.length, 1);
  assert.equal(createdA[0].width, 1280);
  assert.equal(createdA[0].height, 720);
  assert.equal(createdA[0].capturedFps, 30);
  assert.equal(createdA[0].drawCalls.length, 1); // 首帧已绘制

  // 触发一帧 rVFC
  const firstCb = [...rvfcCallbacks.values()][0];
  firstCb();
  assert.equal(createdA[0].drawCalls.length, 2);

  // 清理循环并安全停轨：取消 rVFC、停止 canvas 轨、绝不停止 origThrow
  resA.cleanup();
  assert.ok(cancelledRvfcIds.length >= 1);
  stopOwnedTracksSafely(resA.ownedTracks, resA.protectedTracks);
  assert.equal(createdA[0].canvasTrack.stopCalls, 1);
  assert.equal(origThrow.stopCalls, 0);
  assert.equal(origThrow.readyState, "live");

  // 场景 B：clone() 返回同 ID 别名 -> 拒绝别名，走 setInterval(33ms) 离屏画布兜底
  const origAlias = makeMockTrack("gen-alias", "video", { cloneMode: "same-id" });
  const timers = [];
  const clearedTimers = [];
  const videoAlias = {
    tagName: "VIDEO",
    videoWidth: 640,
    videoHeight: 360,
    srcObject: makeMockStream([origAlias]),
  };
  const { factory: factoryB, created: createdB } = makeMockCanvasFactory();
  const resB = acquireSafeRecordingTracks({
    element: videoAlias,
    video: videoAlias,
    isCanvas: false,
    fps: 30,
    createCanvas: factoryB,
    setIntervalFn(fn, ms) {
      const handle = { id: timers.length + 1, fn, ms };
      timers.push(handle);
      return handle;
    },
    clearIntervalFn(handle) {
      clearedTimers.push(handle);
    },
  });

  assert.equal(resB.ok, true);
  assert.equal(resB.strategy, "canvas-fallback");
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 33);
  timers[0].fn();
  assert.equal(createdB[0].drawCalls.length, 2);
  resB.cleanup();
  assert.deepEqual(clearedTimers, [timers[0]]);
  stopOwnedTracksSafely(resB.ownedTracks, resB.protectedTracks);
  assert.equal(origAlias.stopCalls, 0);
  assert.equal(createdB[0].canvasTrack.stopCalls, 1);

  // 场景 C：clone() 失败且无法创建离屏画布 -> 降级为只读未拥有模式，ownedTracks 为空，绝不 stop 原轨
  const origNoCanvas = makeMockTrack("gen-nocanvas", "video", { cloneMode: "throw" });
  const videoNoCanvas = {
    tagName: "VIDEO",
    videoWidth: 640,
    videoHeight: 360,
    srcObject: makeMockStream([origNoCanvas]),
  };
  const resC = acquireSafeRecordingTracks({
    element: videoNoCanvas,
    video: videoNoCanvas,
    isCanvas: false,
    createCanvas: () => null,
  });
  assert.equal(resC.ok, true);
  assert.equal(resC.strategy, "srcObject-unowned");
  assert.deepEqual(resC.ownedTracks, []);
  stopOwnedTracksSafely(resC.ownedTracks, resC.protectedTracks);
  assert.equal(origNoCanvas.stopCalls, 0);

  // 辅助函数 createOffscreenVideoCanvasCapture 对零尺寸安全返回 null
  assert.equal(
    createOffscreenVideoCanvasCapture({ videoWidth: 0, videoHeight: 0 }, { createCanvas: factoryA }),
    null
  );
});

test("双重停轨守卫：即使 captureStream() 返回与 video.srcObject 同 ID 别名轨道也拒绝调用 .stop()", () => {
  const srcOrigTrack = makeMockTrack("shared-webcodecs-id", "video");
  const aliasedWrapperTrack = makeMockTrack("shared-webcodecs-id", "video"); // 不同对象引用但同 ID
  const boostAudioTrack = makeMockTrack("boost-id", "audio");
  const safeCanvasTrack = makeMockTrack("fresh-canvas-id", "video");

  const videoEl = {
    tagName: "VIDEO",
    srcObject: makeMockStream([srcOrigTrack]),
  };
  const canvasEl = {
    tagName: "CANVAS",
    width: 1280,
    height: 720,
    // 模拟极端环境 captureStream 混入同 ID 别名轨与 AudioBoost 共享轨
    captureStream() {
      return makeMockStream([safeCanvasTrack, aliasedWrapperTrack, boostAudioTrack]);
    },
  };

  const protectedIds = collectProtectedTrackIds(videoEl, [boostAudioTrack]);
  assert.equal(protectedIds.has("shared-webcodecs-id"), true);
  assert.equal(protectedIds.has("boost-id"), true);

  const acquired = acquireSafeRecordingTracks({
    element: canvasEl,
    video: videoEl,
    isCanvas: true,
    enhancedAudioTracks: [boostAudioTrack],
  });

  assert.equal(acquired.ok, true);
  assert.equal(acquired.strategy, "capture-stream");
  // selectOwnedStoppableTracks 必须剔除同 ID 别名轨与 AudioBoost 轨，仅保留 safeCanvasTrack
  assert.deepEqual(acquired.ownedTracks, [safeCanvasTrack]);
  assert.deepEqual(
    selectOwnedStoppableTracks(
      [safeCanvasTrack, aliasedWrapperTrack, srcOrigTrack, boostAudioTrack],
      collectProtectedTracks({ element: canvasEl, video: videoEl, enhancedAudioTracks: [boostAudioTrack] })
    ),
    [safeCanvasTrack]
  );

  // 即使人为把别名轨和原轨直接传给 stopOwnedTracksSafely，守卫也坚决拒绝调用 .stop()
  const out = stopOwnedTracksSafely(
    [safeCanvasTrack, aliasedWrapperTrack, srcOrigTrack, boostAudioTrack],
    null,
    { element: canvasEl, video: videoEl, enhancedAudioTracks: [boostAudioTrack] }
  );
  assert.equal(out.stopped, 1);
  assert.equal(out.skipped, 3);
  assert.equal(safeCanvasTrack.stopCalls, 1);
  assert.equal(aliasedWrapperTrack.stopCalls, 0);
  assert.equal(srcOrigTrack.stopCalls, 0);
  assert.equal(boostAudioTrack.stopCalls, 0);
});

// 加载真实 captureEngine.js（利用 esbuild 内存解析 .css import，零临时文件）
let cachedEngineModule = null;
async function loadCaptureEngine() {
  if (cachedEngineModule) return cachedEngineModule;
  const built = await esbuild({
    entryPoints: ["src/packages/CameraCapture/captureEngine.js"],
    bundle: true,
    format: "esm",
    write: false,
    loader: { ".css": "text" },
  });
  const code = built.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  cachedEngineModule = await import(dataUrl);
  return cachedEngineModule;
}

function createMockEventTarget() {
  const map = new Map();
  return {
    addEventListener(type, fn) {
      if (!map.has(type)) map.set(type, new Set());
      map.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      map.get(type)?.delete(fn);
    },
    dispatch(type, event = {}) {
      let prevented = false;
      const ev = {
        type,
        returnValue: undefined,
        preventDefault() {
          prevented = true;
        },
        ...event,
      };
      for (const fn of [...(map.get(type) || [])]) {
        fn(ev);
      }
      return { prevented, returnValue: ev.returnValue };
    },
    listenerCount(type) {
      return map.get(type)?.size || 0;
    },
  };
}

function withMockBrowserGlobals(fn) {
  const origMR = globalThis.MediaRecorder;
  const origMS = globalThis.MediaStream;
  const origURL = globalThis.URL;
  const origDoc = globalThis.document;
  const origSetTimeout = globalThis.setTimeout;
  const origClearTimeout = globalThis.clearTimeout;

  const createdRecorders = [];
  const downloads = [];
  const pendingTimeouts = new Set();

  globalThis.setTimeout = (cb, ms, ...args) => {
    const id = origSetTimeout(() => {
      pendingTimeouts.delete(id);
      cb(...args);
    }, ms);
    id?.unref?.();
    pendingTimeouts.add(id);
    return id;
  };
  globalThis.clearTimeout = (id) => {
    pendingTimeouts.delete(id);
    return origClearTimeout(id);
  };

  class FakeMediaStream {
    constructor(tracks = []) {
      this._tracks = [...tracks];
    }
    getTracks() {
      return [...this._tracks];
    }
  }

  class FakeMediaRecorder {
    constructor(stream, opts = {}) {
      if (FakeMediaRecorder.rejectBitrateOpts && opts && "videoBitsPerSecond" in opts) {
        throw new Error("videoBitsPerSecond unsupported");
      }
      this.stream = stream;
      this.opts = opts;
      this.mimeType = opts.mimeType || "video/webm;codecs=vp9,opus";
      this.state = "inactive";
      this.stopCalls = 0;
      this.requestDataCalls = 0;
      this.autoFireOnStop = true;
      createdRecorders.push(this);
    }
    start() {
      this.state = "recording";
    }
    requestData() {
      this.requestDataCalls += 1;
      this.ondataavailable?.({ data: new Blob([new Uint8Array(64)], { type: this.mimeType }) });
    }
    stop() {
      this.stopCalls += 1;
      this.state = "inactive";
      if (this.autoFireOnStop) {
        this.onstop?.();
      }
    }
  }
  FakeMediaRecorder.isTypeSupported = () => true;
  FakeMediaRecorder.rejectBitrateOpts = false;

  const fakeDoc = {
    head: null,
    body: {
      appendChild() {},
    },
    getElementById: () => null,
    createElement(tag) {
      const el = {
        tagName: String(tag).toUpperCase(),
        style: {},
        classList: { toggle() {} },
        setAttribute() {},
        addEventListener() {},
        append() {},
        remove() {},
        click() {
          if (tag === "a") downloads.push({ href: el.href, download: el.download });
        },
      };
      return el;
    },
  };

  globalThis.MediaStream = FakeMediaStream;
  globalThis.MediaRecorder = FakeMediaRecorder;
  globalThis.document = fakeDoc;
  globalThis.URL = {
    createObjectURL: () => "blob:mock-recording",
    revokeObjectURL: () => {},
  };

  const restore = () => {
    for (const id of pendingTimeouts) {
      origClearTimeout(id);
    }
    pendingTimeouts.clear();
    globalThis.setTimeout = origSetTimeout;
    globalThis.clearTimeout = origClearTimeout;
    globalThis.MediaRecorder = origMR;
    globalThis.MediaStream = origMS;
    globalThis.URL = origURL;
    globalThis.document = origDoc;
  };

  try {
    const out = fn({ createdRecorders, downloads });
    if (out && typeof out.then === "function") {
      return out.finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

test("captureEngine 端到端：WebCodecs srcObject 录制启停与 orig track ended 绝不停止原始直播轨", async () => {
  const { createCaptureController } = await loadCaptureEngine();

  await withMockBrowserGlobals(({ createdRecorders, downloads }) => {
    const origVideo = makeMockTrack("wc-video", "video");
    const origAudio = makeMockTrack("wc-audio", "audio");
    const boostAudio = makeMockTrack("boost-audio", "audio");
    let captureStreamCalls = 0;

    const videoEl = {
      tagName: "VIDEO",
      videoWidth: 1920,
      videoHeight: 1080,
      srcObject: makeMockStream([origVideo, origAudio]),
      captureStream() {
        captureStreamCalls += 1;
        throw new Error("MUST NOT call video.captureStream() on WebCodecs srcObject");
      },
    };

    const winTarget = createMockEventTarget();
    const toasts = [];
    const ctx = {
      window: winTarget,
      webRid: "888888",
      toast: (msg, type) => toasts.push({ msg, type }),
      getSettings: () => ({ recordMaxSeconds: 60 }),
      player: {
        getMediaSurface: () => ({
          element: videoEl,
          video: videoEl,
          mode: "video",
          streamMode: "mediastream",
        }),
        getVideo: () => videoEl,
        getEnhancedAudioStream: () => makeMockStream([boostAudio]),
      },
    };

    const ctrl = createCaptureController(ctx);
    assert.equal(ctrl.startRecording(), true);
    assert.equal(captureStreamCalls, 0);
    assert.equal(createdRecorders.length, 1);

    const recTracks = createdRecorders[0].stream.getTracks();
    const recVideo = recTracks.find((t) => t.kind === "video");
    const recAudio = recTracks.find((t) => t.kind === "audio");
    assert.ok(recVideo && recVideo !== origVideo && recVideo.id !== origVideo.id);
    assert.equal(recAudio, boostAudio);
    // 原始音频轨被克隆但因 AudioBoost 取代而被立即安全释放，原始轨不受影响
    assert.equal(origAudio.stopCalls, 0);
    assert.equal(origVideo.stopCalls, 0);
    assert.equal(boostAudio.stopCalls, 0);

    // 手动停止录制
    assert.equal(ctrl.stopRecording({ reason: "manual" }), true);
    assert.equal(recVideo.stopCalls, 1);
    assert.equal(origVideo.stopCalls, 0);
    assert.equal(origVideo.readyState, "live");
    assert.equal(origAudio.stopCalls, 0);
    assert.equal(boostAudio.stopCalls, 0);
    assert.equal(downloads.length, 1);

    // 第二次录制：验证原始 srcObject 视频轨触发 ended 时优雅收尾，且不 stop 原轨、释放监听
    assert.equal(ctrl.startRecording(), true);
    const recVideo2 = createdRecorders[1].stream.getTracks().find((t) => t.kind === "video");
    assert.equal(origVideo._listenerCount("ended"), 1);
    origVideo._emit("ended");

    assert.equal(ctrl.isRecording(), false);
    assert.equal(recVideo2.stopCalls, 1);
    assert.equal(origVideo.stopCalls, 0);
    assert.equal(origVideo._listenerCount("ended"), 0);
    assert.equal(downloads.length, 2);

    ctrl.dispose();
    assert.equal(winTarget.listenerCount("pagehide"), 0);
    assert.equal(winTarget.listenerCount("beforeunload"), 0);
  });
});

test("captureEngine 卸载守卫：pagehide / beforeunload 同步停录、清理克隆轨与画布循环，不阻塞且不触发残余下载", async () => {
  const { createCaptureController } = await loadCaptureEngine();

  await withMockBrowserGlobals(({ createdRecorders, downloads }) => {
    // 场景 1：WebCodecs srcObject-clone 录制期间触发 pagehide
    const origVideo = makeMockTrack("wc-unload-v", "video");
    const videoEl = {
      tagName: "VIDEO",
      videoWidth: 1280,
      videoHeight: 720,
      srcObject: makeMockStream([origVideo]),
    };
    const winTarget = createMockEventTarget();
    const ctx = {
      window: winTarget,
      webRid: "999999",
      toast: () => {},
      getSettings: () => ({ recordMaxSeconds: 60 }),
      player: {
        getMediaSurface: () => ({
          element: videoEl,
          video: videoEl,
          mode: "video",
          streamMode: "mediastream",
        }),
        getVideo: () => videoEl,
      },
    };

    const ctrl = createCaptureController(ctx);
    assert.equal(ctrl.startRecording(), true);
    const rec1 = createdRecorders[0];
    const cloned1 = rec1.stream.getTracks()[0];
    assert.equal(ctrl.isRecording(), true);

    const res1 = winTarget.dispatch("pagehide");
    assert.equal(res1.prevented, false);
    assert.equal(res1.returnValue, undefined);
    assert.equal(ctrl.isRecording(), false);
    assert.equal(rec1.stopCalls, 1);
    assert.equal(cloned1.stopCalls, 1);
    assert.equal(origVideo.stopCalls, 0);
    assert.equal(origVideo.readyState, "live");
    assert.equal(downloads.length, 0); // 绝不触发卸载期间残余下载

    // 场景 2：beforeunload 紧跟 pagehide 幂等，且清理 canvas-fallback 绘制循环
    const origFailClone = makeMockTrack("wc-unload-canvas", "video", { cloneMode: "throw" });
    const cancelledIds = [];
    const videoFallback = {
      tagName: "VIDEO",
      videoWidth: 1280,
      videoHeight: 720,
      srcObject: makeMockStream([origFailClone]),
      requestVideoFrameCallback: () => 42,
      cancelVideoFrameCallback: (id) => cancelledIds.push(id),
    };
    const { factory, created } = makeMockCanvasFactory();
    const ctrl2 = createCaptureController({
      ...ctx,
      createCanvas: factory,
      player: {
        getMediaSurface: () => ({
          element: videoFallback,
          video: videoFallback,
          mode: "video",
          streamMode: "mediastream",
        }),
        getVideo: () => videoFallback,
      },
    });

    assert.equal(ctrl2.startRecording(), true);
    const rec2 = createdRecorders[1];
    // 模拟处于 stopRecording 异步等待 onstop 期间就刷新页面的竞态窗口
    rec2.autoFireOnStop = false;
    ctrl2.stopRecording({ reason: "manual" });
    assert.equal(created[0].canvasTrack.stopCalls, 0); // onstop 尚未回调，轨仍存活

    const res2 = winTarget.dispatch("beforeunload");
    winTarget.dispatch("pagehide"); // 幂等
    assert.equal(res2.prevented, false);
    assert.equal(res2.returnValue, undefined);
    assert.deepEqual(cancelledIds, [42]);
    assert.equal(created[0].canvasTrack.stopCalls, 1);
    assert.equal(origFailClone.stopCalls, 0);
    assert.equal(downloads.length, 0);

    ctrl.dispose();
    ctrl2.dispose();
  });
});

test("computeRecordingOptions、resolveTargetRecordingFps 与 classifyPixelSample 纯函数覆盖码率/帧率/暗场判定", () => {
  assert.equal(RECORD_MAX_BYTES_DEFAULT, 200 * 1024 * 1024);

  // <=720p -> 3 Mbps
  const opt720 = computeRecordingOptions({
    mimeType: "video/webm;codecs=vp9,opus",
    width: 1280,
    height: 720,
    hasAudio: true,
  });
  assert.equal(opt720.videoBitsPerSecond, RECORD_VIDEO_BITRATE_TIERS.sd720);
  assert.equal(opt720.audioBitsPerSecond, 128_000);
  assert.equal(opt720.mimeType, "video/webm;codecs=vp9,opus");

  // 1080p 横屏与竖屏 -> 5 Mbps
  assert.equal(
    computeRecordingOptions({ width: 1920, height: 1080, hasAudio: false }).videoBitsPerSecond,
    RECORD_VIDEO_BITRATE_TIERS.hd1080
  );
  assert.equal(
    computeRecordingOptions({ width: 1080, height: 1920, hasAudio: false }).videoBitsPerSecond,
    RECORD_VIDEO_BITRATE_TIERS.hd1080
  );
  assert.equal("audioBitsPerSecond" in computeRecordingOptions({ width: 1920, height: 1080, hasAudio: false }), false);

  // >1080p (2K/4K) -> 8 Mbps
  assert.equal(
    computeRecordingOptions({ width: 2560, height: 1440 }).videoBitsPerSecond,
    RECORD_VIDEO_BITRATE_TIERS.uhd
  );

  // FPS 读取与 [24, 60] 钳位
  assert.equal(resolveTargetRecordingFps({ getSettings: () => ({ frameRate: 59.94 }) }), 60);
  assert.equal(resolveTargetRecordingFps({ getSettings: () => ({ frameRate: 15 }) }), 24);
  assert.equal(resolveTargetRecordingFps({ getSettings: () => ({ frameRate: 120 }) }), 60);
  assert.equal(resolveTargetRecordingFps(null, 30), 30);

  // 区分全透明空缓冲 vs 不透明黑场 vs 正常画面
  assert.equal(classifyPixelSample(new Uint8ClampedArray(16)), "transparent-blank");
  assert.equal(classifyPixelSample(new Uint8ClampedArray([0, 0, 0, 255, 1, 2, 1, 255])), "opaque-black");
  assert.equal(classifyPixelSample(new Uint8ClampedArray([0, 0, 0, 255, 20, 40, 80, 255])), "content");
});

test("createOffscreenVideoCanvasCapture 推送模式 (captureStream(0) + requestFrame) 帧率节拍与动态分辨率同步", () => {
  const rvfcQueue = [];
  let rvfcSeq = 1;
  const videoEl = {
    videoWidth: 1920,
    videoHeight: 1080,
    requestVideoFrameCallback(cb) {
      const id = rvfcSeq++;
      rvfcQueue.push({ id, cb });
      return id;
    },
    cancelVideoFrameCallback() {},
  };

  let requestedFrames = 0;
  let capturedArg = null;
  const drawCalls = [];
  const pushTrack = {
    id: "canvas-push-1",
    kind: "video",
    readyState: "live",
    stopCalls: 0,
    stop() {
      this.stopCalls += 1;
      this.readyState = "ended";
    },
    requestFrame() {
      requestedFrames += 1;
    },
  };
  const canvasObj = {
    width: 0,
    height: 0,
    getContext: () => ({
      drawImage(...args) {
        drawCalls.push(args);
      },
    }),
    captureStream(arg) {
      capturedArg = arg;
      return makeMockStream([pushTrack]);
    },
  };

  const cap = createOffscreenVideoCanvasCapture(videoEl, {
    fps: 30,
    createCanvas: () => canvasObj,
    preferPushMode: true,
  });
  assert.ok(cap);
  assert.equal(cap.pushMode, true);
  assert.equal(capturedArg, 0);
  assert.equal(drawCalls.length, 1);
  assert.equal(requestedFrames, 1);

  // 60Hz 输入时间戳 (0, 16, 33, 49, 66ms) 按 30fps (32ms) 节拍绘制：仅 0, 33, 66 触发 drawImage & requestFrame
  for (const ts of [0, 16, 33, 49, 66]) {
    const next = rvfcQueue.shift();
    if (ts === 66) {
      // 模拟 PK 动态分辨率切换
      videoEl.videoWidth = 1080;
      videoEl.videoHeight = 1920;
    }
    next.cb(ts);
  }
  assert.equal(drawCalls.length, 4); // 首帧 + ts=0 + ts=33 + ts=66
  assert.equal(requestedFrames, 4);
  assert.equal(canvasObj.width, 1080);
  assert.equal(canvasObj.height, 1920);

  cap.cleanup();
  stopOwnedTracksSafely(cap.tracks);
  assert.equal(pushTrack.stopCalls, 1);
});

test("captureEngine: 码率上限 + 降级重试、200MB 内存字节上限自动停录、暗场不误弹 getDisplayMedia", async () => {
  const { createCaptureController } = await loadCaptureEngine();

  await withMockBrowserGlobals(async ({ createdRecorders, downloads }) => {
    // 1. 验证 MediaRecorder 传入 1080p 5Mbps 码率 + 128kbps 音轨，且达到 recordMaxBytes 自动停录并清空 chunks
    const origVideo = makeMockTrack("wc-bitrate-v", "video");
    origVideo.getSettings = () => ({ frameRate: 60 });
    const origAudio = makeMockTrack("wc-bitrate-a", "audio");
    const videoEl = {
      tagName: "VIDEO",
      videoWidth: 1920,
      videoHeight: 1080,
      srcObject: makeMockStream([origVideo, origAudio]),
    };
    const toasts = [];
    const ctrl = createCaptureController({
      window: createMockEventTarget(),
      webRid: "777001",
      recordMaxBytes: 1024, // 1KB 测试上限
      toast: (msg, type) => toasts.push({ msg, type }),
      getSettings: () => ({ recordMaxSeconds: 300 }),
      player: {
        getMediaSurface: () => ({ element: videoEl, video: videoEl, mode: "video", streamMode: "mediastream" }),
        getVideo: () => videoEl,
      },
    });

    assert.equal(ctrl.startRecording(), true);
    assert.equal(createdRecorders[0].opts.videoBitsPerSecond, 5_000_000);
    assert.equal(createdRecorders[0].opts.audioBitsPerSecond, 128_000);

    // 推送超过 1024 字节的数据块 -> 触发 max-size 自动停录保存
    createdRecorders[0].ondataavailable({ data: new Blob([new Uint8Array(600)]) });
    assert.equal(ctrl.isRecording(), true);
    createdRecorders[0].ondataavailable({ data: new Blob([new Uint8Array(600)]) });
    assert.equal(ctrl.isRecording(), false);
    assert.equal(downloads.length, 1);
    assert.ok(toasts.some((t) => t.msg.includes("内存上限")));

    // 2. 浏览器拒绝 bitrate 选项时优雅回退仅 mimeType
    globalThis.MediaRecorder.rejectBitrateOpts = true;
    assert.equal(ctrl.startRecording(), true);
    assert.equal("videoBitsPerSecond" in createdRecorders[1].opts, false);
    ctrl.stopRecording({ reason: "manual" });
    globalThis.MediaRecorder.rejectBitrateOpts = false;

    // 3. WASM <canvas> 截图：不透明纯黑暗场在 preserveDrawingBuffer=true 下正常保存，绝不自动弹 getDisplayMedia
    let displayMediaCalls = 0;
    const origNav = globalThis.navigator;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        mediaDevices: {
          getDisplayMedia: async () => {
            displayMediaCalls += 1;
            const err = new Error("cancelled");
            err.name = "AbortError";
            throw err;
          },
        },
      },
    });

    let probePixels = new Uint8ClampedArray(16 * 16 * 4);
    for (let i = 0; i < probePixels.length; i += 4) {
      probePixels[i] = 1;
      probePixels[i + 1] = 1;
      probePixels[i + 2] = 1;
      probePixels[i + 3] = 255; // 不透明暗场
    }

    const origCreateEl = globalThis.document.createElement;
    globalThis.document.createElement = (tag) => {
      if (tag === "canvas") {
        return {
          tagName: "CANVAS",
          width: 0,
          height: 0,
          getContext: () => ({
            drawImage() {},
            getImageData: () => ({ data: probePixels }),
          }),
          toBlob(cb, mime) {
            cb(new Blob([new Uint8Array(32)], { type: mime || "image/png" }));
          },
        };
      }
      return origCreateEl(tag);
    };

    try {
      const wasmCanvas = { tagName: "CANVAS", width: 1280, height: 720 };
      const canvasCtrl = createCaptureController({
        window: createMockEventTarget(),
        webRid: "777002",
        toast: (msg, type) => toasts.push({ msg, type }),
        getSettings: () => ({ captureFormat: "png", captureCopyClipboard: false, preserveDrawingBuffer: true }),
        player: {
          getMediaSurface: () => ({ element: wasmCanvas, canvas: wasmCanvas, mode: "canvas", streamMode: "wasm-canvas" }),
        },
      });

      // 不透明暗场 -> 直接截图成功，0 次 getDisplayMedia
      const darkRes = await canvasCtrl.captureScreenshot();
      assert.equal(darkRes.ok, true);
      assert.equal(displayMediaCalls, 0);

      // 全透明 WebGL 空帧 -> 返回 capture-restricted 并提示手动兜底，绝不自动调用 getDisplayMedia
      probePixels = new Uint8ClampedArray(16 * 16 * 4); // 全 0 透明
      const blankRes = await canvasCtrl.captureScreenshot();
      assert.equal(blankRes.ok, false);
      assert.equal(blankRes.reason, "capture-restricted");
      assert.equal(blankRes.canManualDisplayCapture, true);
      assert.equal(displayMediaCalls, 0);

      // 显式手动调用 captureViaDisplayMediaManual 才触发 getDisplayMedia
      const manualRes = await canvasCtrl.captureViaDisplayMediaManual();
      assert.equal(manualRes.reason, "user-cancelled");
      assert.equal(displayMediaCalls, 1);

      canvasCtrl.dispose();
    } finally {
      globalThis.document.createElement = origCreateEl;
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: origNav });
    }

    ctrl.dispose();
  });
});

test("captureEngine: 无音轨录制诚信告警区分 WebCodecs/video 与 H.265 WASM 画布文案", async () => {
  const { createCaptureController } = await loadCaptureEngine();

  await withMockBrowserGlobals(async () => {
    // 1. WebCodecs MediaStream 无音频轨 -> 提示未暴露独立音频轨（而非误报 H.265 WASM）
    const origVideo = makeMockTrack("wc-no-audio-v", "video");
    const videoEl = {
      tagName: "VIDEO",
      videoWidth: 1920,
      videoHeight: 1440,
      srcObject: makeMockStream([origVideo]),
    };
    const videoToasts = [];
    const videoCtrl = createCaptureController({
      window: createMockEventTarget(),
      webRid: "34022710754",
      toast: (msg, type) => videoToasts.push({ msg, type }),
      getSettings: () => ({ recordMaxSeconds: 60 }),
      player: {
        getMediaSurface: () => ({
          element: videoEl,
          video: videoEl,
          mode: "video",
          streamMode: "mediastream",
        }),
        getVideo: () => videoEl,
      },
    });
    assert.equal(videoCtrl.startRecording(), true);
    assert.equal(videoToasts[0].type, "warn");
    assert.match(videoToasts[0].msg, /播放器媒体流.*仅录画面.*标签页声音录制/);
    videoCtrl.stopRecording({ reason: "manual" });
    videoCtrl.dispose();

    // 2. 画布无增强音频流 -> 提示画布无声，不推断编码格式
    const canvasTrack = makeMockTrack("wasm-no-audio-v", "video");
    const wasmCanvas = {
      tagName: "CANVAS",
      width: 1280,
      height: 720,
      captureStream: () => makeMockStream([canvasTrack]),
    };
    const canvasToasts = [];
    const canvasCtrl = createCaptureController({
      window: createMockEventTarget(),
      webRid: "777009",
      toast: (msg, type) => canvasToasts.push({ msg, type }),
      getSettings: () => ({ recordMaxSeconds: 60 }),
      player: {
        getMediaSurface: () => ({
          element: wasmCanvas,
          canvas: wasmCanvas,
          mode: "canvas",
          streamMode: "wasm-canvas",
        }),
      },
    });
    assert.equal(canvasCtrl.startRecording(), true);
    assert.equal(canvasToasts[0].type, "warn");
    assert.match(canvasToasts[0].msg, /画布.*仅录画面.*标签页声音录制/);
    canvasCtrl.stopRecording({ reason: "manual" });
    canvasCtrl.dispose();
  });
});

function recordingFixture(audioElements = []) {
  const original = makeMockTrack("host-video");
  const video = { tagName: "VIDEO", videoWidth: 640, videoHeight: 360, srcObject: makeMockStream([original]) };
  const container = {
    contains: (el) => el === video,
    querySelectorAll: (selector) => selector === "audio" ? audioElements : [],
  };
  const messages = [];
  const ctx = {
    window: createMockEventTarget(),
    webRid: "123",
    toast: (msg) => messages.push(msg),
    player: {
      getMediaSurface: () => ({ element: video, video }),
      getPlayerContainer: () => container,
    },
  };
  return { ctx, video, original, messages };
}

function sharedTab(surface = "browser") {
  const video = makeMockTrack("shared-video");
  video.getSettings = () => ({ displaySurface: surface });
  const audio = makeMockTrack("shared-audio", "audio");
  return { video, audio, stream: makeMockStream([video, audio]) };
}

async function withTabPicker(getDisplayMedia, run) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { mediaDevices: { getDisplayMedia } } });
  try {
    await withMockBrowserGlobals(run);
  } finally {
    if (previous) Object.defineProperty(globalThis, "navigator", previous);
    else delete globalThis.navigator;
  }
}

test("录制仅选取一路音频，忽略禁用轨，增强轨暂时静音时优先使用原声", () => {
  const video = makeMockTrack("video");
  const disabled = { ...makeMockTrack("disabled", "audio"), enabled: false };
  const muted = { ...makeMockTrack("muted", "audio"), muted: true };
  const audio = makeMockTrack("native", "audio");
  const plan = planRecordingTracks({
    surfaceTracks: [video, disabled, audio, makeMockTrack("other", "audio")],
    enhancedAudioTracks: [muted],
  });
  assert.deepEqual(plan.tracks, [video, audio]);
  assert.equal(planRecordingTracks({ surfaceTracks: [video, disabled] }).warnNoAudio, true);
});

test("普通录制自动补同一播放器独立音频：安全克隆或 captureStream，拒绝歧义与跨域，不申请共享", async () => {
  const { createCaptureController } = await loadCaptureEngine();
  let requests = 0;
  await withTabPicker(() => { requests++; }, ({ createdRecorders }) => {
    const host = makeMockTrack("player", "audio");
    const captured = makeMockTrack("captured", "audio");
    const el = { volume: 1, readyState: 4, paused: false, srcObject: makeMockStream([host]),
      captureStream: () => makeMockStream([captured]) };
    const elements = [el];
    const { ctx, original, video } = recordingFixture(elements);
    video.muted = true;
    const ctrl = createCaptureController(ctx);
    try {
      assert.equal(ctrl.toggleRecording(), true);
      assert.equal(ctrl.getRecordingState().audioSource, "player");
      const clone = createdRecorders[0].stream.getTracks()[1];
      assert.notEqual(clone, host);
      assert.equal(host.cloneCalls, 1);
      ctrl.toggleRecording();
      assert.equal(clone.stopCalls, 1);
      assert.equal(captured.stopCalls, 0);
      el.srcObject = null;
      ctrl.startRecording();
      assert.equal(createdRecorders[1].stream.getTracks()[1], captured);
      ctrl.stopRecording({ reason: "route-change" });
      assert.equal(captured.stopCalls, 1);
      el.captureStream = () => { throw new DOMException("CORS", "SecurityError"); };
      ctrl.startRecording();
      assert.equal(ctrl.getRecordingState().warnNoAudio, true);
      ctrl.stopRecording();
      el.srcObject = makeMockStream([host]);
      elements.push({ ...el });
      ctrl.startRecording();
      assert.equal(ctrl.getRecordingState().warnNoAudio, true);
      ctrl.stopRecording();
      assert.equal(host.cloneCalls, 1);
      assert.equal(host.stopCalls + original.stopCalls + requests, 0);
    } finally {
      ctrl.dispose();
    }
  });
});

test("手动共享仅取标签页声音，释放共享画面，结束共享或切房时停录一次并释放录制轨道", async () => {
  const { createCaptureController } = await loadCaptureEngine();
  let shared, options;
  await withTabPicker(async (opts) => { options = opts; return shared.stream; }, async ({ createdRecorders, downloads }) => {
    const { ctx, original } = recordingFixture();
    const ctrl = createCaptureController(ctx);
    try {
      for (const reason of ["ended", "route-change", "pagehide"]) {
        shared = sharedTab();
        assert.equal(await ctrl.startTabRecording(), true);
        assert.equal(options.systemAudio, "exclude");
        // 保留共享的原声，不让浏览器把直播混音送入语音通话处理链。
        assert.equal(options.audio.echoCancellation, false);
        assert.equal(options.audio.noiseSuppression, false);
        assert.equal(options.audio.autoGainControl, false);
        assert.equal(options.audio.suppressLocalAudioPlayback, false);
        assert.equal(ctrl.getRecordingState().audioSource, "tab");
        const [video, audio] = createdRecorders.at(-1).stream.getTracks();
        assert.notEqual(video, shared.video);
        assert.equal(shared.video.stopCalls, 1);
        assert.equal(audio, shared.audio);
        assert.equal(audio.stopCalls, 0);
        if (reason === "ended") audio._emit("ended");
        if (reason === "route-change") ctrl.stopRecording({ reason });
        if (reason === "pagehide") ctx.window.dispatch("pagehide");
        assert.equal(ctrl.isRecording(), false);
        assert.equal(video.stopCalls, 1);
        assert.equal(audio.stopCalls, 1);
        assert.equal(audio._listenerCount("ended"), 0);
      }
      assert.equal(downloads.length, 2);
      assert.equal(original.stopCalls, 0);
    } finally {
      ctrl.dispose();
    }
  });
});

test("共享取消、无声、非标签页及授权期间切房都不启动录制，迟到的轨道全部释放", async () => {
  const { createCaptureController } = await loadCaptureEngine();
  let choose;
  await withTabPicker(() => choose(), async ({ createdRecorders }) => {
    const { ctx, original } = recordingFixture();
    const ctrl = createCaptureController(ctx);
    choose = async () => { throw new DOMException("cancel", "NotAllowedError"); };
    assert.equal(await ctrl.startTabRecording(), false);
    const noAudio = sharedTab();
    choose = () => makeMockStream([noAudio.video]);
    assert.equal(await ctrl.startTabRecording(), false);
    assert.equal(noAudio.video.stopCalls, 1);
    for (const kind of ["window", "monitor", "browser"]) {
      const shared = sharedTab(kind);
      if (kind === "browser") shared.audio.enabled = false;
      choose = () => shared.stream;
      assert.equal(await ctrl.startTabRecording(), false);
      assert.equal(shared.video.stopCalls, 1);
      assert.equal(shared.audio.stopCalls, 1);
    }
    let resolve;
    choose = () => new Promise((done) => { resolve = done; });
    const pending = ctrl.startTabRecording();
    assert.equal(ctrl.getRecordingState().pendingTab, true);
    assert.equal(await ctrl.startTabRecording(), false);
    assert.equal(ctrl.startRecording(), false);
    ctrl.dispose();
    const late = sharedTab();
    resolve(late.stream);
    assert.equal(await pending, false);
    assert.equal(late.video.stopCalls + late.audio.stopCalls, 2);
    assert.equal(createdRecorders.length + original.stopCalls, 0);
  });
});

test("共享后的合流、编码器初始化、启动与运行中失败均清理共享与克隆轨道，保留宿主", async () => {
  const { createCaptureController } = await loadCaptureEngine();
  let shared;
  await withTabPicker(() => shared.stream, async ({ createdRecorders }) => {
    const { ctx, original } = recordingFixture();
    const ctrl = createCaptureController(ctx);
    const MS = globalThis.MediaStream;
    const MR = globalThis.MediaRecorder;
    let clone;
    const cloneVideo = original.clone;
    original.clone = () => (clone = cloneVideo.call(original));
    for (const phase of ["combine", "constructor", "start", "error"]) {
      shared = sharedTab();
      globalThis.MediaStream = phase === "combine" ? class { constructor() { throw Error("combine"); } } : MS;
      globalThis.MediaRecorder = class extends MR {
        constructor(...args) {
          if (phase === "constructor") throw Error("init");
          super(...args);
        }
        start() {
          if (phase === "start") throw Error("start");
          super.start();
        }
      };
      assert.equal(await ctrl.startTabRecording(), phase === "error");
      if (phase === "error") createdRecorders.at(-1).onerror({ message: "encoder" });
      assert.equal(ctrl.isRecording(), false);
      assert.equal(clone.stopCalls, 1);
      assert.equal(shared.audio.stopCalls, 1);
      assert.equal(shared.video.stopCalls, 1);
      assert.equal(original.stopCalls, 0);
    }
    ctrl.dispose();
  });
});

test("开头全零时提示而不伪造音轨，检测到声音或停止时关闭旁路检测", async () => {
  const { createCaptureController } = await loadCaptureEngine();
  await withMockBrowserGlobals(() => {
    const { ctx, video, original, messages } = recordingFixture();
    const audio = makeMockTrack("native", "audio");
    video.srcObject = makeMockStream([original, audio]);
    const previous = globalThis.AudioContext;
    const schedule = globalThis.setInterval;
    const cancel = globalThis.clearInterval;
    const ctrl = createCaptureController(ctx);
    let sample, amplitude = 0, closed = 0;
    globalThis.AudioContext = class {
      state = "running";
      createMediaStreamSource() { return { connect() {} }; }
      createAnalyser() {
        return { fftSize: 64, getFloatTimeDomainData: (data) => data.fill(amplitude) };
      }
      async close() { closed++; }
    };
    globalThis.setInterval = (cb, ms) => ms === 100 ? (sample = cb) : schedule(cb, ms);
    globalThis.clearInterval = (id) => {
      if (id === sample) sample = null;
      else cancel(id);
    };
    try {
      assert.equal(ctrl.startRecording(), true);
      for (let i = 0; i < 30; i++) sample();
      assert.equal(sample, null);
      assert.match(messages.at(-1), /未检测到声音/);
      assert.equal(ctrl.getRecordingState().audioSource, "surface");
      ctrl.stopRecording();
      amplitude = 0.03;
      ctrl.startRecording();
      sample();
      assert.equal(sample, null);
      ctrl.stopRecording();
      ctrl.startRecording();
      ctrl.stopRecording();
      assert.equal(sample, null);
      assert.equal(closed, 3);
      assert.equal(messages.filter((msg) => msg.includes("未检测到声音")).length, 1);
      assert.equal(audio.stopCalls + original.stopCalls, 0);
    } finally {
      ctrl.dispose();
      globalThis.setInterval = schedule;
      globalThis.clearInterval = cancel;
      if (previous === undefined) delete globalThis.AudioContext;
      else globalThis.AudioContext = previous;
    }
  });
});

function playerOutputFixture() {
  const fixture = recordingFixture();
  const { ctx, video } = fixture;
  const unused = makeMockTrack("silent-but-live", "audio");
  const connected = new Set(["speakers"]);
  const created = [];
  const audioCtx = {
    state: "running",
    createMediaStreamDestination() {
      const track = makeMockTrack("destination-" + created.length, "audio");
      created.push(track);
      return { stream: makeMockStream([track]) };
    },
  };
  const gainNode = {
    gain: { value: 0.6 },
    context: audioCtx,
    connect(dest) { connected.add(dest); },
    disconnect(dest) { connected.delete(dest); },
  };
  const core = {
    _cfg: { audioOutputMode: "audioContext" },
    _media: video,
    _mediaStream: video.srcObject,
    _audioTrack: { track: unused, ctx: audioCtx, gainNode },
  };
  ctx.player.getPlayerProxy = () => ({ _core: core });
  return { ...fixture, created, connected, unused, audioCtx, gainNode, core };
}

test("WebCodecs 仅视频 + AudioWorklet：取当前播放器音量输出，绝不把空的内部 live 轨当成原声", async () => {
  const { createCaptureController } = await loadCaptureEngine();
  await withMockBrowserGlobals(({ createdRecorders, downloads }) => {
    const { ctx, created, connected, unused, original, audioCtx } = playerOutputFixture();
    const ctrl = createCaptureController(ctx);
    try {
      assert.equal(ctrl.getSurfaceDiagnostics().hasPlayerOutput, true);
      assert.equal(created.length, 0);
      for (const reason of ["manual", "route-change", "pagehide"]) {
        assert.equal(ctrl.toggleRecording(), true);
        assert.equal(ctrl.getRecordingState().audioSource, "web-audio");
        assert.equal(connected.size, 2);
        const tracks = createdRecorders.at(-1).stream.getTracks();
        assert.equal(tracks.length, 2);
        assert.equal(tracks[1], created.at(-1));
        if (reason === "pagehide") ctx.window.dispatch("pagehide");
        else ctrl.stopRecording({ reason });
        assert.deepEqual([...connected], ["speakers"]);
        assert.equal(created.at(-1).stopCalls, 1);
        assert.equal(tracks[0].stopCalls, 1);
      }
      assert.equal(downloads.length, 2);
      assert.equal(unused.stopCalls + unused.cloneCalls + original.stopCalls, 0);
      assert.equal(audioCtx.state, "running");
    } finally {
      ctrl.dispose();
    }
  });
});

test("播放器静音或上下文暂停时提示开启声音，不擅自恢复、不触发共享、不开始无声录制", async () => {
  const { createCaptureController } = await loadCaptureEngine();
  let requests = 0;
  await withTabPicker(() => { requests++; }, async ({ createdRecorders }) => {
    const { ctx, created, video, audioCtx, gainNode, messages } = playerOutputFixture();
    const ctrl = createCaptureController(ctx);
    try {
      for (const [obj, key, value] of [[audioCtx, "state", "suspended"], [gainNode.gain, "value", 0], [video, "muted", true]]) {
        const previous = obj[key];
        obj[key] = value;
        assert.equal(ctrl.startRecording(), false);
        assert.equal(await ctrl.startTabRecording(), false);
        assert.equal(obj[key], value);
        assert.match(messages.at(-1), /先打开直播声音/);
        obj[key] = previous;
      }
      assert.equal(created.length + requests + createdRecorders.length, 0);
    } finally {
      ctrl.dispose();
    }
  });
});

test("播放器对象不匹配、加密或接口变化不接入旧声音，接线失败或启动异常都清理自建分支", async () => {
  const { createCaptureController } = await loadCaptureEngine();
  await withMockBrowserGlobals(() => {
    const { ctx, core, created, connected, gainNode, video, original } = playerOutputFixture();
    const ctrl = createCaptureController(ctx);
    try {
      for (const [obj, key, value] of [[core, "_media", {}], [core, "_mediaStream", {}],
        [core._cfg, "audioOutputMode", "other"], [video, "mediaKeys", {}], [gainNode, "context", {}]]) {
        const previous = obj[key];
        obj[key] = value;
        assert.equal(ctrl.getSurfaceDiagnostics().hasPlayerOutput, false);
        obj[key] = previous;
      }
      const connect = gainNode.connect;
      gainNode.connect = () => { throw Error("connection failed"); };
      assert.equal(ctrl.startRecording(), true);
      assert.equal(ctrl.getRecordingState().warnNoAudio, true);
      assert.equal(created[0].stopCalls, 1);
      ctrl.stopRecording();
      gainNode.connect = connect;
      globalThis.MediaRecorder = class extends globalThis.MediaRecorder {
        start() { throw Error("start failed"); }
      };
      assert.equal(ctrl.startRecording(), false);
      assert.equal(created[1].stopCalls, 1);
      assert.deepEqual([...connected], ["speakers"]);
      assert.equal(original.stopCalls, 0);
    } finally {
      ctrl.dispose();
    }
  });
});

test("独立采样生成轨，30fps 小幅抖动不半帧，长暂停后不追帧，停止释放音视频分支", async () => {
  const { createCaptureController } = await loadCaptureEngine();
  await withMockBrowserGlobals(({ createdRecorders, downloads }) => {
    const { ctx, original, video, created, connected } = playerOutputFixture();
    const canvas = makeMockCanvasFactory();
    original.constructor = { name: "MediaStreamTrackGenerator" };
    original.getSettings = () => ({ frameRate: 60 });
    ctx.createCanvas = canvas.factory;
    video.playbackRate = 1;
    let callback = null;
    let sequence = 0;
    video.requestVideoFrameCallback = (cb) => {
      callback = cb;
      return ++sequence;
    };
    video.cancelVideoFrameCallback = (id) => {
      assert.equal(id, sequence);
      callback = null;
    };
    const ctrl = createCaptureController(ctx);
    try {
      assert.equal(ctrl.toggleRecording(), true);
      const surface = canvas.created[0];
      const recorder = createdRecorders[0];
      assert.equal(surface.capturedFps, 30);
      assert.equal(recorder.opts.mimeType, "video/webm;codecs=vp8,opus");
      assert.deepEqual(recorder.stream.getTracks(), [surface.canvasTrack, created[0]]);
      assert.equal(original.cloneCalls, 0);
      for (let i = 0; i < 90; i++) {
        const now = Math.round(i * 1000 / 30) - (i % 2 ? 3 : 0);
        callback(now, { mediaTime: now / 500 });
      }
      assert.equal(surface.drawCalls.length, 91);
      for (const ts of [6000, 6005, 6012, 6033]) callback(ts);
      assert.equal(surface.drawCalls.length, 93);
      ctrl.stopRecording({ reason: "route-change" });
      assert.equal(callback, null);
      assert.equal(video.playbackRate, 1);
      assert.equal(original.stopCalls, 0);
      assert.equal(surface.canvasTrack.stopCalls, 1);
      assert.equal(created[0].stopCalls, 1);
      assert.deepEqual([...connected], ["speakers"]);
      assert.equal(downloads.length, 1);
    } finally {
      ctrl.dispose();
    }
  });
});

test("30fps 直播在 20.8–50ms 不均匀呈现下不因起录相位反复跳帧", () => {
  // 直播的解码时钟匀速，浏览器会将相邻帧呈现在不同的刷新周期。
  for (const phase of [0, 4.17, 8.33, 12.5, 16.67, 20.83, 25, 29.17]) {
    let callback;
    const canvas = makeMockCanvasFactory();
    const cap = createOffscreenVideoCanvasCapture({
      videoWidth: 1280, videoHeight: 720,
      requestVideoFrameCallback(cb) { callback = cb; return 1; },
    }, { fps: 30, createCanvas: canvas.factory });
    callback(0);
    for (let i = 0; i < 100; i++) {
      const start = 300 + phase + i * 100;
      for (const offset of [0, 20.833, 70.833]) callback(start + offset);
    }
    const pushed = canvas.created[0].drawCalls.length - 2;
    assert.ok(pushed >= 299 && pushed <= 300, `phase=${phase}, drew=${pushed}`);
    cap.cleanup();
    stopOwnedTracksSafely(cap.tracks);
  }
});

test("生成轨画布不可用时仍可安全克隆，普通视频轨不额外创建画布", () => {
  const track = makeMockTrack("source");
  const element = { videoWidth: 1280, videoHeight: 720, srcObject: makeMockStream([track]) };
  const canvas = makeMockCanvasFactory({ withCapture: false });
  const start = () => acquireSafeRecordingTracks({ element, createCanvas: canvas.factory });
  const normal = start();
  assert.equal(normal.strategy, "srcObject-clone");
  assert.equal(canvas.created.length, 0);
  track.constructor = { name: "MediaStreamTrackGenerator" };
  const fallback = start();
  assert.equal(canvas.created.length, 1);
  assert.equal(fallback.strategy, "srcObject-clone");
  for (const res of [normal, fallback]) {
    res.cleanup();
    stopOwnedTracksSafely(res.ownedTracks, res.protectedTracks);
    assert.equal(res.surfaceTracks[0].stopCalls, 1);
  }
  assert.equal(track.stopCalls, 0);
});

test("标签页按音量包络匹配相对时延，静音、周期多解和无关信号都不补偿", () => {
  const envelope = (f, offset = 0) =>
    new Map(Array.from({ length: 310 }, (_, i) => [i + offset, f(i)]));
  const pulse = (i) => (i > 30 && i < 61) || (i >= 237 && i < 251) ? 1 : 0.05;
  for (const bins of [0, 9, 27, 36]) {
    assert.equal(estimateTabLagMs(envelope(pulse), envelope(i => pulse(i) * 0.01, bins)), bins * 5);
  }
  const repeated = envelope(i => i % 8 === 0 ? 1 : 0);
  assert.equal(estimateTabLagMs(repeated, repeated), 0);
  assert.equal(estimateTabLagMs(envelope(pulse), repeated), 0);
  assert.equal(estimateTabLagMs(envelope(pulse), envelope(() => 0)), 0);
  assert.equal(estimateTabLagMs(envelope(pulse), envelope(pulse, 2000)), 0);
});

test("标签页测量中切房或卸载，取消读取，释放检测分支，不创建录制器", async () => {
  const { createCaptureController } = await loadCaptureEngine();
  const saved = [globalThis.MediaStreamTrackProcessor, globalThis.VideoFrame];
  try {
    for (const reason of ["route-change", "dispose", "pagehide"]) {
      const copies = [];
      let cancelled = 0;
      globalThis.VideoFrame = class {};
      globalThis.MediaStreamTrackProcessor = class {
        constructor({ track }) {
          copies.push(track);
          this.readable = {
            getReader: () => ({
              read: () => new Promise(() => {}),
              cancel: async () => { cancelled++; },
            }),
          };
        }
      };
      const share = sharedTab();
      await withTabPicker(async () => share.stream, async ({ createdRecorders }) => {
        const { ctx, original, connected, created } = playerOutputFixture();
        original.constructor = { name: "MediaStreamTrackGenerator" };
        const ctrl = createCaptureController(ctx);
        try {
          const pending = ctrl.startTabRecording();
          await Promise.resolve();
          assert.equal(copies.length, 2);
          if (reason === "route-change") ctrl.stopRecording({ reason });
          if (reason === "pagehide") ctx.window.dispatch("pagehide");
          if (reason === "dispose") ctrl.dispose();
          assert.equal(await pending, false);
          assert.equal(createdRecorders.length, 0);
          assert.equal(cancelled, 2);
          for (const copy of copies) assert.equal(copy.stopCalls, 1);
          assert.equal(share.audio.stopCalls, 1);
          assert.equal(share.video.stopCalls, 1);
          assert.equal(created[0].stopCalls, 1);
          assert.equal(original.stopCalls, 0);
          assert.deepEqual([...connected], ["speakers"]);
        } finally { ctrl.dispose(); }
      });
    }
  } finally {
    for (const [i, key] of ["MediaStreamTrackProcessor", "VideoFrame"].entries()) {
      if (saved[i]) globalThis[key] = saved[i];
      else delete globalThis[key];
    }
  }
});

test("延迟录像只缓存画布副本，清理取消待送帧，分辨率变化不混帧", () => {
  const saved = globalThis.VideoFrame;
  const frames = [];
  globalThis.VideoFrame = class {
    constructor(image) { this.image = image; this.closed = 0; frames.push(this); }
    close() { this.closed++; }
  };
  let cb, cap;
  const video = {
    videoWidth: 1280, videoHeight: 720,
    requestVideoFrameCallback(fn) { cb = fn; return 1; },
  };
  const factory = makeMockCanvasFactory();
  try {
    cap = createOffscreenVideoCanvasCapture(video, {
      videoDelayMs: 125,
      createCanvas() {
        const canvas = factory.factory();
        const ctx = canvas.getContext("2d");
        ctx.canvas = canvas;
        canvas.getContext = () => ctx;
        return canvas;
      },
    });
    cb(0);
    cb(34);
    assert.equal(frames.length, 2);
    assert.equal(frames[0].image, factory.created[1]);
    assert.equal(factory.created[0].drawCalls.length, 1);
    video.videoWidth = 720;
    video.videoHeight = 1280;
    cb(67);
    assert.deepEqual(frames.map(x => x.closed), [1, 1, 0]);
    cap.cleanup();
    cap.cleanup();
    assert.deepEqual(frames.map(x => x.closed), [1, 1, 1]);
  } finally {
    cap?.cleanup();
    if (saved) globalThis.VideoFrame = saved;
    else delete globalThis.VideoFrame;
  }
});

test("Web Audio 录制检测复用输出时钟，取消时只断开检测与录制分支", async () => {
  const { createCaptureController } = await loadCaptureEngine();
  await withMockBrowserGlobals(() => {
    const { ctx, connected, audioCtx, gainNode } = playerOutputFixture();
    const analyser = { fftSize: 32, getFloatTimeDomainData: () => {} };
    let closeCalls = 0;
    audioCtx.createAnalyser = () => analyser;
    audioCtx.close = async () => { closeCalls++; };
    const ctrl = createCaptureController(ctx);
    try {
      assert.equal(ctrl.startRecording(), true);
      assert.equal(connected.has(analyser), true);
      assert.equal(connected.size, 3);
      ctrl.stopRecording();
      assert.deepEqual([...connected], ["speakers"]);
      assert.equal(closeCalls, 0);
      assert.equal(gainNode.gain.value, 0.6);
    } finally {
      ctrl.dispose();
    }
  });
});
