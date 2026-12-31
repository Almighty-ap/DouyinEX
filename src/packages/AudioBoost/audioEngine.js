/**
 * F031 Web Audio 增益引擎（零第三方依赖）：
 * 单例懒创建 AudioContext →
 *   - MSE `<video>`: MediaElementAudioSourceNode (WeakMap 单次绑定)
 *   - WebCodecs `MediaStream`: 安全克隆音轨 + MediaStreamAudioSourceNode + 音量/静音桥接
 * → GainNode (1.0–4.0) → [DynamicsCompressorNode] → [BiquadFilterNode EQ 链] → outputNode
 *     ├── audioCtx.destination
 *     └── [MediaStreamAudioDestinationNode]（供 CameraCapture 零耦合录屏取音轨）
 *
 * 关键不变量：
 * 1. 全标签页共享单一懒创建 AudioContext；仅在无已连接 MediaElement 绑定且无活跃 MediaStream 绑定时才关闭释放；
 * 2. 模块级 WeakMap 注册表确保每个 MSE <video> 全生命周期最多调用一次 createMediaElementSource；
 * 3. WebCodecs video.srcObject 严禁进入 createMediaElementSource（避开 Chromium 静音陷阱），且严禁 stop 宿主原轨；
 * 4. 未就绪空 <video>（readyState===0 且无 src/srcObject）等待加载后再绑定；H.265 WASM / CORS / 无音轨自动降级旁路。
 */

import { win } from "../../common/env.js";
import {
  COMPRESSOR_DEFAULTS,
  GAIN_PCT_DEFAULT,
  clampGainPercent,
  percentToGain,
  gainToDb,
  normalizeEqPreset,
  getEqPreset,
  isAudioBoostActive,
  classifyAudioSourceStrategy,
  createVideoAudioBindRegistry,
} from "../../lib/audioGain.js";

// 模块级 WeakMap：跨 SPA 切房 / 模块重载永久记住已绑定的 <video> 元素，彻底杜绝 InvalidStateError
const videoBindRegistry = createVideoAudioBindRegistry();
// 跟踪所有活跃图节点（用于切房时清理已脱离 DOM 的 <video> 并按条件释放共享 AudioContext）
const activeGraphEntries = new Set();

let sharedAudioCtx = null;
let sharedAudioCtxCtor = null;
let hasSeenUserGesture = false;

function getAudioContextCtor() {
  const host = win || globalThis;
  return (
    host?.AudioContext ||
    host?.webkitAudioContext ||
    (typeof AudioContext !== "undefined" ? AudioContext : null) ||
    (typeof webkitAudioContext !== "undefined" ? webkitAudioContext : null)
  );
}

function isUserGestureAvailable(fromGesture) {
  if (fromGesture || hasSeenUserGesture) return true;
  if (typeof navigator !== "undefined" && navigator.userActivation) {
    return !!navigator.userActivation.hasBeenActive;
  }
  return false;
}

function safeDisconnect(node) {
  if (!node || typeof node.disconnect !== "function") return;
  try {
    node.disconnect();
  } catch {}
}

function stopClonedTrackSafely(clonedTrack, origTrack) {
  if (!clonedTrack || typeof clonedTrack !== "object") return;
  if (clonedTrack === origTrack) return;
  if (origTrack && typeof origTrack.id === "string" && origTrack.id && clonedTrack.id === origTrack.id) {
    return;
  }
  if (typeof clonedTrack.stop === "function") {
    try {
      clonedTrack.stop();
    } catch {}
  }
}

