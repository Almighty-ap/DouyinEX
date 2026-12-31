/**
 * 播放控制模块 (`playback-control`)：
 * - replaces: ["legacy-wheel-volume"]（互斥取代存量滚轮调音量，杜绝双触发）
 * - F023 增强滚轮调音量 + 画面中央半透明 OSD + 切房拦截 + 严格排除控制栏/评论区/弹窗/输入框/Ctrl+滚轮
 * - F013 倍速播放（0.5x–2.0x 面板快速切换 + 工具栏快捷轮换 + 一键重置 1.0x）
 * - F015 直播缓冲 ±3s 回看（严格钳位至 [buffered.start(0), buffered.end(len-1)-0.3] + 快捷键 Alt+←/→）
 */

import { defineModule } from "../../core/registry.js";
import { storage as defaultStorage } from "../../core/storage.js";
import { player as defaultPlayer, isElement } from "../../core/player.js";
import { eventBus as defaultEventBus } from "../../core/eventBus.js";
import { hotkey as defaultHotkey } from "../../core/hotkey.js";
import { toast as fallbackToast } from "../../common/dom.js";
import {
  VOLUME_STEP_MIN,
  VOLUME_STEP_MAX,
  VOLUME_STEP_DEFAULT,
  PLAYBACK_RATES,
  DEFAULT_PLAYBACK_RATE,
  MEDIASTREAM_SPEED_UNSUPPORTED_MSG,
  RECALL_STEP_MIN,
  RECALL_STEP_MAX,
  RECALL_STEP_DEFAULT,
  clampVolumeStepPct,
  computeWheelVolume,
  shouldIgnoreWheelEvent,
  normalizePlaybackRate,
  getNextPlaybackRate,
  formatPlaybackRate,
  applyPlaybackRateSafely,
  getPlaybackCapabilities,
  formatMediaStreamRecallUnsupportedMsg,
  clampRecallStep,
  computeRecallSeek,
  applyRecallSeekSafely,
  shouldDegradeMediaSurface,
} from "../../lib/audioGain.js";
import { createPlayerOsdController } from "./osd.js";

const HOTKEY_RECALL_BACK = "playback-control:recall-back";
const HOTKEY_RECALL_FORWARD = "playback-control:recall-forward";

let activeOsd = null;
const speedLockedVideos = new WeakSet();

function resolveServices(ctx) {
  return {
    storage: ctx?.storage || defaultStorage,
    player: ctx?.player || defaultPlayer,
    eventBus: ctx?.eventBus || defaultEventBus,
    hotkey: ctx?.hotkey || defaultHotkey,
    router: ctx?.router || null,
  };
}

function readSettings(ctx) {
  if (typeof ctx?.getSettings === "function") return ctx.getSettings() || {};
  return resolveServices(ctx).storage?.getSettings?.() || {};
}

function writeSetting(ctx, key, val) {
  if (typeof ctx?.setSetting === "function") return ctx.setSetting(key, val);
  return resolveServices(ctx).storage?.setSetting?.(key, val);
}

function notifyToast(ctx, msg, type = "info", duration = 2200) {
  if (!msg) return;
  if (typeof ctx?.toast === "function") {
    ctx.toast(msg, type, duration);
    return;
  }
  const { eventBus } = resolveServices(ctx);
  if (eventBus?.listenerCount?.("ui:toast") > 0) {
    eventBus.emit("ui:toast", { message: msg, msg, text: msg, type, duration });
    return;
  }
  fallbackToast(msg, type);
}

function showOsd(ctx, payload) {
  if (!activeOsd) return;
  const { player } = resolveServices(ctx);
  const container = player?.getPlayerContainer?.();
  if (isElement(container)) {
    activeOsd.show(container, payload);
  }
}

function getCurrentRate(ctx) {
  return normalizePlaybackRate(readSettings(ctx).playbackRate, DEFAULT_PLAYBACK_RATE);
}

function getRecallStep(ctx) {
  return clampRecallStep(readSettings(ctx).recallStepSec, RECALL_STEP_DEFAULT);
}

