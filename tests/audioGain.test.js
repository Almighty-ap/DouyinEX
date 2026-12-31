import test from "node:test";
import assert from "node:assert/strict";
import {
  PLAYBACK_RATES,
  MEDIASTREAM_SPEED_UNSUPPORTED_MSG,
  MEDIASTREAM_RECALL_UNSUPPORTED_MSG,
  EQ_PRESETS,
  EQ_PRESET_KEYS,
  clampVolumeStepPct,
  clampVolume,
  formatVolumeOsd,
  computeWheelVolume,
  shouldIgnoreWheelEvent,
  isValidPlaybackRate,
  normalizePlaybackRate,
  snapPlaybackRate,
  getNextPlaybackRate,
  formatPlaybackRate,
  applyPlaybackRateSafely,
  getPlaybackCapabilities,
  formatMediaStreamRecallUnsupportedMsg,
  clampRecallStep,
  extractBufferRange,
  computeRecallSeek,
  applyRecallSeekSafely,
  clampGain,
  clampGainPercent,
  percentToGain,
  gainToPercent,
  gainToDb,
  dbToGain,
  isValidEqPreset,
  normalizeEqPreset,
  getEqPreset,
  isAudioBoostActive,
  shouldDegradeMediaSurface,
  detectPotentialCorsRestriction,
  classifyAudioSourceStrategy,
  createVideoAudioBindRegistry,
} from "../src/lib/audioGain.js";
import { createRegistry, defineModule } from "../src/core/registry.js";
import { createPlayerController } from "../src/core/player.js";
import { createStorage, createMemoryBackend } from "../src/core/storage.js";
import { createEventBus } from "../src/core/eventBus.js";
import playbackControlModule, {
  setPlaybackRate,
  performRecall,
} from "../src/packages/PlaybackControl/module.js";
import audioBoostModule from "../src/packages/AudioBoost/module.js";
import {
  createAudioBoostController,
  getEnhancedAudioStreamForVideo,
} from "../src/packages/AudioBoost/audioEngine.js";

function makeTimeRanges(pairs) {
  return {
    length: pairs.length,
    start(i) {
      if (i < 0 || i >= pairs.length) throw new RangeError("index out of range");
      return pairs[i][0];
    },
    end(i) {
      if (i < 0 || i >= pairs.length) throw new RangeError("index out of range");
      return pairs[i][1];
    },
  };
}

function makeMockElement({ tagName = "DIV", selectors = [], isContentEditable = false, attrs = {} } = {}) {
  const matchedSet = new Set(selectors);
  return {
    nodeType: 1,
    tagName,
    isContentEditable,
    getAttribute(k) {
      return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
    },
    matches(selectorList) {
      return String(selectorList)
        .split(",")
        .map((s) => s.trim())
        .some((s) => matchedSet.has(s));
    },
    closest(selectorList) {
      return this.matches(selectorList) ? this : null;
    },
  };
}

test("F023 volume step clamping, unmute-on-scroll-up, and OSD formatting", () => {
  assert.equal(clampVolumeStepPct(5), 5);
  assert.equal(clampVolumeStepPct(0), 1);
  assert.equal(clampVolumeStepPct(80), 25);
  assert.equal(clampVolumeStepPct("bad", 5), 5);
  assert.equal(clampVolume(1.5), 1);
  assert.equal(clampVolume(-0.2), 0);

  // Scroll up increases volume and auto-unmutes
  const upFromMuted = computeWheelVolume({
    currentVolume: 0.4,
    muted: true,
    deltaY: -100,
    stepPct: 5,
  });
  assert.equal(upFromMuted.muted, false);
  assert.equal(upFromMuted.volume, 0.45);
  assert.equal(upFromMuted.percent, 45);
  assert.equal(upFromMuted.changed, true);
  assert.equal(upFromMuted.osdText, "音量 45%");

  // Scroll up from muted + 0 volume wakes up to one step
  const upFromZeroMuted = computeWheelVolume({
    currentVolume: 0,
    muted: true,
    deltaY: -120,
    stepPct: 10,
  });
  assert.equal(upFromZeroMuted.muted, false);
  assert.equal(upFromZeroMuted.volume, 0.1);
  assert.equal(upFromZeroMuted.osdText, "音量 10%");

  // Scroll up clamps cleanly at 100%
  const upCap = computeWheelVolume({ currentVolume: 0.98, muted: false, deltaY: -100, stepPct: 5 });
  assert.equal(upCap.volume, 1);
  assert.equal(upCap.osdText, "音量 100%");

  // Scroll down keeps muted state untouched (never unexpectedly unmutes)
  const downMuted = computeWheelVolume({ currentVolume: 0.5, muted: true, deltaY: 100, stepPct: 5 });
  assert.equal(downMuted.muted, true);
  assert.equal(downMuted.volume, 0.45);
  assert.equal(downMuted.osdText, "静音");

  // Scroll down to 0 shows 静音
  const downZero = computeWheelVolume({ currentVolume: 0.03, muted: false, deltaY: 100, stepPct: 5 });
  assert.equal(downZero.volume, 0);
  assert.equal(downZero.osdText, "静音");

  // Zero deltaY is no-op
  const noop = computeWheelVolume({ currentVolume: 0.75, muted: false, deltaY: 0, stepPct: 5 });
  assert.equal(noop.changed, false);
  assert.equal(noop.osdText, "音量 75%");
  assert.equal(formatVolumeOsd(0.75, false), "音量 75%");
  assert.equal(formatVolumeOsd(0.75, true), "静音");
});