function cloneLiveAudioTrackSafely(stream) {
  if (!stream || typeof stream !== "object") return null;
  let tracks = [];
  try {
    if (typeof stream.getAudioTracks === "function") {
      tracks = stream.getAudioTracks() || [];
    } else if (typeof stream.getTracks === "function") {
      tracks = (stream.getTracks() || []).filter((t) => t && t.kind === "audio");
    }
  } catch {
    return null;
  }
  const origTrack = tracks.find((t) => t && typeof t === "object" && t.readyState !== "ended");
  if (!origTrack || typeof origTrack.clone !== "function") return null;

  let clonedTrack = null;
  try {
    clonedTrack = origTrack.clone();
  } catch {
    return null;
  }
  if (!clonedTrack || typeof clonedTrack !== "object") return null;
  if (clonedTrack === origTrack) return null;
  if (clonedTrack.readyState === "ended") return null;
  const origId = typeof origTrack.id === "string" ? origTrack.id : "";
  const clonedId = typeof clonedTrack.id === "string" ? clonedTrack.id : "";
  if (origId && (!clonedId || clonedId === origId)) {
    return null;
  }
  return { origTrack, clonedTrack };
}

function teardownGraphEntry(entry) {
  if (!entry || entry.tornDown) return;
  entry.tornDown = true;

  if (typeof entry.cleanupBridge === "function") {
    try {
      entry.cleanupBridge();
    } catch {}
    entry.cleanupBridge = null;
  }

  safeDisconnect(entry.sourceNode);
  safeDisconnect(entry.volumeGainNode);
  safeDisconnect(entry.gainNode);
  safeDisconnect(entry.compressorNode);
  if (Array.isArray(entry.eqNodes)) {
    for (const node of entry.eqNodes) {
      safeDisconnect(node);
    }
    entry.eqNodes = [];
  }
  safeDisconnect(entry.outputNode);
  if (entry.streamDest) {
    safeDisconnect(entry.streamDest);
    entry.streamDest = null;
  }

  if (entry.kind === "media-stream") {
    stopClonedTrackSafely(entry.ownedAudioTrack, entry.origAudioTrack);
    entry.ownedAudioTrack = null;
    entry.origAudioTrack = null;
    entry.boundSrcObject = null;
  }

  activeGraphEntries.delete(entry);
  if (entry.video && videoBindRegistry.get(entry.video) === entry) {
    videoBindRegistry.delete(entry.video);
  }
}

function pruneDetachedGraphs() {
  for (const entry of Array.from(activeGraphEntries)) {
    // 严格校验 === false，确保纯 Node 单测中 isConnected === undefined 的 mock <video> 不会被误判脱离
    const detached = entry.video?.isConnected === false;
    const streamDead =
      entry.kind === "media-stream" &&
      (entry.ownedAudioTrack?.readyState === "ended" || entry.video?.srcObject !== entry.boundSrcObject);
    if (detached || streamDead) {
      teardownGraphEntry(entry);
    }
  }
}

function maybeReleaseSharedAudioContext() {
  pruneDetachedGraphs();
  if (!sharedAudioCtx) return;

  let hasLiveMediaElement = false;
  let hasLiveMediaStream = false;
  for (const entry of activeGraphEntries) {
    if (entry.tornDown) continue;
    if (entry.kind === "media-element" && entry.video?.isConnected !== false) {
      hasLiveMediaElement = true;
    } else if (entry.kind === "media-stream") {
      hasLiveMediaStream = true;
    }
  }

  // 仅当不存在任何在连 MediaElement 绑定与活跃 MediaStream 绑定时关闭共享 AudioContext（绝不中断复用 <video> 音频）
  if (!hasLiveMediaElement && !hasLiveMediaStream) {
    const ctxToClose = sharedAudioCtx;
    sharedAudioCtx = null;
    sharedAudioCtxCtor = null;
    if (ctxToClose.state !== "closed" && typeof ctxToClose.close === "function") {
      try {
        ctxToClose.close().catch?.(() => {});
      } catch {}
    }
  }
}