function isMediaStreamSurface(surface, video) {
  return Boolean(video?.srcObject) || surface?.streamMode === "mediastream";
}

function getCapabilities(ctx) {
  const { player } = resolveServices(ctx);
  const surface = player?.getMediaSurface?.();
  const video = player?.getVideo?.() || surface?.video || null;
  const proxy = player?.getPlayerProxy?.() || null;
  return {
    surface,
    video,
    proxy,
    caps: getPlaybackCapabilities(surface, video, proxy, speedLockedVideos),
  };
}

export function setPlaybackRate(ctx, rate, { silent = false } = {}) {
  const { eventBus } = resolveServices(ctx);
  const nextRate = normalizePlaybackRate(rate, DEFAULT_PLAYBACK_RATE);
  const { surface, video, caps } = getCapabilities(ctx);

  // WebCodecs 实时流（含重置 1.0x 点击）：拒绝并拦截误导性「倍速 1.0x」OSD
  if (caps.streamMode === "mediastream" || (video && !caps.canChangeSpeed)) {
    if (video?.dataset) {
      delete video.dataset.dyexPlaybackRate;
    }
    if (getCurrentRate(ctx) !== DEFAULT_PLAYBACK_RATE) {
      writeSetting(ctx, "playbackRate", DEFAULT_PLAYBACK_RATE);
    }
    if (!silent) {
      const msg =
        caps.streamMode === "wasm-canvas"
          ? "当前直播为软解画布模式，不支持倍速播放"
          : MEDIASTREAM_SPEED_UNSUPPORTED_MSG;
      notifyToast(ctx, msg, "warn", 3200);
    }
    return DEFAULT_PLAYBACK_RATE;
  }

  if (video) {
    const res = applyPlaybackRateSafely(video, nextRate, {
      streamMode: surface?.streamMode || "",
    });

    if (res.rejected) {
      if (res.reason === "rate_rejected" || res.reason === "set_error") {
        speedLockedVideos.add(video);
        eventBus?.emit?.("playback:capabilityChange");
        eventBus?.emit?.("toolbar:refresh");
      }
      if (getCurrentRate(ctx) !== DEFAULT_PLAYBACK_RATE) {
        writeSetting(ctx, "playbackRate", DEFAULT_PLAYBACK_RATE);
      }
      if (!silent) {
        notifyToast(ctx, res.message || MEDIASTREAM_SPEED_UNSUPPORTED_MSG, "warn", 3200);
      }
      return DEFAULT_PLAYBACK_RATE;
    }

    writeSetting(ctx, "playbackRate", nextRate);
    eventBus?.emit?.("playback:rateChange", { rate: nextRate, manual: true });

    if (!silent) {
      const label = formatPlaybackRate(nextRate);
      showOsd(ctx, { text: `倍速 ${label}`, kind: "speed", duration: 900 });
    }
    return nextRate;
  }

  writeSetting(ctx, "playbackRate", nextRate);
  eventBus?.emit?.("playback:rateChange", { rate: nextRate, manual: true });

  if (!silent) {
    const label = formatPlaybackRate(nextRate);
    notifyToast(ctx, `已设置播放倍速 ${label}（播放器就绪后生效）`, "info");
  }
  return nextRate;
}

function cyclePlaybackRate(ctx) {
  const cur = getCurrentRate(ctx);
  const next = getNextPlaybackRate(cur, 1, { cycle: true });
  return setPlaybackRate(ctx, next);
}