test("F023 wheel exclusion rules: ctrlKey, controls, chatroom, dialog, editable, outside stage", () => {
  const stageChild = makeMockElement({ tagName: "DIV" });
  const video = makeMockElement({ tagName: "VIDEO" });
  const controls = makeMockElement({ selectors: [".douyin-player-controls"] });
  const chatroom = makeMockElement({ selectors: ["#chatroom"] });
  const dialog = makeMockElement({ selectors: ['[role="dialog"]'] });
  const input = makeMockElement({ tagName: "INPUT" });
  const ceDiv = makeMockElement({ tagName: "DIV", isContentEditable: true });
  const outside = makeMockElement({ tagName: "DIV" });

  const insideSet = new Set([stageChild, video, controls, dialog, input, ceDiv]);
  const playerContainer = {
    nodeType: 1,
    matches: () => false,
    contains: (node) => insideSet.has(node),
  };

  // Normal stage wheel is handled
  assert.deepEqual(
    shouldIgnoreWheelEvent({ deltaY: -100, ctrlKey: false, target: stageChild }, { playerContainer, video }),
    { ignore: false, reason: null }
  );

  // Ctrl + wheel strictly reserved for VideoVisual zoom
  assert.equal(
    shouldIgnoreWheelEvent({ deltaY: -100, ctrlKey: true, target: stageChild }, { playerContainer, video }).reason,
    "ctrl_zoom"
  );

  // Excluded zones
  assert.equal(
    shouldIgnoreWheelEvent({ deltaY: 100, target: controls }, { playerContainer, video }).reason,
    "excluded_zone"
  );
  assert.equal(
    shouldIgnoreWheelEvent({ deltaY: 100, target: dialog }, { playerContainer, video }).reason,
    "excluded_zone"
  );
  assert.equal(
    shouldIgnoreWheelEvent(
      { deltaY: 100, target: stageChild, composedPath: () => [stageChild, chatroom, playerContainer] },
      { playerContainer, video }
    ).reason,
    "excluded_zone"
  );

  // Editable elements
  assert.equal(
    shouldIgnoreWheelEvent({ deltaY: 100, target: input }, { playerContainer, video }).reason,
    "editable"
  );
  assert.equal(
    shouldIgnoreWheelEvent({ deltaY: 100, target: ceDiv }, { playerContainer, video }).reason,
    "editable"
  );

  // Outside player stage
  assert.equal(
    shouldIgnoreWheelEvent({ deltaY: 100, target: outside }, { playerContainer, video }).reason,
    "outside_player"
  );
});

test("F013 playbackRate validation, snapping, cycling, and formatting", () => {
  assert.deepEqual([...PLAYBACK_RATES], [0.5, 0.75, 1.0, 1.25, 1.5, 2.0]);

  for (const r of PLAYBACK_RATES) {
    assert.equal(isValidPlaybackRate(r), true);
    assert.equal(normalizePlaybackRate(r), r);
  }
  assert.equal(isValidPlaybackRate(1.1), false);
  assert.equal(isValidPlaybackRate(0), false);
  assert.equal(isValidPlaybackRate(3.0), false);
  assert.equal(normalizePlaybackRate(3.0), 1.0);
  assert.equal(normalizePlaybackRate("invalid"), 1.0);

  assert.equal(snapPlaybackRate(1.3), 1.25);
  assert.equal(snapPlaybackRate(0.2), 0.5);
  assert.equal(snapPlaybackRate(4.0), 2.0);

  assert.equal(getNextPlaybackRate(1.0, 1), 1.25);
  assert.equal(getNextPlaybackRate(2.0, 1), 0.5);
  assert.equal(getNextPlaybackRate(0.5, -1), 2.0);
  assert.equal(getNextPlaybackRate(2.0, 1, { cycle: false }), 2.0);

  assert.equal(formatPlaybackRate(1.0), "1.0x");
  assert.equal(formatPlaybackRate(2.0), "2.0x");
  assert.equal(formatPlaybackRate(0.75), "0.75x");
  assert.equal(formatPlaybackRate(1.25), "1.25x");
});

test("F015 ±3s live buffer clamping: [start(0), end(len-1)-0.3], empty & short buffers", () => {
  assert.equal(clampRecallStep(3), 3);
  assert.equal(clampRecallStep(0), 1);
  assert.equal(clampRecallStep(99), 10);
  assert.equal(clampRecallStep(NaN), 3);

  // Empty buffer (e.g. WebCodecs or not buffered yet)
  const emptyRes = computeRecallSeek({
    currentTime: 20,
    deltaSec: -3,
    buffered: makeTimeRanges([]),
  });
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.reason, "empty_buffer");

  // Short buffer (< 0.5s)
  const shortRes = computeRecallSeek({
    currentTime: 10.2,
    deltaSec: -3,
    buffered: makeTimeRanges([[10.0, 10.45]]),
  });
  assert.equal(shortRes.ok, false);
  assert.equal(shortRes.reason, "short_buffer");

  // Multi-range buffer: uses start(0) and end(len - 1) - 0.3
  const multi = makeTimeRanges([
    [10.0, 15.0],
    [15.5, 25.0],
  ]);
  assert.deepEqual(extractBufferRange(multi), { start: 10, end: 25, duration: 15 });

  // Normal -3s inside range
  const backOk = computeRecallSeek({ currentTime: 22.0, deltaSec: -3, buffered: multi });
  assert.equal(backOk.ok, true);
  assert.equal(backOk.targetTime, 19.0);
  assert.equal(backOk.clamped, false);
  assert.equal(backOk.moved, true);
  assert.equal(backOk.actualDelta, -3);

  // Backward clamp at buffered.start(0)
  const backClamp = computeRecallSeek({ currentTime: 11.2, deltaSec: -3, buffered: multi });
  assert.equal(backClamp.ok, true);
  assert.equal(backClamp.targetTime, 10.0);
  assert.equal(backClamp.clamped, true);
  assert.equal(backClamp.boundary, "start");
  assert.equal(backClamp.actualDelta, -1.2);

  // Forward clamp strictly at buffered.end(len - 1) - 0.3 = 24.7
  const fwdClamp = computeRecallSeek({ currentTime: 23.0, deltaSec: 3, buffered: multi });
  assert.equal(fwdClamp.ok, true);
  assert.equal(fwdClamp.targetTime, 24.7);
  assert.equal(fwdClamp.maxTime, 24.7);
  assert.equal(fwdClamp.clamped, true);
  assert.equal(fwdClamp.boundary, "end");
  assert.equal(fwdClamp.actualDelta, 1.7);

  // Already pinned at tail margin -> moved === false
  const atTail = computeRecallSeek({ currentTime: 24.7, deltaSec: 3, buffered: multi });
  assert.equal(atTail.ok, true);
  assert.equal(atTail.moved, false);
  assert.equal(atTail.boundary, "end");
});