function getOrCreateSharedAudioContext() {
  const AudioCtxCtor = getAudioContextCtor();
  if (typeof AudioCtxCtor !== "function") {
    const err = new Error("当前浏览器不支持 Web Audio API");
    err.dyexReason = "unsupported";
    throw err;
  }

  if (sharedAudioCtx && (sharedAudioCtx.state === "closed" || sharedAudioCtxCtor !== AudioCtxCtor)) {
    for (const entry of Array.from(activeGraphEntries)) {
      if (entry.audioCtx === sharedAudioCtx) {
        teardownGraphEntry(entry);
      }
    }
    sharedAudioCtx = null;
    sharedAudioCtxCtor = null;
  }

  if (!sharedAudioCtx) {
    sharedAudioCtx = new AudioCtxCtor();
    sharedAudioCtxCtor = AudioCtxCtor;
  }
  return sharedAudioCtx;
}

function buildProcessingChain(audioCtx, sourceNode, inputNode = null) {
  const gainNode = audioCtx.createGain();
  gainNode.gain.value = 1.0;

  const compressorNode = audioCtx.createDynamicsCompressor();
  compressorNode.threshold.value = COMPRESSOR_DEFAULTS.threshold;
  compressorNode.knee.value = COMPRESSOR_DEFAULTS.knee;
  compressorNode.ratio.value = COMPRESSOR_DEFAULTS.ratio;
  compressorNode.attack.value = COMPRESSOR_DEFAULTS.attack;
  compressorNode.release.value = COMPRESSOR_DEFAULTS.release;

  // 独立输出汇聚节点：向 destination 与可选 streamDest 分发，切换压限/EQ 时永不中断录屏音轨
  const outputNode = audioCtx.createGain();
  outputNode.gain.value = 1.0;

  if (inputNode) {
    sourceNode.connect(inputNode);
    inputNode.connect(gainNode);
  } else {
    sourceNode.connect(gainNode);
  }
  gainNode.connect(outputNode);
  outputNode.connect(audioCtx.destination);

  return { gainNode, compressorNode, outputNode };
}

function createMediaElementGraphForVideo(video) {
  const audioCtx = getOrCreateSharedAudioContext();
  let sourceNode;
  try {
    sourceNode = audioCtx.createMediaElementSource(video);
  } catch (err) {
    maybeReleaseSharedAudioContext();
    throw err;
  }

  const { gainNode, compressorNode, outputNode } = buildProcessingChain(audioCtx, sourceNode);
  const entry = {
    kind: "media-element",
    video,
    audioCtx,
    sourceNode,
    volumeGainNode: null,
    gainNode,
    compressorNode,
    eqNodes: [],
    outputNode,
    streamDest: null,
    compressorConnected: false,
    activeEqPreset: "default",
    currentGain: 1.0,
    tornDown: false,
    cleanupBridge: null,
  };
  activeGraphEntries.add(entry);
  return entry;
}