export function performRecall(ctx, direction) {
  const { router } = resolveServices(ctx);
  if (router?.getCurrentRoute && !router.getCurrentRoute()?.isRoom) {
    return { ok: false, reason: "not_room" };
  }

  const stepSec = getRecallStep(ctx);
  const deltaSec = (direction >= 0 ? 1 : -1) * stepSec;
  const { surface, video, caps } = getCapabilities(ctx);

  if (!video) {
    const degrade = shouldDegradeMediaSurface(surface);
    notifyToast(ctx, degrade.message || "未检测到活跃视频播放器，暂无法回看", "warn");
    return { ok: false, reason: "no_video" };
  }

  if (caps.streamMode === "wasm-canvas") {
    notifyToast(ctx, "当前直播为软解画布模式，不支持缓冲回看", "warn");
    return { ok: false, reason: "wasm_canvas" };
  }

  const mediaStreamActive = isMediaStreamSurface(surface, video) || caps.streamMode === "mediastream";
  const bufferedLen = Number(video.buffered?.length) || 0;
  const msRecallMsg = formatMediaStreamRecallUnsupportedMsg(stepSec);
  if (mediaStreamActive && bufferedLen === 0) {
    notifyToast(ctx, msRecallMsg, "warn", 3000);
    return {
      ok: false,
      reason: "mediastream_no_buffer",
      message: msRecallMsg,
    };
  }

  const res = computeRecallSeek({
    currentTime: video.currentTime,
    deltaSec,
    buffered: video.buffered,
    seekable: video.seekable,
    hasSrcObject: Boolean(video.srcObject),
    streamMode: surface?.streamMode || caps.streamMode || "",
  });

  if (!res.ok) {
    notifyToast(ctx, res.message, "warn");
    return res;
  }

  if (!res.moved) {
    const edgeText = res.boundary === "start" ? "已到达可回看缓冲起点" : "已处于最新直播缓冲位置";
    showOsd(ctx, { text: edgeText, kind: "recall", duration: 900 });
    notifyToast(ctx, edgeText, "info", 1600);
    return res;
  }

  const seekRes = applyRecallSeekSafely(video, res.targetTime, {
    beforeTime: video.currentTime,
  });
  if (seekRes.rejected) {
    notifyToast(
      ctx,
      mediaStreamActive
        ? msRecallMsg
        : "当前直播流拒绝时间跳转（可能为 WebCodecs 流或不可寻址）",
      "warn"
    );
    return { ok: false, reason: seekRes.reason || "seek_failed" };
  }

  const actualDelta = Number.isFinite(seekRes.actualDelta) && Math.abs(seekRes.actualDelta) >= 0.05
    ? seekRes.actualDelta
    : res.actualDelta;
  const absDelta = Math.abs(actualDelta).toFixed(1).replace(/\.0$/, "");
  const dirLabel = actualDelta < 0 ? `后退 ${absDelta}s` : `前进 ${absDelta}s`;
  const edgeSuffix = res.boundary === "start" ? " (起点)" : res.boundary === "end" ? " (最新)" : "";
  showOsd(ctx, { text: `${dirLabel}${edgeSuffix}`, kind: "recall", duration: 900 });
  return { ...res, actualDelta };
}

function getBindingComboLabel(ctx, id, fallback) {
  const { hotkey } = resolveServices(ctx);
  const rec = hotkey?.getBindings?.()?.find((b) => b.id === id);
  const combo = rec ? rec.combo : fallback;
  if (!combo) return "未绑定";
  return combo.replace("ArrowLeft", "←").replace("ArrowRight", "→");
}