test("F031 gain linear/dB clamping (1.0–4.0), EQ presets, and lazy activation gate", () => {
  assert.equal(clampGain(0.2), 1.0);
  assert.equal(clampGain(1.0), 1.0);
  assert.equal(clampGain(2.5), 2.5);
  assert.equal(clampGain(8.0), 4.0);
  assert.equal(clampGain(NaN), 1.0);

  assert.equal(clampGainPercent(50), 100);
  assert.equal(clampGainPercent(250), 250);
  assert.equal(clampGainPercent(900), 400);
  assert.equal(percentToGain(250), 2.5);
  assert.equal(gainToPercent(4.0), 400);

  assert.equal(gainToDb(1.0), 0);
  assert.equal(gainToDb(2.0), 6.02);
  assert.equal(gainToDb(4.0), 12.04);
  assert.equal(dbToGain(0), 1.0);
  assert.equal(dbToGain(6.02), 2.0);
  assert.equal(dbToGain(24), 4.0);
  assert.equal(dbToGain(-10), 1.0);

  // EQ preset specs
  assert.deepEqual([...EQ_PRESET_KEYS], ["default", "voice", "bass", "night"]);
  assert.equal(EQ_PRESETS.default.label, "默认");
  assert.equal(EQ_PRESETS.voice.label, "人声清晰");
  assert.equal(EQ_PRESETS.bass.label, "低音增强");
  assert.equal(EQ_PRESETS.night.label, "夜听柔和");
  assert.equal(EQ_PRESETS.default.filters.length, 0);
  for (const key of ["voice", "bass", "night"]) {
    assert.equal(isValidEqPreset(key), true);
    const preset = getEqPreset(key);
    assert.ok(preset.filters.length >= 3);
    for (const f of preset.filters) {
      assert.ok(["highpass", "lowpass", "lowshelf", "highshelf", "peaking"].includes(f.type));
      assert.ok(Number.isFinite(f.frequency) && f.frequency > 0);
      assert.ok(Number.isFinite(f.gain));
      assert.ok(Number.isFinite(f.Q) && f.Q > 0);
    }
  }
  assert.equal(isValidEqPreset("unknown"), false);
  assert.equal(normalizeEqPreset("unknown"), "default");

  // Lazy-init activation gate
  assert.equal(
    isAudioBoostActive({ audioGainPct: 100, audioCompressor: false, audioEqPreset: "default" }),
    false
  );
  assert.equal(
    isAudioBoostActive({ audioGainPct: 105, audioCompressor: false, audioEqPreset: "default" }),
    true
  );
  assert.equal(
    isAudioBoostActive({ audioGainPct: 100, audioCompressor: true, audioEqPreset: "default" }),
    true
  );
  assert.equal(
    isAudioBoostActive({ audioGainPct: 100, audioCompressor: false, audioEqPreset: "voice" }),
    true
  );
});

test("F031 WeakMap single-bind guard, WASM/CORS degradation, and CameraCapture provider interop", () => {
  const reg = createVideoAudioBindRegistry();
  const videoA = { id: "video-a" };
  const videoB = { id: "video-b" };

  let factoryCalls = 0;
  const factory = (v) => {
    factoryCalls += 1;
    return { sourceFor: v.id, token: factoryCalls };
  };

  // Same <video> across multiple room mounts calls factory AT MOST ONCE
  const first = reg.getOrCreate(videoA, factory);
  const second = reg.getOrCreate(videoA, factory);
  const third = reg.getOrCreate(videoA, factory);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(third.created, false);
  assert.equal(first.record, second.record);
  assert.equal(factoryCalls, 1);

  // Distinct <video> gets its own single binding
  const other = reg.getOrCreate(videoB, factory);
  assert.equal(other.created, true);
  assert.equal(factoryCalls, 2);

  // Failure on SecurityError does not pollute graphMap, records failure cleanly
  const videoFail = { id: "video-cors" };
  assert.throws(() => {
    reg.getOrCreate(videoFail, () => {
      const err = new Error("CORS blocked");
      err.name = "SecurityError";
      throw err;
    });
  }, /CORS blocked/);
  assert.equal(reg.has(videoFail), false);
  reg.markFailed(videoFail, { reason: "cors", message: "CORS blocked" });
  assert.equal(reg.getFailure(videoFail).reason, "cors");
  assert.throws(() => reg.getOrCreate(null, factory), TypeError);

  // Media surface degradation checks BOTH renderMode === "wasm-canvas" and core player mode === "canvas"
  assert.equal(shouldDegradeMediaSurface({ renderMode: "wasm-canvas" }).degrade, true);
  assert.equal(shouldDegradeMediaSurface({ renderMode: "wasm-canvas" }).reason, "wasm-canvas");
  assert.equal(shouldDegradeMediaSurface({ mode: "canvas", video: {} }).degrade, true);
  assert.equal(shouldDegradeMediaSurface({ mode: "canvas", video: {} }).reason, "wasm-canvas");
  assert.equal(shouldDegradeMediaSurface({ mode: "none", video: null }).degrade, true);
  assert.equal(shouldDegradeMediaSurface({ mode: "video", video: videoA }).degrade, false);

  // Silent CORS pre-check: blob MSE passes, same-origin passes, cross-origin without crossOrigin degrades
  assert.equal(
    detectPotentialCorsRestriction({
      currentSrc: "blob:https://live.douyin.com/1234-abcd",
      pageOrigin: "https://live.douyin.com",
    }).blocked,
    false
  );
  assert.equal(
    detectPotentialCorsRestriction({
      currentSrc: "https://live.douyin.com/stream.flv",
      pageOrigin: "https://live.douyin.com",
    }).blocked,
    false
  );
  assert.equal(
    detectPotentialCorsRestriction({
      currentSrc: "https://cdn.other-domain.com/live.m3u8",
      crossOrigin: null,
      pageOrigin: "https://live.douyin.com",
    }).blocked,
    true
  );
  assert.equal(
    detectPotentialCorsRestriction({
      currentSrc: "https://cdn.other-domain.com/live.m3u8",
      crossOrigin: "anonymous",
      pageOrigin: "https://live.douyin.com",
    }).blocked,
    false
  );
});