function createMediaStreamGraphForVideo(video, { onStreamEnded } = {}) {
  const srcObj = video.srcObject;
  const clonedPair = cloneLiveAudioTrackSafely(srcObj);
  if (!clonedPair) {
    const err = new Error("当前实时流音轨不支持安全克隆，已自动直通原声");
    err.dyexReason = "mediastream_clone_failed";
    throw err;
  }

  const { origTrack, clonedTrack } = clonedPair;
  let audioCtx;
  try {
    audioCtx = getOrCreateSharedAudioContext();
  } catch (err) {
    stopClonedTrackSafely(clonedTrack, origTrack);
    throw err;
  }

  if (typeof audioCtx.createMediaStreamSource !== "function") {
    stopClonedTrackSafely(clonedTrack, origTrack);
    maybeReleaseSharedAudioContext();
    const err = new Error("当前浏览器不支持 MediaStreamAudioSourceNode");
    err.dyexReason = "unsupported";
    throw err;
  }

  const HostMediaStream = win?.MediaStream || globalThis.MediaStream;
  const clonedStream =
    typeof HostMediaStream === "function"
      ? new HostMediaStream([clonedTrack])
      : {
          getAudioTracks: () => [clonedTrack],
          getTracks: () => [clonedTrack],
        };

  let sourceNode;
  try {
    sourceNode = audioCtx.createMediaStreamSource(clonedStream);
  } catch (err) {
    stopClonedTrackSafely(clonedTrack, origTrack);
    maybeReleaseSharedAudioContext();
    throw err;
  }

  // 独立音量/静音桥接节点：静音 <video> 杜绝干湿双声回声，同时同步 video.volume 与外部解除静音
  const volumeGainNode = audioCtx.createGain();
  let logicalMuted = Boolean(video.muted);
  let logicalVolume = Number.isFinite(Number(video.volume))
    ? Math.min(1, Math.max(0, Number(video.volume)))
    : 1.0;
  volumeGainNode.gain.value = logicalMuted ? 0 : logicalVolume;

  let suppressMuteChange = false;
  const applyDryMute = () => {
    try {
      if (!video.muted) {
        suppressMuteChange = true;
        video.muted = true;
      }
    } catch {} finally {
      suppressMuteChange = false;
    }
  };
  applyDryMute();

  const onVolumeChange = () => {
    if (suppressMuteChange) return;
    const vol = Number(video.volume);
    if (Number.isFinite(vol)) {
      logicalVolume = Math.min(1, Math.max(0, vol));
    }
    if (!video.muted) {
      logicalMuted = false;
      applyDryMute();
    }
    const targetVol = logicalMuted ? 0 : logicalVolume;
    try {
      const now = Number.isFinite(audioCtx.currentTime) ? audioCtx.currentTime : 0;
      if (typeof volumeGainNode.gain.setTargetAtTime === "function") {
        volumeGainNode.gain.setTargetAtTime(targetVol, now, 0.01);
      } else {
        volumeGainNode.gain.value = targetVol;
      }
    } catch {
      volumeGainNode.gain.value = targetVol;
    }
  };

  if (typeof video.addEventListener === "function") {
    video.addEventListener("volumechange", onVolumeChange);
  }

  const { gainNode, compressorNode, outputNode } = buildProcessingChain(
    audioCtx,
    sourceNode,
    volumeGainNode
  );

  const entry = {
    kind: "media-stream",
    video,
    audioCtx,
    sourceNode,
    volumeGainNode,
    gainNode,
    compressorNode,
    eqNodes: [],
    outputNode,
    streamDest: null,
    compressorConnected: false,
    activeEqPreset: "default",
    currentGain: 1.0,
    boundSrcObject: srcObj,
    origAudioTrack: origTrack,
    ownedAudioTrack: clonedTrack,
    tornDown: false,
    cleanupBridge: null,
  };

  const handleEnded = () => {
    if (entry.tornDown) return;
    teardownGraphEntry(entry);
    maybeReleaseSharedAudioContext();
    onStreamEnded?.();
  };

  if (typeof clonedTrack.addEventListener === "function") {
    clonedTrack.addEventListener("ended", handleEnded, { once: true });
  }
  if (typeof origTrack.addEventListener === "function") {
    origTrack.addEventListener("ended", handleEnded, { once: true });
  }

  entry.cleanupBridge = () => {
    if (typeof video.removeEventListener === "function") {
      video.removeEventListener("volumechange", onVolumeChange);
    }
    if (typeof clonedTrack.removeEventListener === "function") {
      clonedTrack.removeEventListener("ended", handleEnded);
    }
    if (typeof origTrack.removeEventListener === "function") {
      origTrack.removeEventListener("ended", handleEnded);
    }
    try {
      suppressMuteChange = true;
      video.muted = logicalMuted;
    } catch {} finally {
      suppressMuteChange = false;
    }
  };

  activeGraphEntries.add(entry);
  return entry;
}