function renderPlaybackPanel(container, ctx) {
  const ui = ctx.ui;
  const { eventBus } = resolveServices(ctx);

  // ==================== F023 滚轮调音量 ====================
  const wheelSwitch = ui.createSwitchRow({
    key: "wheelVolume",
    label: "播放器内滚轮调音量",
    desc: "拦截直播间上下切房，向上滚自动取消静音（排除控制栏/评论区/弹窗/Ctrl+滚轮）",
  });

  const stepSlider = ui.createSliderRow({
    key: "wheelVolumeStep",
    label: "滚轮音量步进",
    min: VOLUME_STEP_MIN,
    max: VOLUME_STEP_MAX,
    step: 1,
    unit: "%",
  });

  const osdSwitch = ui.createSwitchRow({
    key: "wheelVolumeOsd",
    label: "画面中央音量提示 (OSD)",
    desc: "滚轮调节音量、切倍速或回看时在播放器中央显示半透明胶囊提示",
  });

  const streamModeHint = ui.createHint("");
  streamModeHint.style.display = "none";
  streamModeHint.style.color = "var(--dyex-warn, #f59e0b)";

  container.append(wheelSwitch, stepSlider, osdSwitch, ui.createDivider(), streamModeHint);

  // ==================== F013 播放倍速 ====================
  const speedHeader = ui.el("div", { className: "dyex-row" });
  const speedTitleWrap = ui.el("div", { className: "dyex-row-inline" });
  const speedLabel = ui.el("span", { className: "dyex-label", text: "播放倍速" });
  const speedBadge = ui.el("span", {
    className: "dyex-badge",
    text: formatPlaybackRate(getCurrentRate(ctx)),
  });
  speedTitleWrap.append(speedLabel, speedBadge);

  const resetSpeedBtn = ui.createButton({
    label: "重置 1.0x",
    size: "sm",
    variant: "ghost",
    onClick: () => {
      setPlaybackRate(ctx, 1.0);
      syncCapabilitiesUi();
    },
  });
  speedHeader.append(speedTitleWrap, resetSpeedBtn);

  const chipRow = ui.el("div", { className: "dyex-row-inline" });
  const chipMap = new Map();
  for (const rate of PLAYBACK_RATES) {
    const chip = ui.createChip({
      label: formatPlaybackRate(rate),
      active: Math.abs(getCurrentRate(ctx) - rate) < 1e-6,
      title: `切换播放速度为 ${formatPlaybackRate(rate)}`,
      onClick: () => {
        setPlaybackRate(ctx, rate);
        syncCapabilitiesUi();
      },
    });
    chipMap.set(rate, chip);
    chipRow.appendChild(chip);
  }

  container.append(speedHeader, chipRow, ui.createDivider());

  // ==================== F015 直播缓冲 ±N 秒回看 ====================
  const recallHeader = ui.el("div", { className: "dyex-row" });
  const recallTitleWrap = ui.el("div", { className: "dyex-row-inline" });
  const recallTitle = ui.el("span", { className: "dyex-label", text: "直播缓冲回看" });
  const recallBadge = ui.el("span", { className: "dyex-badge", text: "" });
  recallBadge.style.display = "none";
  recallTitleWrap.append(recallTitle, recallBadge);
  recallHeader.append(recallTitleWrap);

  const recallSlider = ui.createSliderRow({
    key: "recallStepSec",
    label: "直播回看步进",
    desc: "在当前缓冲内安全快退/快进（保留 0.3s 尾部余量）",
    min: RECALL_STEP_MIN,
    max: RECALL_STEP_MAX,
    step: 1,
    unit: "秒",
  });

  const backBtn = ui.createButton({
    label: "",
    onClick: () => performRecall(ctx, -1),
  });
  const forwardBtn = ui.createButton({
    label: "",
    onClick: () => performRecall(ctx, 1),
  });

  const syncRecallButtons = () => {
    const step = getRecallStep(ctx);
    const backKey = getBindingComboLabel(ctx, HOTKEY_RECALL_BACK, "Alt+ArrowLeft");
    const fwdKey = getBindingComboLabel(ctx, HOTKEY_RECALL_FORWARD, "Alt+ArrowRight");
    backBtn.textContent = `⏪ 后退 ${step}s (${backKey})`;
    forwardBtn.textContent = `⏩ 前进 ${step}s (${fwdKey})`;
  };

  const syncSpeedUi = (rate, caps) => {
    const norm = normalizePlaybackRate(rate, DEFAULT_PLAYBACK_RATE);
    const speedBlocked = Boolean(caps && !caps.canChangeSpeed && caps.reason !== "no_video");
    const isMs = caps?.streamMode === "mediastream";

    if (speedBlocked) {
      speedBadge.textContent = isMs
        ? "实时流不可用"
        : caps.streamMode === "wasm-canvas"
          ? "软解不可用"
          : "浏览器限制";
      speedBadge.style.background = "rgba(245, 158, 11, 0.16)";
      speedBadge.style.color = "#fcd34d";
      speedBadge.style.border = "1px solid rgba(251, 191, 36, 0.35)";
    } else {
      speedBadge.textContent = formatPlaybackRate(norm);
      speedBadge.style.background = "";
      speedBadge.style.color = "";
      speedBadge.style.border = "";
    }

    for (const [r, chip] of chipMap.entries()) {
      chip.setActive(!speedBlocked && Math.abs(r - norm) < 1e-6);
      chip.disabled = speedBlocked;
      chip.title = speedBlocked
        ? isMs
          ? MEDIASTREAM_SPEED_UNSUPPORTED_MSG
          : "当前直播流不支持倍速播放"
        : `切换播放速度为 ${formatPlaybackRate(r)}`;
    }
    resetSpeedBtn.disabled = speedBlocked || Math.abs(norm - 1.0) < 1e-6;
  };

  const syncCapabilitiesUi = () => {
    const { caps } = getCapabilities(ctx);
    const isMs = caps.streamMode === "mediastream";
    const isWasm = caps.streamMode === "wasm-canvas";
    const seekBlocked = !caps.canSeek && caps.reason !== "no_video";

    if (isMs) {
      streamModeHint.textContent =
        "当前直播为 WebCodecs 实时流 (MediaStream)：滚轮调音量正常可用，受浏览器原生限制暂不支持倍速播放与缓冲回看。";
      streamModeHint.style.display = "";
    } else if (isWasm) {
      streamModeHint.textContent =
        "当前直播为软解画布模式：滚轮调音量正常可用，暂不支持倍速播放与缓冲回看。";
      streamModeHint.style.display = "";
    } else {
      streamModeHint.textContent = "";
      streamModeHint.style.display = "none";
    }

    syncSpeedUi(getCurrentRate(ctx), caps);

    if (seekBlocked) {
      recallBadge.textContent = isMs ? "实时流不可用" : isWasm ? "软解不可用" : "不可寻址";
      recallBadge.style.display = "";
      recallBadge.style.background = "rgba(245, 158, 11, 0.16)";
      recallBadge.style.color = "#fcd34d";
      recallBadge.style.border = "1px solid rgba(251, 191, 36, 0.35)";
    } else {
      recallBadge.textContent = "";
      recallBadge.style.display = "none";
    }

    if (recallSlider?.input) {
      recallSlider.input.disabled = seekBlocked;
    }
    backBtn.disabled = seekBlocked;
    forwardBtn.disabled = seekBlocked;
    const seekTip = seekBlocked
      ? isMs
        ? formatMediaStreamRecallUnsupportedMsg(getRecallStep(ctx))
        : "当前直播流不支持缓冲回看"
      : "";
    backBtn.title = seekTip;
    forwardBtn.title = seekTip;
  };

  syncRecallButtons();
  syncCapabilitiesUi();

  const recallBtnGrid = ui.el("div", { className: "dyex-grid-2" }, backBtn, forwardBtn);
  const recallHint = ui.createHint(
    "提示：缓冲回看仅适用于 MSE 视频流，快捷键可在「系统与配置」自定义。"
  );

  container.append(recallHeader, recallSlider, recallBtnGrid, recallHint);

  const onMediaEvent = () => {
    if (ctx.signal?.aborted) return;
    syncCapabilitiesUi();
  };
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("loadedmetadata", onMediaEvent, true);
    document.addEventListener("playing", onMediaEvent, true);
  }
  const offRoute = eventBus?.on?.("routeChange", syncCapabilitiesUi, { signal: ctx.signal });
  const offCap = eventBus?.on?.("playback:capabilityChange", syncCapabilitiesUi, {
    signal: ctx.signal,
  });

  const offSettings = ctx.onSettingChange((key, val) => {
    if (key === "playbackRate") syncSpeedUi(val, getCapabilities(ctx).caps);
    if (key === "recallStepSec" || key === "hotkeyRecallBack" || key === "hotkeyRecallForward") {
      syncRecallButtons();
      syncCapabilitiesUi();
    }
  });

  return () => {
    if (typeof document !== "undefined" && typeof document.removeEventListener === "function") {
      document.removeEventListener("loadedmetadata", onMediaEvent, true);
      document.removeEventListener("playing", onMediaEvent, true);
    }
    offRoute?.();
    offCap?.();
    offSettings?.();
  };
}