test("Registry & AudioBoost engine integration: replaces legacy-wheel-volume, single-bind & stream provider", () => {
  // 1. Verify PlaybackControl preempts legacy-wheel-volume and declares toolbar/hotkeys cleanly
  const legacyWheel = defineModule({
    id: "legacy-wheel-volume",
    tab: "player",
    order: 20,
    routes: ["room"],
    settings: { wheelVolume: { type: "boolean", default: true } },
  });

  const registry = createRegistry([legacyWheel, playbackControlModule, audioBoostModule]);
  assert.equal(registry.isActive("playback-control"), true);
  assert.equal(registry.isActive("audio-boost"), true);
  assert.equal(registry.isPreempted("legacy-wheel-volume"), true);
  assert.equal(registry.isActive("legacy-wheel-volume"), false);

  const hotkeys = registry.getHotkeys("room");
  assert.ok(hotkeys.some((h) => h.id === "playback-control:recall-back" && h.defaultKey === "Alt+ArrowLeft"));
  assert.ok(hotkeys.some((h) => h.id === "playback-control:recall-forward" && h.defaultKey === "Alt+ArrowRight"));

  const toolbar = registry.getToolbarItems("room");
  assert.ok(toolbar.some((t) => t.id === "playback-control:speed"));
  assert.ok(toolbar.some((t) => t.id === "playback-control:speed-reset"));
  assert.ok(toolbar.some((t) => t.id === "playback-control:recall-back"));
  assert.ok(toolbar.some((t) => t.id === "audio-boost:quick"));

  // 2. Verify AudioBoost lazy-init, WeakMap single-bind across remount, & CameraCapture stream provider
  let createSourceCount = 0;
  const fakeEnhancedStream = { id: "dyex-enhanced-stream", getAudioTracks: () => [{ kind: "audio" }] };

  const makeMockNode = () => ({
    connect() {},
    disconnect() {},
    gain: { value: 1, setTargetAtTime(v) { this.value = v; } },
    threshold: { value: 0 },
    knee: { value: 0 },
    ratio: { value: 0 },
    attack: { value: 0 },
    release: { value: 0 },
    frequency: { value: 0 },
    Q: { value: 0 },
    type: "peaking",
  });

  const origAudioContext = globalThis.AudioContext;
  globalThis.AudioContext = class MockAudioContext {
    constructor() {
      this.state = "running";
      this.currentTime = 0;
      this.destination = makeMockNode();
    }
    createMediaElementSource() {
      createSourceCount += 1;
      if (createSourceCount > 1) {
        const err = new Error("HTMLMediaElement already connected");
        err.name = "InvalidStateError";
        throw err;
      }
      return makeMockNode();
    }
    createGain() { return makeMockNode(); }
    createDynamicsCompressor() { return makeMockNode(); }
    createBiquadFilter() { return makeMockNode(); }
    createMediaStreamDestination() {
      return { ...makeMockNode(), stream: fakeEnhancedStream };
    }
    resume() {
      this.state = "running";
      return Promise.resolve();
    }
    close() {
      this.state = "closed";
      return Promise.resolve();
    }
  };

  try {
    const fakeVideo = {
      nodeType: 1,
      videoWidth: 1920,
      currentSrc: "blob:https://live.douyin.com/stream-1",
      src: "blob:https://live.douyin.com/stream-1",
      srcObject: null,
      readyState: 4,
      matches: () => false,
    };
    const fakeDoc = {
      querySelector(sel) {
        if (sel.includes("video")) return fakeVideo;
        return null;
      },
    };
    const playerCtrl = createPlayerController({ doc: fakeDoc });
    const store = createStorage({
      backend: createMemoryBackend(),
      schema: registry.getSettingsSchema(),
    });
    const bus = createEventBus();

    const ac1 = new AbortController();
    const ctx1 = {
      signal: ac1.signal,
      player: playerCtrl,
      storage: store,
      eventBus: bus,
      getSettings: () => store.getSettings(),
      setSetting: (k, v) => store.setSetting(k, v),
    };

    const unreg = playerCtrl.registerAudioStreamProvider((v) => getEnhancedAudioStreamForVideo(v));
    const ctrl1 = createAudioBoostController(ctx1);

    // Default state (100%, no compressor, default EQ) => LAZY: zero AudioContext created!
    const idleState = ctrl1.sync({ fromGesture: true });
    assert.equal(idleState.status, "idle");
    assert.equal(createSourceCount, 0);
    assert.equal(playerCtrl.getEnhancedAudioStream(fakeVideo), null);

    // Boost to 250% + compressor + voice EQ => binds ONCE and exposes enhanced stream to CameraCapture
    store.setSetting("audioGainPct", 250);
    store.setSetting("audioCompressor", true);
    store.setSetting("audioEqPreset", "voice");
    const activeState = ctrl1.sync({ fromGesture: true });
    assert.equal(activeState.status, "active");
    assert.equal(createSourceCount, 1);
    assert.equal(playerCtrl.getEnhancedAudioStream(fakeVideo), fakeEnhancedStream);

    // Simulate SPA room swipe: unmount ctrl1, mount ctrl2 on the SAME reused <video> element
    ctrl1.dispose();
    ac1.abort();

    const ac2 = new AbortController();
    const ctrl2 = createAudioBoostController({ ...ctx1, signal: ac2.signal });
    const remountState = ctrl2.sync({ fromGesture: true });
    assert.equal(remountState.status, "active");
    // WeakMap guard prevented a second createMediaElementSource call!
    assert.equal(createSourceCount, 1);
    assert.equal(playerCtrl.getEnhancedAudioStream(fakeVideo), fakeEnhancedStream);

    ctrl2.dispose();
    ac2.abort();
    unreg();
  } finally {
    if (origAudioContext === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = origAudioContext;
  }
});

test("2026 WebCodecs MediaStream: playbackRate readback rejection guard, recall guard & panel status hint", () => {
  // 1. 纯函数 applyPlaybackRateSafely：MediaStream srcObject 直接拒绝，绝不写入 dataset.dyexPlaybackRate
  const msVideoRaw = {
    srcObject: { id: "webcodecs-ms" },
    dataset: { dyexPlaybackRate: "1.5" },
    get playbackRate() {
      return 1.0;
    },
    set playbackRate(_) {
      // Chromium silently ignores playbackRate writes on MediaStream
    },
  };
  const msRes = applyPlaybackRateSafely(msVideoRaw, 1.5, { streamMode: "mediastream" });
  assert.equal(msRes.applied, false);
  assert.equal(msRes.rejected, true);
  assert.equal(msRes.reason, "mediastream_unsupported");
  assert.equal(msRes.message, MEDIASTREAM_SPEED_UNSUPPORTED_MSG);
  assert.equal(msVideoRaw.dataset.dyexPlaybackRate, undefined);

  // 2. 纯函数 applyPlaybackRateSafely：无 srcObject 但浏览器静默回读钳制为 1.0（|actual - target| >= 0.05）同样拒绝
  const clampedVideo = {
    srcObject: null,
    dataset: {},
    get playbackRate() {
      return 1.0;
    },
    set playbackRate(_) {},
  };
  const clampedRes = applyPlaybackRateSafely(clampedVideo, 1.5);
  assert.equal(clampedRes.applied, false);
  assert.equal(clampedRes.rejected, true);
  assert.equal(clampedRes.reason, "rate_rejected");
  assert.equal(clampedVideo.dataset.dyexPlaybackRate, undefined);

  // 3. 纯函数 applyPlaybackRateSafely：正常 MSE <video> 成功应用并写入 dataset.dyexPlaybackRate
  const mseVideoRaw = {
    srcObject: null,
    playbackRate: 1.0,
    dataset: {},
  };
  const mseOk = applyPlaybackRateSafely(mseVideoRaw, 1.5, { streamMode: "mse" });
  assert.equal(mseOk.applied, true);
  assert.equal(mseOk.rejected, false);
  assert.equal(mseVideoRaw.playbackRate, 1.5);
  assert.equal(mseVideoRaw.dataset.dyexPlaybackRate, "1.5");

  const mseReset = applyPlaybackRateSafely(mseVideoRaw, 1.0, { streamMode: "mse" });
  assert.equal(mseReset.applied, true);
  assert.equal(mseVideoRaw.playbackRate, 1.0);
  assert.equal(mseVideoRaw.dataset.dyexPlaybackRate, undefined);

  // 4. 纯函数 computeRecallSeek：MediaStream + 空缓冲返回专属清晰提示
  const msRecallPure = computeRecallSeek({
    currentTime: 12,
    deltaSec: -3,
    buffered: makeTimeRanges([]),
    hasSrcObject: true,
    streamMode: "mediastream",
  });
  assert.equal(msRecallPure.ok, false);
  assert.equal(msRecallPure.reason, "mediastream_no_buffer");
  assert.equal(msRecallPure.message, MEDIASTREAM_RECALL_UNSUPPORTED_MSG);

  // 5. PlaybackControl 模块集成：MediaStream 拒绝倍速时不污染 storage / 不写 dataset / 不发伪造 rateChange / 弹出诚实 Toast
  const registry = createRegistry([playbackControlModule]);
  const store = createStorage({
    backend: createMemoryBackend(),
    schema: registry.getSettingsSchema(),
  });
  const bus = createEventBus();
  const rateEvents = [];
  bus.on("playback:rateChange", (e) => rateEvents.push(e));
  const toasts = [];

  const liveMsVideo = {
    nodeType: 1,
    videoWidth: 1920,
    videoHeight: 1080,
    src: "",
    currentSrc: "",
    srcObject: { id: "live-ms" },
    buffered: makeTimeRanges([]),
    currentTime: 10,
    readyState: 4,
    dataset: {},
    matches: () => false,
    get playbackRate() {
      return 1.0;
    },
    set playbackRate(_) {},
  };
  const msDoc = {
    querySelector(sel) {
      if (sel === ".douyin-player") {
        return { _player: { proxy: { coreType: "mediastream" } }, querySelectorAll: () => [] };
      }
      if (sel.includes("video")) return liveMsVideo;
      return null;
    },
  };
  const msPlayer = createPlayerController({ doc: msDoc });
  const msCtx = {
    storage: store,
    player: msPlayer,
    eventBus: bus,
    router: { getCurrentRoute: () => ({ isRoom: true }) },
    getSettings: () => store.getSettings(),
    setSetting: (k, v) => store.setSetting(k, v),
    toast: (msg, type) => toasts.push({ msg, type }),
  };

  const retRate = setPlaybackRate(msCtx, 1.5);
  assert.equal(retRate, 1.0);
  assert.equal(store.getSettings().playbackRate, 1.0);
  assert.equal(liveMsVideo.dataset.dyexPlaybackRate, undefined);
  assert.equal(rateEvents.length, 0);
  assert.equal(toasts.at(-1).msg, "当前直播为 WebCodecs 实时流，浏览器原生限制不支持倍速播放");
  assert.equal(toasts.at(-1).type, "warn");

  const recallRes = performRecall(msCtx, -1);
  assert.equal(recallRes.ok, false);
  assert.equal(recallRes.reason, "mediastream_no_buffer");
  assert.equal(toasts.at(-1).msg, "WebCodecs 实时流无本地回看缓冲，不支持 ±3s 回退");
  assert.equal(toasts.at(-1).type, "warn");

  // 6. PlaybackControl 面板在 streamMode === "mediastream" 时展示状态提示，MSE 时隐藏
  const makeNode = (tag = "div") => {
    const node = {
      tagName: tag.toUpperCase(),
      className: "",
      textContent: "",
      disabled: false,
      style: {},
      children: [],
      append(...items) {
        this.children.push(...items);
      },
      appendChild(item) {
        this.children.push(item);
        return item;
      },
      setActive() {},
    };
    return node;
  };
  const makeMockUi = () => ({
    el: (tag, attrs = {}, ...kids) => {
      const n = makeNode(tag);
      if (attrs?.className) n.className = attrs.className;
      if (attrs?.text) n.textContent = attrs.text;
      n.append(...kids);
      return n;
    },
    createSwitchRow: () => makeNode("div"),
    createSliderRow: () => makeNode("div"),
    createDivider: () => makeNode("hr"),
    createButton: ({ label = "" } = {}) => {
      const b = makeNode("button");
      b.textContent = label;
      return b;
    },
    createChip: ({ label = "" } = {}) => {
      const c = makeNode("button");
      c.textContent = label;
      return c;
    },
    createHint: (text = "") => {
      const h = makeNode("p");
      h.textContent = text;
      return h;
    },
  });

  const msPanelContainer = makeNode("div");
  const cleanupMsPanel = playbackControlModule.panel.render(msPanelContainer, {
    ...msCtx,
    ui: makeMockUi(),
    onSettingChange: () => () => {},
  });
  const msHintNode = msPanelContainer.children.find(
    (c) => typeof c.textContent === "string" && c.textContent.includes("WebCodecs 实时流")
  );
  assert.ok(msHintNode, "MediaStream 模式下应显示播放控制状态提示");
  assert.equal(msHintNode.style.display, "");
  assert.ok(msHintNode.textContent.includes("滚轮调音量"));
  cleanupMsPanel?.();

  // MSE 模式下应隐藏该提示，且正常倍速与回看均可用
  const liveMseVideo = {
    nodeType: 1,
    videoWidth: 1920,
    videoHeight: 1080,
    src: "blob:https://live.douyin.com/mse-1",
    currentSrc: "blob:https://live.douyin.com/mse-1",
    srcObject: null,
    buffered: makeTimeRanges([[0, 20]]),
    currentTime: 15,
    playbackRate: 1.0,
    readyState: 4,
    dataset: {},
    matches: () => false,
  };
  const msePlayer = createPlayerController({
    doc: {
      querySelector(sel) {
        if (sel.includes("video")) return liveMseVideo;
        return null;
      },
    },
  });
  const mseCtx = { ...msCtx, player: msePlayer };
  const msePanelContainer = makeNode("div");
  const cleanupMsePanel = playbackControlModule.panel.render(msePanelContainer, {
    ...mseCtx,
    ui: makeMockUi(),
    onSettingChange: () => () => {},
  });
  const hiddenHint = msePanelContainer.children.find(
    (c) => typeof c.textContent === "string" && c.textContent.includes("WebCodecs 实时流")
  );
  assert.equal(hiddenHint, undefined);
  cleanupMsePanel?.();

  assert.equal(setPlaybackRate(mseCtx, 1.5), 1.5);
  assert.equal(store.getSettings().playbackRate, 1.5);
  assert.equal(liveMseVideo.dataset.dyexPlaybackRate, "1.5");
  const mseRecall = performRecall(mseCtx, -1);
  assert.equal(mseRecall.ok, true);
  assert.equal(liveMseVideo.currentTime, 12);
});

test("PlaybackControl 能力探测、动态步进文案、seekable/currentTime 回读、面板控件禁用与工具栏 disabled 联动", () => {
  // 1. formatMediaStreamRecallUnsupportedMsg 与 computeRecallSeek 步进插值 + seekable 校验
  assert.equal(
    formatMediaStreamRecallUnsupportedMsg(5),
    "WebCodecs 实时流无本地回看缓冲，不支持 ±5s 回退"
  );
  const customStepRes = computeRecallSeek({
    currentTime: 20,
    deltaSec: -5,
    buffered: makeTimeRanges([]),
    hasSrcObject: true,
    streamMode: "mediastream",
  });
  assert.equal(customStepRes.ok, false);
  assert.equal(customStepRes.message, "WebCodecs 实时流无本地回看缓冲，不支持 ±5s 回退");

  const emptySeekableRes = computeRecallSeek({
    currentTime: 15,
    deltaSec: -3,
    buffered: makeTimeRanges([[0, 20]]),
    seekable: makeTimeRanges([]),
  });
  assert.equal(emptySeekableRes.ok, false);
  assert.equal(emptySeekableRes.reason, "not_seekable");

  // applyRecallSeekSafely 拦截静默忽略 currentTime 写入
  const frozenVideo = {
    get currentTime() {
      return 15;
    },
    set currentTime(_) {},
    seekable: makeTimeRanges([[0, 20]]),
  };
  assert.equal(applyRecallSeekSafely(frozenVideo, 12).rejected, true);
  assert.equal(applyRecallSeekSafely(frozenVideo, 12).reason, "seek_rejected");

  const seekableVideo = { currentTime: 15, seekable: makeTimeRanges([[0, 20]]) };
  const okSeek = applyRecallSeekSafely(seekableVideo, 12);
  assert.equal(okSeek.applied, true);
  assert.equal(okSeek.actualDelta, -3);

  // 2. getPlaybackCapabilities 分类 MSE / MediaStream / WASM / lockedVideos
  const locked = new WeakSet();
  const mseV = { src: "blob:https://live.douyin.com/1", readyState: 4, buffered: makeTimeRanges([[0, 10]]) };
  const msV = { srcObject: { id: "ms" }, readyState: 4 };
  assert.deepEqual(getPlaybackCapabilities({ mode: "video", streamMode: "mse", video: mseV }, mseV), {
    streamMode: "mse",
    canChangeSpeed: true,
    canSeek: true,
    reason: null,
  });
  assert.deepEqual(getPlaybackCapabilities({ mode: "video", streamMode: "mediastream", video: msV }, msV), {
    streamMode: "mediastream",
    canChangeSpeed: false,
    canSeek: false,
    reason: "mediastream",
  });
  assert.deepEqual(getPlaybackCapabilities({ mode: "canvas", streamMode: "wasm-canvas" }), {
    streamMode: "wasm-canvas",
    canChangeSpeed: false,
    canSeek: false,
    reason: "wasm-canvas",
  });
  locked.add(mseV);
  assert.equal(getPlaybackCapabilities({ mode: "video", video: mseV }, mseV, null, locked).canChangeSpeed, false);
  assert.equal(getPlaybackCapabilities({ mode: "video", video: mseV }, mseV, null, locked).reason, "speed_locked");

  // 3. PlaybackControl 面板在 MediaStream 下禁用倍速芯片、回看滑块与按钮，并禁用 4 个工具栏项且重置 1.0x 不弹虚假 OSD
  const registry = createRegistry([playbackControlModule]);
  const store = createStorage({ backend: createMemoryBackend(), schema: registry.getSettingsSchema() });
  const bus = createEventBus();
  const toasts = [];
  const msVideo = {
    nodeType: 1,
    videoWidth: 1920,
    videoHeight: 1080,
    srcObject: { id: "ms-cap" },
    buffered: makeTimeRanges([]),
    currentTime: 10,
    playbackRate: 1.0,
    readyState: 4,
    dataset: {},
    matches: () => false,
  };
  const msPlayer = createPlayerController({
    doc: {
      querySelector(sel) {
        if (sel === ".douyin-player") return { _player: { proxy: { coreType: "mediastream" } }, querySelectorAll: () => [] };
        if (sel.includes("video")) return msVideo;
        return null;
      },
    },
  });
  const msCtx = {
    storage: store,
    player: msPlayer,
    eventBus: bus,
    router: { getCurrentRoute: () => ({ isRoom: true }) },
    getSettings: () => store.getSettings(),
    setSetting: (k, v) => store.setSetting(k, v),
    toast: (msg, type) => toasts.push({ msg, type }),
  };

  for (const item of playbackControlModule.toolbar) {
    assert.equal(item.disabled(msCtx), true, `MediaStream 下工具栏项 ${item.id} 应禁用`);
    assert.ok(item.getTooltip(msCtx).includes("WebCodecs"));
  }

  // 点击重置 1.0x 在 MediaStream 下触发 warn 提示，不发 playback:rateChange 也不弹虚假 OSD
  const rateEvents = [];
  bus.on("playback:rateChange", (e) => rateEvents.push(e));
  assert.equal(setPlaybackRate(msCtx, 1.0), 1.0);
  assert.equal(rateEvents.length, 0);
  assert.equal(toasts.at(-1).type, "warn");

  const makeNode = (tag = "div") => ({
    tagName: tag.toUpperCase(),
    className: "",
    textContent: "",
    title: "",
    disabled: false,
    style: {},
    children: [],
    append(...items) {
      this.children.push(...items);
    },
    appendChild(item) {
      this.children.push(item);
      return item;
    },
    setActive() {},
  });
  const createdChips = [];
  const createdButtons = [];
  let recallSliderNode = null;
  const mockUi = {
    el: (tag, attrs = {}, ...kids) => {
      const n = makeNode(tag);
      if (attrs?.className) n.className = attrs.className;
      if (attrs?.text) n.textContent = attrs.text;
      n.append(...kids);
      return n;
    },
    createSwitchRow: () => makeNode("div"),
    createSliderRow: ({ key } = {}) => {
      const s = makeNode("div");
      s.input = { disabled: false };
      if (key === "recallStepSec") recallSliderNode = s;
      return s;
    },
    createDivider: () => makeNode("hr"),
    createButton: ({ label = "" } = {}) => {
      const b = makeNode("button");
      b.textContent = label;
      createdButtons.push(b);
      return b;
    },
    createChip: ({ label = "" } = {}) => {
      const c = makeNode("button");
      c.textContent = label;
      createdChips.push(c);
      return c;
    },
    createHint: (text = "") => {
      const h = makeNode("p");
      h.textContent = text;
      return h;
    },
  };

  const panelRoot = makeNode("div");
  const cleanup = playbackControlModule.panel.render(panelRoot, {
    ...msCtx,
    ui: mockUi,
    onSettingChange: () => () => {},
  });
  assert.equal(createdChips.length, PLAYBACK_RATES.length);
  assert.ok(createdChips.every((c) => c.disabled === true));
  assert.equal(recallSliderNode.input.disabled, true);
  assert.ok(createdButtons.every((b) => b.disabled === true));
  cleanup?.();
});

test("AudioBoost: classifyAudioSourceStrategy、共享单例 AudioContext 防泄漏与 MediaStream 安全克隆桥接", () => {
  // 1. classifyAudioSourceStrategy 6 种策略全覆盖
  assert.equal(classifyAudioSourceStrategy(null, { mode: "canvas" }), "degrade-wasm");
  assert.equal(classifyAudioSourceStrategy({ readyState: 0, src: "", currentSrc: "" }), "wait-source");
  assert.equal(
    classifyAudioSourceStrategy({
      srcObject: { getAudioTracks: () => [{ id: "a1", kind: "audio", readyState: "live" }] },
    }),
    "media-stream"
  );
  assert.equal(
    classifyAudioSourceStrategy({
      srcObject: { getAudioTracks: () => [] },
    }),
    "degrade-no-audio"
  );
  assert.equal(
    classifyAudioSourceStrategy(
      { currentSrc: "https://cdn.other.example/live.flv", crossOrigin: null, readyState: 2 },
      null,
      { pageOrigin: "https://live.douyin.com" }
    ),
    "degrade-cors"
  );
  assert.equal(
    classifyAudioSourceStrategy(
      { currentSrc: "blob:https://live.douyin.com/123", readyState: 4 },
      null,
      { pageOrigin: "https://live.douyin.com" }
    ),
    "media-element"
  );

  // 2. 集成测试：共享单例 AudioContext、未就绪等待、离房关闭防泄漏、MediaStream 克隆音轨不触碰 createMediaElementSource
  let ctxCreated = 0;
  let ctxClosed = 0;
  let elementSourceCalls = 0;
  let streamSourceCalls = 0;
  let lastVolumeGainNode = null;

  const makeNode = () => ({
    connect() {},
    disconnect() {},
    gain: { value: 1, setTargetAtTime(v) { this.value = v; } },
    threshold: { value: 0 },
    knee: { value: 0 },
    ratio: { value: 0 },
    attack: { value: 0 },
    release: { value: 0 },
    frequency: { value: 0 },
    Q: { value: 0 },
    type: "peaking",
  });

  const origAC = globalThis.AudioContext;
  const origMS = globalThis.MediaStream;
  globalThis.MediaStream = class FakeMS {
    constructor(tracks = []) {
      this._tracks = tracks;
    }
    getAudioTracks() {
      return this._tracks.filter((t) => t.kind === "audio");
    }
    getTracks() {
      return [...this._tracks];
    }
  };
  globalThis.AudioContext = class SingleCtxMock {
    constructor() {
      ctxCreated += 1;
      this.state = "running";
      this.currentTime = 0;
      this.destination = makeNode();
      this._gainCount = 0;
    }
    createMediaElementSource() {
      elementSourceCalls += 1;
      return makeNode();
    }
    createMediaStreamSource() {
      streamSourceCalls += 1;
      return makeNode();
    }
    createGain() {
      this._gainCount += 1;
      const g = makeNode();
      if (streamSourceCalls > 0 && this._gainCount === 1) lastVolumeGainNode = g;
      return g;
    }
    createDynamicsCompressor() { return makeNode(); }
    createBiquadFilter() { return makeNode(); }
    createMediaStreamDestination() {
      return { ...makeNode(), stream: { id: "enhanced-out", getAudioTracks: () => [{ kind: "audio", readyState: "live" }] } };
    }
    resume() { return Promise.resolve(); }
    close() {
      ctxClosed += 1;
      this.state = "closed";
      return Promise.resolve();
    }
  };

  try {
    const registry = createRegistry([audioBoostModule]);
    const store = createStorage({ backend: createMemoryBackend(), schema: registry.getSettingsSchema() });
    store.setSetting("audioGainPct", 200);

    // 2a. 未就绪空 <video> -> wait-source，零 AudioContext 创建
    const unreadyVideo = { nodeType: 1, readyState: 0, src: "", currentSrc: "", srcObject: null, isConnected: true, matches: () => false };
    let activeVideo = unreadyVideo;
    const playerCtrl = createPlayerController({ doc: { querySelector: (s) => (s.includes("video") ? activeVideo : null) } });
    const ac1 = new AbortController();
    const ctrl1 = createAudioBoostController({
      signal: ac1.signal,
      player: playerCtrl,
      getSettings: () => store.getSettings(),
    });
    assert.equal(ctrl1.sync({ fromGesture: true }).status, "waiting-video");
    assert.equal(ctxCreated, 0);

    // 2b. 两个 MSE <video> 复用同一个共享 AudioContext；脱离 DOM 后 dispose() 关闭释放
    const mseA = { nodeType: 1, videoWidth: 1920, readyState: 4, currentSrc: "blob:https://live.douyin.com/a", isConnected: true, matches: () => false };
    const mseB = { nodeType: 1, videoWidth: 1920, readyState: 4, currentSrc: "blob:https://live.douyin.com/b", isConnected: true, matches: () => false };
    activeVideo = mseA;
    assert.equal(ctrl1.sync({ fromGesture: true }).status, "active");
    activeVideo = mseB;
    assert.equal(ctrl1.sync({ fromGesture: true }).status, "active");
    assert.equal(ctxCreated, 1, "多个 <video> 应共享单一 AudioContext");
    assert.equal(elementSourceCalls, 2);

    mseA.isConnected = false;
    mseB.isConnected = false;
    ctrl1.dispose();
    ac1.abort();
    assert.equal(ctxClosed, 1, "所有绑定 <video> 脱离 DOM 后应关闭共享 AudioContext 防止泄漏");

    // 2c. WebCodecs video.srcObject 无音轨 -> degrade-no-audio，严禁调 createMediaElementSource
    const elementCallsBeforeMs = elementSourceCalls;
    const msNoAudio = {
      nodeType: 1,
      videoWidth: 1920,
      readyState: 4,
      srcObject: { getAudioTracks: () => [] },
      isConnected: true,
      matches: () => false,
    };
    activeVideo = msNoAudio;
    const ac2 = new AbortController();
    const ctrl2 = createAudioBoostController({
      signal: ac2.signal,
      player: playerCtrl,
      getSettings: () => store.getSettings(),
    });
    const noAudioState = ctrl2.sync({ fromGesture: true });
    assert.equal(noAudioState.status, "degraded");
    assert.equal(noAudioState.reason, "mediastream_no_audio");
    assert.equal(elementSourceCalls, elementCallsBeforeMs);

    // 2d. WebCodecs video.srcObject 含活跃音轨 -> 克隆音轨走 createMediaStreamSource，静音干声并桥接音量，dispose 仅停克隆轨
    let clonedStopCalls = 0;
    let origStopCalls = 0;
    const clonedTrack = {
      id: "orig-a-clone-1",
      kind: "audio",
      readyState: "live",
      stop() {
        clonedStopCalls += 1;
        this.readyState = "ended";
      },
      addEventListener() {},
      removeEventListener() {},
    };
    const origTrack = {
      id: "orig-a",
      kind: "audio",
      readyState: "live",
      clone: () => clonedTrack,
      stop() {
        origStopCalls += 1;
        this.readyState = "ended";
      },
      addEventListener() {},
      removeEventListener() {},
    };
    const volListeners = new Set();
    const msWithAudio = {
      nodeType: 1,
      videoWidth: 1920,
      readyState: 4,
      muted: false,
      volume: 0.6,
      srcObject: { getAudioTracks: () => [origTrack] },
      isConnected: true,
      matches: () => false,
      addEventListener(type, fn) { if (type === "volumechange") volListeners.add(fn); },
      removeEventListener(type, fn) { if (type === "volumechange") volListeners.delete(fn); },
    };
    activeVideo = msWithAudio;
    const msActive = ctrl2.sync({ fromGesture: true });
    assert.equal(msActive.status, "active");
    assert.equal(msActive.sourceKind, "media-stream");
    assert.equal(elementSourceCalls, elementCallsBeforeMs, "WebCodecs MediaStream 绝不能调用 createMediaElementSource");
    assert.equal(streamSourceCalls, 1);
    assert.equal(msWithAudio.muted, true, "激活 MediaStream 增益时应静音干声防止回声");
    assert.equal(lastVolumeGainNode.gain.value, 0.6);

    // 外部调低音量 -> 同步到 volumeGainNode
    msWithAudio.volume = 0.25;
    volListeners.forEach((fn) => fn());
    assert.equal(lastVolumeGainNode.gain.value, 0.25);

    // dispose 后：停止克隆轨、恢复原 muted 状态、绝不停止宿主原轨并释放共享 AudioContext
    ctrl2.dispose();
    ac2.abort();
    assert.equal(clonedStopCalls, 1);
    assert.equal(origStopCalls, 0);
    assert.equal(origTrack.readyState, "live");
    assert.equal(msWithAudio.muted, false);
    assert.equal(ctxClosed, 2);
  } finally {
    if (origAC === undefined) delete globalThis.AudioContext;
    else globalThis.AudioContext = origAC;
    if (origMS === undefined) delete globalThis.MediaStream;
    else globalThis.MediaStream = origMS;
  }
});