function applyGraphParams(graph, { gainPct = GAIN_PCT_DEFAULT, compressor = false, eqPreset = "default" }) {
  if (!graph || !graph.audioCtx || graph.audioCtx.state === "closed") return;

  const linearGain = percentToGain(gainPct);
  const now = Number.isFinite(graph.audioCtx.currentTime) ? graph.audioCtx.currentTime : 0;
  try {
    if (typeof graph.gainNode.gain.setTargetAtTime === "function") {
      graph.gainNode.gain.setTargetAtTime(linearGain, now, 0.015);
    } else {
      graph.gainNode.gain.value = linearGain;
    }
  } catch {
    graph.gainNode.gain.value = linearGain;
  }
  graph.currentGain = linearGain;

  const nextComp = !!compressor;
  const nextEq = normalizeEqPreset(eqPreset, "default");

  if (nextComp === graph.compressorConnected && nextEq === graph.activeEqPreset) {
    return;
  }

  // 仅重连 gainNode -> [compressor] -> [eqNodes] -> outputNode，不动 sourceNode 与 outputNode 下游
  safeDisconnect(graph.gainNode);
  safeDisconnect(graph.compressorNode);
  for (const node of graph.eqNodes) {
    safeDisconnect(node);
  }

  const presetSpec = getEqPreset(nextEq);
  const eqNodes = [];
  for (const f of presetSpec.filters) {
    try {
      const biquad = graph.audioCtx.createBiquadFilter();
      biquad.type = f.type;
      biquad.frequency.value = f.frequency;
      if (biquad.gain && f.gain !== undefined) biquad.gain.value = f.gain;
      if (biquad.Q && f.Q !== undefined) biquad.Q.value = f.Q;
      eqNodes.push(biquad);
    } catch {}
  }

  let tail = graph.gainNode;
  if (nextComp) {
    tail.connect(graph.compressorNode);
    tail = graph.compressorNode;
  }
  for (const node of eqNodes) {
    tail.connect(node);
    tail = node;
  }
  tail.connect(graph.outputNode);

  graph.eqNodes = eqNodes;
  graph.compressorConnected = nextComp;
  graph.activeEqPreset = nextEq;
}

function bypassVideoGraph(video) {
  const graph = videoBindRegistry.get(video);
  if (!graph) return;
  applyGraphParams(graph, {
    gainPct: GAIN_PCT_DEFAULT,
    compressor: false,
    eqPreset: "default",
  });
}

function classifyBindError(err) {
  if (err?.dyexReason === "unsupported") {
    return {
      reason: "unsupported",
      message: "当前浏览器不支持 Web Audio API，已自动停用音量增强",
    };
  }
  if (err?.dyexReason === "mediastream_clone_failed") {
    return {
      reason: "mediastream_clone_failed",
      message: err.message || "当前实时流音轨不支持安全克隆，已自动直通原声",
    };
  }
  if (err?.name === "SecurityError") {
    return {
      reason: "cors",
      message: "视频流受跨域 (CORS) 安全限制，Web Audio 增益已自动停用并直通原声",
    };
  }
  if (err?.name === "InvalidStateError") {
    return {
      reason: "already_bound",
      message: "该播放器音频节点已被页面其他模块占用，已自动旁路",
    };
  }
  return {
    reason: "audio_error",
    message: `Web Audio 初始化失败，已自动直通原声 (${err?.message || "未知错误"})`,
  };
}

/**
 * 为 `ctx.player.registerAudioStreamProvider` 提供增强音频流：
 * 仅当该 `<video>` 已绑定 Web Audio 图时懒创建 `MediaStreamAudioDestinationNode` 并返回其 stream，
 * 未绑定时返回 `null` 让 `CameraCapture` 直接走安全轨获取。
 */
