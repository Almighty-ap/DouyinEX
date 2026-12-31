/**
 * F031 Web Audio 音量增强 + 防破音压限 + EQ 均衡器模块 (`audio-boost`)：
 * - 增益 100%–400%（0 dB ~ +12.04 dB）、DynamicsCompressor 防破音、4 档 BiquadFilter EQ 预设
 * - 模块级 WeakMap 严格保证单 <video> 至多 createMediaElementSource 一次
 * - 懒初始化 + 用户手势恢复（不破坏自动播放）
 * - 经 ctx.player.registerAudioStreamProvider 与 CameraCapture 零耦合互通录屏音轨
 * - H.265 WASM <canvas> 软解 / SecurityError / 无 CORS 跨域流自动降级旁路
 */

import { defineModule } from "../../core/registry.js";
import { storage as defaultStorage } from "../../core/storage.js";
import { player as defaultPlayer, isElement } from "../../core/player.js";
import { eventBus as defaultEventBus } from "../../core/eventBus.js";
import { toast as fallbackToast } from "../../common/dom.js";
import {
  GAIN_PCT_MIN,
  GAIN_PCT_MAX,
  GAIN_PCT_DEFAULT,
  EQ_PRESETS,
  EQ_PRESET_KEYS,
  clampGainPercent,
  percentToGain,
  gainToDb,
  normalizeEqPreset,
  getEqPreset,
  isAudioBoostActive,
} from "../../lib/audioGain.js";
import {
  createAudioBoostController,
  getEnhancedAudioStreamForVideo,
} from "./audioEngine.js";

let activeController = null;
const panelStateListeners = new Set();