function mountPlaybackControl(ctx) {
  const { signal } = ctx;
  const osd = createPlayerOsdController(ctx);
  activeOsd = osd;

  // 1. F023 滚轮调音量（捕获阶段拦截切房，严格排除非播放舞台与 Ctrl+滚轮）
  const onWheel = (e) => {
    const settings = readSettings(ctx);
    if (!settings.wheelVolume) return;

    const playerContainer = ctx.player?.getPlayerContainer?.();
    const video = ctx.player?.getVideo?.();
    const check = shouldIgnoreWheelEvent(e, { playerContainer, video });
    if (check.ignore) return;

    e.preventDefault();
    e.stopPropagation();

    const stepPct = clampVolumeStepPct(settings.wheelVolumeStep, VOLUME_STEP_DEFAULT);
    const res = computeWheelVolume({
      currentVolume: video.volume,
      muted: video.muted,
      deltaY: e.deltaY,
      stepPct,
    });

    try {
      video.muted = res.muted;
      video.volume = res.volume;
    } catch {}

    if (settings.wheelVolumeOsd !== false) {
      osd.show(playerContainer, {
        text: res.osdText,
        kind: res.muted || res.volume <= 0 ? "muted" : "volume",
        percent: res.percent,
        duration: 900,
      });
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("wheel", onWheel, { passive: false, capture: true, signal });
  }

  // 2. F013 播放倍速在房间内重载/切画质后保持用户所选非 1.0x 倍速（WebCodecs MediaStream 拒绝时自动清零防误触 SyncTimePro）
  let lastCapSig = "";
  const notifyCapabilityIfChanged = () => {
    const { caps } = getCapabilities(ctx);
    const sig = `${caps.streamMode}|${caps.canChangeSpeed}|${caps.canSeek}|${caps.reason || ""}`;
    if (sig !== lastCapSig) {
      lastCapSig = sig;
      ctx.eventBus?.emit?.("playback:capabilityChange", caps);
      ctx.eventBus?.emit?.("toolbar:refresh");
    }
  };

  const syncSavedRateToVideo = () => {
    if (signal.aborted) return;
    const desired = getCurrentRate(ctx);
    const surface = ctx.player?.getMediaSurface?.();
    const video = ctx.player?.getVideo?.() || surface?.video || null;
    notifyCapabilityIfChanged();
    if (!video) return;
    if (desired !== DEFAULT_PLAYBACK_RATE) {
      const res = applyPlaybackRateSafely(video, desired, {
        streamMode: surface?.streamMode || "",
      });
      if (res.rejected) {
        if (res.reason === "rate_rejected" || res.reason === "set_error") {
          speedLockedVideos.add(video);
          notifyCapabilityIfChanged();
        }
        writeSetting(ctx, "playbackRate", DEFAULT_PLAYBACK_RATE);
      }
    }
  };

  syncSavedRateToVideo();
  ctx.waitFor?.(".douyin-player video", 15000)?.then((v) => {
    if (!signal.aborted && v) syncSavedRateToVideo();
  });

  const onMediaReady = (e) => {
    if (signal.aborted || !isElement(e.target)) return;
    const surface = ctx.player?.getMediaSurface?.();
    const video = ctx.player?.getVideo?.() || surface?.video || null;
    if (!video || e.target !== video) return;
    notifyCapabilityIfChanged();
    const desired = getCurrentRate(ctx);
    if (desired !== DEFAULT_PLAYBACK_RATE && Math.abs((video.playbackRate || 1) - desired) > 1e-4) {
      const res = applyPlaybackRateSafely(video, desired, {
        streamMode: surface?.streamMode || "",
      });
      if (res.rejected) {
        if (res.reason === "rate_rejected" || res.reason === "set_error") {
          speedLockedVideos.add(video);
          notifyCapabilityIfChanged();
        }
        writeSetting(ctx, "playbackRate", DEFAULT_PLAYBACK_RATE);
      }
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("loadedmetadata", onMediaReady, { capture: true, signal });
    document.addEventListener("playing", onMediaReady, { capture: true, signal });
  }

  // 3. 响应外部或跨标签页设置同步
  ctx.onSettingChange((key, val) => {
    if (signal.aborted) return;
    if (key === "playbackRate") {
      const surface = ctx.player?.getMediaSurface?.();
      const video = ctx.player?.getVideo?.() || surface?.video || null;
      if (!video) return;
      const normalized = normalizePlaybackRate(val, DEFAULT_PLAYBACK_RATE);
      const res = applyPlaybackRateSafely(video, normalized, {
        streamMode: surface?.streamMode || "",
      });
      if (res.rejected && normalized !== DEFAULT_PLAYBACK_RATE) {
        writeSetting(ctx, "playbackRate", DEFAULT_PLAYBACK_RATE);
      }
    } else if (key === "hotkeyRecallBack") {
      ctx.hotkey?.rebind?.(HOTKEY_RECALL_BACK, val || "");
    } else if (key === "hotkeyRecallForward") {
      ctx.hotkey?.rebind?.(HOTKEY_RECALL_FORWARD, val || "");
    }
  });

  ctx.onCleanup(() => {
    if (activeOsd === osd) activeOsd = null;
    osd.dispose();
  });
}

export default defineModule({
  id: "playback-control",
  name: "播放控制",
  tab: "player",
  order: 20,
  routes: ["room"],
  replaces: ["legacy-wheel-volume"],
  settings: {
    wheelVolume: { type: "boolean", default: true },
    wheelVolumeStep: {
      type: "number",
      min: VOLUME_STEP_MIN,
      max: VOLUME_STEP_MAX,
      integer: true,
      default: VOLUME_STEP_DEFAULT,
    },
    wheelVolumeOsd: { type: "boolean", default: true },
    playbackRate: {
      type: "number",
      min: 0.5,
      max: 2.0,
      integer: false,
      default: DEFAULT_PLAYBACK_RATE,
      normalize: (v) => normalizePlaybackRate(v, DEFAULT_PLAYBACK_RATE),
    },
    recallStepSec: {
      type: "number",
      min: RECALL_STEP_MIN,
      max: RECALL_STEP_MAX,
      integer: true,
      default: RECALL_STEP_DEFAULT,
    },
    hotkeyRecallBack: { type: "string", default: "Alt+ArrowLeft" },
    hotkeyRecallForward: { type: "string", default: "Alt+ArrowRight" },
  },
  toolbar: [
    {
      id: "playback-control:speed",
      order: 20,
      label: "倍速切换",
      getLabel: (ctx) => `倍速 ${formatPlaybackRate(getCurrentRate(ctx))}`,
      getBadge: (ctx) => {
        const { caps } = getCapabilities(ctx);
        if (!caps.canChangeSpeed && caps.reason !== "no_video") {
          return caps.streamMode === "mediastream" ? "实时流" : "不可用";
        }
        return formatPlaybackRate(getCurrentRate(ctx));
      },
      disabled: (ctx) => {
        const { caps } = getCapabilities(ctx);
        return !caps.canChangeSpeed && caps.reason !== "no_video";
      },
      getTooltip: (ctx) => {
        const { caps } = getCapabilities(ctx);
        if (!caps.canChangeSpeed && caps.reason !== "no_video") {
          return caps.streamMode === "mediastream"
            ? MEDIASTREAM_SPEED_UNSUPPORTED_MSG
            : "当前直播流不支持倍速播放";
        }
        return "点击循环切换倍速（0.5x–2.0x）";
      },
      title: "点击循环切换倍速（0.5x–2.0x）",
      isActive: (ctx) => {
        const { caps } = getCapabilities(ctx);
        return caps.canChangeSpeed && Math.abs(getCurrentRate(ctx) - 1.0) > 1e-6;
      },
      onClick: (ctx) => cyclePlaybackRate(ctx),
      action: (ctx) => cyclePlaybackRate(ctx),
    },
    {
      id: "playback-control:speed-reset",
      order: 21,
      label: "重置 1.0x",
      disabled: (ctx) => {
        const { caps } = getCapabilities(ctx);
        return !caps.canChangeSpeed && caps.reason !== "no_video";
      },
      getTooltip: (ctx) => {
        const { caps } = getCapabilities(ctx);
        if (!caps.canChangeSpeed && caps.reason !== "no_video") {
          return caps.streamMode === "mediastream"
            ? MEDIASTREAM_SPEED_UNSUPPORTED_MSG
            : "当前直播流不支持倍速播放";
        }
        return "恢复 1.0x 正常播放速度";
      },
      title: "恢复 1.0x 正常播放速度",
      onClick: (ctx) => setPlaybackRate(ctx, 1.0),
      action: (ctx) => setPlaybackRate(ctx, 1.0),
    },
    {
      id: "playback-control:recall-back",
      order: 22,
      label: "回看 -3s",
      getLabel: (ctx) => `回看 -${getRecallStep(ctx)}s`,
      getBadge: (ctx) => {
        const { caps } = getCapabilities(ctx);
        return !caps.canSeek && caps.reason !== "no_video" && caps.streamMode === "mediastream"
          ? "实时流"
          : "";
      },
      disabled: (ctx) => {
        const { caps } = getCapabilities(ctx);
        return !caps.canSeek && caps.reason !== "no_video";
      },
      getTooltip: (ctx) => {
        const { caps } = getCapabilities(ctx);
        if (!caps.canSeek && caps.reason !== "no_video") {
          return caps.streamMode === "mediastream"
            ? formatMediaStreamRecallUnsupportedMsg(getRecallStep(ctx))
            : "当前直播流不支持缓冲回看";
        }
        return "在直播缓冲内后退指定秒数（Alt+←）";
      },
      title: "在直播缓冲内后退指定秒数（Alt+←）",
      onClick: (ctx) => performRecall(ctx, -1),
      action: (ctx) => performRecall(ctx, -1),
    },
    {
      id: "playback-control:recall-forward",
      order: 23,
      label: "前进 +3s",
      getLabel: (ctx) => `前进 +${getRecallStep(ctx)}s`,
      getBadge: (ctx) => {
        const { caps } = getCapabilities(ctx);
        return !caps.canSeek && caps.reason !== "no_video" && caps.streamMode === "mediastream"
          ? "实时流"
          : "";
      },
      disabled: (ctx) => {
        const { caps } = getCapabilities(ctx);
        return !caps.canSeek && caps.reason !== "no_video";
      },
      getTooltip: (ctx) => {
        const { caps } = getCapabilities(ctx);
        if (!caps.canSeek && caps.reason !== "no_video") {
          return caps.streamMode === "mediastream"
            ? formatMediaStreamRecallUnsupportedMsg(getRecallStep(ctx))
            : "当前直播流不支持缓冲回看";
        }
        return "在直播缓冲内前进指定秒数（Alt+→）";
      },
      title: "在直播缓冲内前进指定秒数（Alt+→）",
      onClick: (ctx) => performRecall(ctx, 1),
      action: (ctx) => performRecall(ctx, 1),
    },
  ],
  hotkeys: [
    {
      id: HOTKEY_RECALL_BACK,
      label: "直播回看后退",
      description: "在直播缓冲内后退指定秒数（默认 3 秒）",
      defaultKey: "Alt+ArrowLeft",
      settingKey: "hotkeyRecallBack",
      handler: (services) => performRecall(services, -1),
    },
    {
      id: HOTKEY_RECALL_FORWARD,
      label: "直播回看前进",
      description: "在直播缓冲内前进指定秒数（默认 3 秒）",
      defaultKey: "Alt+ArrowRight",
      settingKey: "hotkeyRecallForward",
      handler: (services) => performRecall(services, 1),
    },
  ],
  panel: {
    id: "playback-control:panel",
    title: "播放控制（音量 / 倍速 / 回看）",
    tab: "player",
    order: 20,
    render: renderPlaybackPanel,
  },
  mount: mountPlaybackControl,
});