export function getEnhancedAudioStreamForVideo(video) {
  const graph = videoBindRegistry.get(video);
  if (!graph || graph.tornDown || !graph.audioCtx || graph.audioCtx.state === "closed") {
    return null;
  }
  if (!graph.streamDest) {
    if (typeof graph.audioCtx.createMediaStreamDestination !== "function") {
      return null;
    }
    try {
      graph.streamDest = graph.audioCtx.createMediaStreamDestination();
      graph.outputNode.connect(graph.streamDest);
    } catch {
      graph.streamDest = null;
      return null;
    }
  }
  if (graph.audioCtx.state === "suspended") {
    try {
      graph.audioCtx.resume?.().catch?.(() => {});
    } catch {}
  }
  return graph.streamDest?.stream || null;
}

/**
 * 创建与房间生命周期绑定的 AudioBoost 运行时控制器。
 */
export function createAudioBoostController(ctx, { onStateChange, notifyToast } = {}) {
  const { signal } = ctx;
  let gestureListenerArmed = false;
  let lastNotifiedFailureKey = "";
  let state = {
    status: "idle",
    reason: null,
    message: "未启用（直通原声，零 AudioContext 开销）",
    gainPct: GAIN_PCT_DEFAULT,
    db: 0,
    compressor: false,
    eqPreset: "default",
  };

  function setState(next) {
    state = { ...state, ...next };
    if (state.status !== "degraded") {
      lastNotifiedFailureKey = "";
    }
    onStateChange?.(state);
    return state;
  }

  function readCurrentSettings() {
    const s = ctx.getSettings?.() || {};
    return {
      audioGainPct: clampGainPercent(s.audioGainPct, GAIN_PCT_DEFAULT),
      audioCompressor: !!s.audioCompressor,
      audioEqPreset: normalizeEqPreset(s.audioEqPreset, "default"),
    };
  }

  function armGestureWakeup() {
    if (gestureListenerArmed || signal.aborted || typeof document === "undefined") return;
    gestureListenerArmed = true;

    const onGesture = () => {
      hasSeenUserGesture = true;
      gestureListenerArmed = false;
      removeListeners();
      if (!signal.aborted) {
        sync({ fromGesture: true, notifyOnError: false });
      }
    };

    const removeListeners = () => {
      document.removeEventListener("pointerdown", onGesture, true);
      document.removeEventListener("keydown", onGesture, true);
      document.removeEventListener("touchstart", onGesture, true);
    };

    document.addEventListener("pointerdown", onGesture, true);
    document.addEventListener("keydown", onGesture, true);
    document.addEventListener("touchstart", onGesture, true);
    signal.addEventListener("abort", removeListeners, { once: true });
  }

  function resumeIfSuspended(graph) {
    if (!graph?.audioCtx || graph.audioCtx.state !== "suspended") return;
    try {
      const p = graph.audioCtx.resume?.();
      if (p && typeof p.then === "function") {
        p.then(() => {
          if (!signal.aborted && state.status === "active") {
            setState({ audioState: graph.audioCtx.state });
          }
        }).catch(() => {
          armGestureWakeup();
        });
      }
    } catch {
      armGestureWakeup();
    }
  }

  function maybeToastFailure(reason, message, notifyOnError) {
    if (!notifyOnError || !message) return;
    const key = `${reason}:${message}`;
    if (key === lastNotifiedFailureKey) return;
    lastNotifiedFailureKey = key;
    notifyToast?.(message, "warn", 3200);
  }

  function sync({ fromGesture = false, notifyOnError = false } = {}) {
    if (signal.aborted) return state;
    if (fromGesture) hasSeenUserGesture = true;

    pruneDetachedGraphs();

    const cfg = readCurrentSettings();
    const active = isAudioBoostActive(cfg);
    const db = gainToDb(percentToGain(cfg.audioGainPct));
    const surface = ctx.player?.getMediaSurface?.();
    const video = surface?.video || ctx.player?.getVideo?.() || null;
    const pageOrigin = typeof location !== "undefined" ? location.origin : "";
    const strategy = classifyAudioSourceStrategy(video, surface, { pageOrigin });

    if (strategy === "degrade-wasm") {
      const msg = "当前直播为 H.265 WASM 软解画布，已自动停用 Web Audio 增益并直通原声";
      maybeToastFailure("wasm-canvas", msg, notifyOnError && active);
      return setState({
        status: "degraded",
        reason: "wasm-canvas",
        message: msg,
        gainPct: cfg.audioGainPct,
        db,
        compressor: cfg.audioCompressor,
        eqPreset: cfg.audioEqPreset,
      });
    }

    if (strategy === "wait-source" || !video) {
      return setState({
        status: active ? "waiting-video" : "idle",
        reason: "wait-source",
        message: active ? "等待直播流加载就绪后自动启用音频增强…" : "未启用（直通原声，零 AudioContext 开销）",
        gainPct: cfg.audioGainPct,
        db,
        compressor: cfg.audioCompressor,
        eqPreset: cfg.audioEqPreset,
      });
    }

    if (strategy === "degrade-no-audio") {
      const existing = videoBindRegistry.get(video);
      if (existing && existing.kind === "media-stream") {
        teardownGraphEntry(existing);
        maybeReleaseSharedAudioContext();
      }
      if (!active) {
        return setState({
          status: "idle",
          reason: null,
          message: "未启用（直通原声）",
          gainPct: cfg.audioGainPct,
          db: 0,
          compressor: false,
          eqPreset: "default",
        });
      }
      const msg = "当前 WebCodecs 实时流未暴露独立音频轨，已自动直通原声";
      maybeToastFailure("mediastream_no_audio", msg, notifyOnError);
      return setState({
        status: "degraded",
        reason: "mediastream_no_audio",
        message: msg,
        gainPct: cfg.audioGainPct,
        db,
        compressor: cfg.audioCompressor,
        eqPreset: cfg.audioEqPreset,
      });
    }

    if (!active) {
      const existing = videoBindRegistry.get(video);
      if (existing) {
        if (existing.kind === "media-stream") {
          teardownGraphEntry(existing);
          maybeReleaseSharedAudioContext();
        } else {
          bypassVideoGraph(video);
        }
      }
      return setState({
        status: "idle",
        reason: null,
        message: "未启用（直通原声）",
        gainPct: cfg.audioGainPct,
        db: 0,
        compressor: false,
        eqPreset: "default",
      });
    }

    if (strategy === "degrade-cors") {
      const corsInfo = {
        reason: "cors_silent",
        message: "检测到跨域无 CORS 视频源，为避免静音已自动旁路 Web Audio 增益",
      };
      videoBindRegistry.markFailed(video, corsInfo);
      maybeToastFailure(corsInfo.reason, corsInfo.message, notifyOnError);
      return setState({
        status: "degraded",
        reason: corsInfo.reason,
        message: corsInfo.message,
        gainPct: cfg.audioGainPct,
        db,
        compressor: cfg.audioCompressor,
        eqPreset: cfg.audioEqPreset,
      });
    }

    // 处理 MediaStream srcObject 替换/轨结束时先释放旧克隆轨图，以便干净重建
    const existingGraph = videoBindRegistry.get(video);
    if (
      existingGraph &&
      existingGraph.kind === "media-stream" &&
      (strategy !== "media-stream" ||
        existingGraph.boundSrcObject !== video.srcObject ||
        existingGraph.ownedAudioTrack?.readyState === "ended")
    ) {
      teardownGraphEntry(existingGraph);
      maybeReleaseSharedAudioContext();
    }

    if (strategy === "media-stream" && existingGraph && existingGraph.kind === "media-element") {
      bypassVideoGraph(video);
      const msg = "该播放器已切换为 WebCodecs 实时流，已自动直通原声";
      maybeToastFailure("stream_mode_changed", msg, notifyOnError);
      return setState({
        status: "degraded",
        reason: "stream_mode_changed",
        message: msg,
        gainPct: cfg.audioGainPct,
        db,
        compressor: cfg.audioCompressor,
        eqPreset: cfg.audioEqPreset,
      });
    }

    const prevFailure = videoBindRegistry.getFailure(video);
    if (prevFailure && prevFailure.reason !== "mediastream_no_audio") {
      maybeToastFailure(prevFailure.reason, prevFailure.message, notifyOnError);
      return setState({
        status: "degraded",
        reason: prevFailure.reason,
        message: prevFailure.message,
        gainPct: cfg.audioGainPct,
        db,
        compressor: cfg.audioCompressor,
        eqPreset: cfg.audioEqPreset,
      });
    }

    if (!videoBindRegistry.has(video) && !isUserGestureAvailable(fromGesture)) {
      armGestureWakeup();
      return setState({
        status: "waiting-gesture",
        reason: "autoplay_guard",
        message: "等待页面任意点击或按键后启用音频增强（避免影响直播自动播放）",
        gainPct: cfg.audioGainPct,
        db,
        compressor: cfg.audioCompressor,
        eqPreset: cfg.audioEqPreset,
      });
    }

    let graph;
    try {
      const bound = videoBindRegistry.getOrCreate(video, (v) =>
        strategy === "media-stream"
          ? createMediaStreamGraphForVideo(v, {
              onStreamEnded: () => {
                if (!signal.aborted) {
                  sync({ fromGesture: false, notifyOnError: false });
                }
              },
            })
          : createMediaElementGraphForVideo(v)
      );
      graph = bound.record;
    } catch (err) {
      const info = classifyBindError(err);
      if (strategy !== "media-stream") {
        videoBindRegistry.markFailed(video, info);
      }
      maybeToastFailure(info.reason, info.message, notifyOnError);
      return setState({
        status: "degraded",
        reason: info.reason,
        message: info.message,
        gainPct: cfg.audioGainPct,
        db,
        compressor: cfg.audioCompressor,
        eqPreset: cfg.audioEqPreset,
      });
    }

    applyGraphParams(graph, {
      gainPct: cfg.audioGainPct,
      compressor: cfg.audioCompressor,
      eqPreset: cfg.audioEqPreset,
    });
    resumeIfSuspended(graph);

    const preset = getEqPreset(cfg.audioEqPreset);
    const parts = [`增益 ${cfg.audioGainPct}% (+${db.toFixed(1)} dB)`];
    if (cfg.audioCompressor) parts.push("防破音压限");
    if (cfg.audioEqPreset !== "default") parts.push(`EQ: ${preset.label}`);
    if (graph.kind === "media-stream") parts.push("实时流安全音轨");

    return setState({
      status: "active",
      reason: null,
      message: `已启用：${parts.join(" · ")}`,
      gainPct: cfg.audioGainPct,
      db,
      compressor: cfg.audioCompressor,
      eqPreset: cfg.audioEqPreset,
      sourceKind: graph.kind,
      audioState: graph.audioCtx.state,
    });
  }

  function dispose() {
    // 切房卸载时：
    // - MediaStream 克隆音轨图安全拆解并恢复 <video>.muted；
    // - 仍在连的 MSE <video> 切回 100% 透明直通，绝不关闭仍在使用的 AudioContext；
    // - 清理已脱离 DOM（isConnected === false）的历史图节点，并在无在连 MediaElement 时关闭共享 AudioContext 防泄漏
    const video = ctx.player?.getVideo?.();
    if (video) {
      const existing = videoBindRegistry.get(video);
      if (existing) {
        if (existing.kind === "media-stream") {
          teardownGraphEntry(existing);
        } else if (video.isConnected === false) {
          teardownGraphEntry(existing);
        } else {
          bypassVideoGraph(video);
        }
      }
    }
    maybeReleaseSharedAudioContext();
  }

  return {
    sync,
    getState: () => state,
    dispose,
  };
}