function resolveServices(ctx) {
  return {
    storage: ctx?.storage || defaultStorage,
    player: ctx?.player || defaultPlayer,
    eventBus: ctx?.eventBus || defaultEventBus,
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

function notifyToast(ctx, msg, type = "info", duration = 2400) {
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

function broadcastState(state) {
  for (const fn of Array.from(panelStateListeners)) {
    try {
      fn(state);
    } catch {}
  }
}

function resetAudioBoost(ctx) {
  writeSetting(ctx, "audioGainPct", GAIN_PCT_DEFAULT);
  writeSetting(ctx, "audioCompressor", false);
  writeSetting(ctx, "audioEqPreset", "default");
  activeController?.sync({ fromGesture: true, notifyOnError: false });
  notifyToast(ctx, "已重置音量增强与均衡器为默认直通", "info", 1600);
}

function toggleQuickBoost(ctx) {
  const s = readSettings(ctx);
  const currentPct = clampGainPercent(s.audioGainPct, GAIN_PCT_DEFAULT);
  if (currentPct > 100) {
    writeSetting(ctx, "audioGainPct", 100);
    const st = activeController?.sync({ fromGesture: true, notifyOnError: true });
    if (st?.status !== "degraded") {
      notifyToast(ctx, "音量增益已恢复 100%", "info", 1600);
    }
  } else {
    writeSetting(ctx, "audioGainPct", 200);
    const st = activeController?.sync({ fromGesture: true, notifyOnError: true });
    if (st?.status !== "degraded") {
      notifyToast(ctx, "音量增益已开启 200% (+6.0 dB)", "success", 1800);
    }
  }
}

function formatStatusBadge(st) {
  if (!st) return "未启用";
  if (st.status === "active") {
    return st.gainPct > 100 ? `+${st.db.toFixed(1)} dB` : "处理中";
  }
  if (st.status === "waiting-gesture") return "待手势激活";
  if (st.status === "waiting-video") return "等待播放器";
  if (st.status === "degraded") return "已降级旁路";
  return "直通原声";
}

function renderAudioBoostPanel(container, ctx) {
  const ui = ctx.ui;

  // 状态行 + 重置按钮
  const statusRow = ui.el("div", { className: "dyex-row" });
  const statusLeft = ui.el("div", { className: "dyex-row-inline" });
  const statusTitle = ui.el("span", { className: "dyex-label", text: "引擎状态" });
  const statusBadge = ui.el("span", { className: "dyex-badge", text: "直通原声" });
  statusLeft.append(statusTitle, statusBadge);

  const resetBtn = ui.createButton({
    label: "重置默认",
    size: "sm",
    variant: "ghost",
    onClick: () => resetAudioBoost(ctx),
  });
  statusRow.append(statusLeft, resetBtn);

  const degradeBox = ui.el("div", { className: "dyex-error-box" });
  degradeBox.style.display = "none";

  const statusDetail = ui.createHint("");

  // 增益滑块（100%–400%，实时拖动即时生效）
  const gainSlider = ui.createSliderRow({
    key: "audioGainPct",
    label: "音量增益",
    desc: "100%–400%（最高 +12.0 dB），可超过系统 100% 音量上限",
    min: GAIN_PCT_MIN,
    max: GAIN_PCT_MAX,
    step: 5,
    unit: "%",
    livePersist: true,
    onInput: () => {
      activeController?.sync({ fromGesture: true, notifyOnError: true });
    },
    onChange: () => {
      activeController?.sync({ fromGesture: true, notifyOnError: true });
    },
  });

  // 防破音压限开关
  const compSwitch = ui.createSwitchRow({
    key: "audioCompressor",
    label: "防破音动态压限器",
    desc: "使用原生 DynamicsCompressor 抑制大增益下的削波破音",
    onChange: () => {
      activeController?.sync({ fromGesture: true, notifyOnError: true });
    },
  });

  // EQ 预设选择（4 档）
  const eqWrap = ui.el("div", { className: "dyex-row-stack" });
  const eqLabel = ui.el("span", { className: "dyex-label", text: "均衡器 (EQ) 预设" });
  const eqChipRow = ui.el("div", { className: "dyex-row-inline" });
  const eqDesc = ui.createHint("");

  const eqChips = new Map();
  const applyEqPreset = (presetId) => {
    const norm = normalizeEqPreset(presetId, "default");
    writeSetting(ctx, "audioEqPreset", norm);
    activeController?.sync({ fromGesture: true, notifyOnError: true });
  };

  for (const key of EQ_PRESET_KEYS) {
    const preset = EQ_PRESETS[key];
    const chip = ui.createChip({
      label: preset.label,
      active: normalizeEqPreset(readSettings(ctx).audioEqPreset) === key,
      title: preset.description,
      onClick: () => applyEqPreset(key),
    });
    eqChips.set(key, chip);
    eqChipRow.appendChild(chip);
  }
  eqWrap.append(eqLabel, eqChipRow, eqDesc);

  const footHint = ui.createHint(
    "仅在开启增益（>100%）、压限或 EQ 时懒创建 AudioContext；录屏时自动提供增强音轨。"
  );

  container.append(
    statusRow,
    degradeBox,
    statusDetail,
    gainSlider,
    compSwitch,
    ui.createDivider(),
    eqWrap,
    footHint
  );

  const syncUi = (engineState) => {
    const s = readSettings(ctx);
    const pct = clampGainPercent(s.audioGainPct, GAIN_PCT_DEFAULT);
    const eqKey = normalizeEqPreset(s.audioEqPreset, "default");
    const active = isAudioBoostActive(s);

    for (const [k, chip] of eqChips.entries()) {
      chip.setActive(k === eqKey);
    }
    eqDesc.textContent = getEqPreset(eqKey).description;
    resetBtn.disabled = !active;

    const st = engineState || activeController?.getState?.() || {
      status: active ? "waiting-video" : "idle",
      gainPct: pct,
      db: gainToDb(percentToGain(pct)),
      message: active ? "等待播放器就绪…" : "未启用（直通原声）",
    };

    statusBadge.textContent = formatStatusBadge(st);
    if (st.status === "degraded") {
      degradeBox.textContent = st.message;
      degradeBox.style.display = "";
      statusDetail.style.display = "none";
    } else {
      degradeBox.style.display = "none";
      statusDetail.style.display = "";
      statusDetail.textContent = st.message || "";
    }
  };

  syncUi(activeController?.getState?.());

  const onEngineState = (st) => {
    if (ctx.signal?.aborted) return;
    syncUi(st);
  };
  panelStateListeners.add(onEngineState);

  const offSettings = ctx.onSettingChange((key) => {
    if (key === "audioGainPct" || key === "audioCompressor" || key === "audioEqPreset") {
      syncUi(activeController?.getState?.());
    }
  });

  return () => {
    panelStateListeners.delete(onEngineState);
    offSettings?.();
  };
}

function mountAudioBoost(ctx) {
  const { signal } = ctx;

  const controller = createAudioBoostController(ctx, {
    onStateChange: broadcastState,
    notifyToast: (msg, type, dur) => notifyToast(ctx, msg, type, dur),
  });
  activeController = controller;

  // 注册增强音频流提供者，供 CameraCapture 录屏时零耦合取用增强音轨
  const unregAudioProvider =
    ctx.player?.registerAudioStreamProvider?.((video) => getEnhancedAudioStreamForVideo(video)) ||
    (() => {});

  // 初始检查（若未开启任何增强，不会创建 AudioContext）
  controller.sync({ fromGesture: false, notifyOnError: false });

  // 监听 <video> 挂载与播放就绪事件（处理异步加载、清晰度切换等）
  if (isAudioBoostActive(readSettings(ctx))) {
    ctx.waitFor?.(".douyin-player video", 15000)?.then((v) => {
      if (!signal.aborted && v) {
        controller.sync({ fromGesture: false, notifyOnError: false });
      }
    });
  }

  const onMediaReady = (e) => {
    if (signal.aborted || !isElement(e.target)) return;
    const video = ctx.player?.getVideo?.();
    if (!video || e.target !== video) return;
    if (isAudioBoostActive(readSettings(ctx))) {
      controller.sync({ fromGesture: false, notifyOnError: false });
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("loadedmetadata", onMediaReady, { capture: true, signal });
    document.addEventListener("playing", onMediaReady, { capture: true, signal });
    document.addEventListener("emptied", onMediaReady, { capture: true, signal });
  }

  ctx.onSettingChange((key) => {
    if (signal.aborted) return;
    if (key === "audioGainPct" || key === "audioCompressor" || key === "audioEqPreset") {
      controller.sync({ fromGesture: false, notifyOnError: false });
    }
  });

  ctx.onCleanup(() => {
    unregAudioProvider();
    controller.dispose();
    if (activeController === controller) activeController = null;
  });
}

export default defineModule({
  id: "audio-boost",
  name: "音量增强与均衡器",
  tab: "player",
  order: 35,
  routes: ["room"],
  settings: {
    audioGainPct: {
      type: "number",
      min: GAIN_PCT_MIN,
      max: GAIN_PCT_MAX,
      integer: true,
      default: GAIN_PCT_DEFAULT,
    },
    audioCompressor: { type: "boolean", default: false },
    audioEqPreset: {
      type: "enum",
      enum: EQ_PRESET_KEYS,
      default: "default",
    },
  },
  toolbar: [
    {
      id: "audio-boost:quick",
      order: 35,
      label: "音量增强",
      getLabel: (ctx) => {
        const pct = clampGainPercent(readSettings(ctx).audioGainPct, GAIN_PCT_DEFAULT);
        return pct > 100 ? `音量增强 ${pct}%` : "音量增强 200%";
      },
      getBadge: (ctx) => {
        const pct = clampGainPercent(readSettings(ctx).audioGainPct, GAIN_PCT_DEFAULT);
        return pct > 100 ? `${pct}%` : "";
      },
      title: "快捷切换 200% Web Audio 音量增强",
      isActive: (ctx) => isAudioBoostActive(readSettings(ctx)),
      onClick: (ctx) => toggleQuickBoost(ctx),
      action: (ctx) => toggleQuickBoost(ctx),
    },
  ],
  panel: {
    id: "audio-boost:panel",
    title: "音量增强与均衡器 (Web Audio)",
    tab: "player",
    order: 35,
    render: renderAudioBoostPanel,
  },
  mount: mountAudioBoost,
});
