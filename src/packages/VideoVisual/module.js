/**
 * 画面与滤镜模块声明（`video-visual`，tab: "player", order: 25, routes: ["room"]）：
 * - F016 影院模式 / 画面比例适配（default / cinema 2.39:1 / cover / fill + 竖屏保护提示）
 * - F017 色彩调节（亮度 / 对比度 / 饱和度 / 色相）+ 8 套精选预设
 * - F018 水平镜像 & 90° 旋转（自动按容器宽高比缩放防裁切）
 * - F021 Ctrl+滚轮光标锚点缩放（1.0x–5.0x）+ Ctrl+左键拖拽平移 + 双击复位
 * - 向 `VideoToolbar` 声明快捷按钮（镜像 / 旋转 90° / 重置画面）
 */

import { defineModule } from "../../core/registry.js";
import { storage as defaultStorage } from "../../core/storage.js";
import {
  FIT_MODES,
  FIT_MODE_IDS,
  FILTER_PRESETS,
  FILTER_PRESET_IDS,
  ZOOM_MIN,
  ZOOM_MAX,
  normalizeRotation,
  stepRotation,
  resolveFilterPreset,
} from "../../lib/videoVisual.js";
import {
  mountVideoVisual,
  getActiveVideoVisual,
  subscribeActiveVideoVisual,
} from "./VideoVisual.js";

function readSettings(ctx) {
  if (typeof ctx?.getSettings === "function") return ctx.getSettings() || {};
  if (typeof ctx?.storage?.getSettings === "function") return ctx.storage.getSettings() || {};
  return defaultStorage.getSettings() || {};
}

function writeSetting(ctx, key, val) {
  if (typeof ctx?.setSetting === "function") return ctx.setSetting(key, val);
  if (typeof ctx?.storage?.setSetting === "function") return ctx.storage.setSetting(key, val);
  return defaultStorage.setSetting(key, val);
}

function writeSettingsBatch(ctx, patch) {
  if (typeof ctx?.setSettings === "function") return ctx.setSettings(patch);
  if (typeof ctx?.storage?.setSettings === "function") return ctx.storage.setSettings(patch);
  if (typeof defaultStorage?.setSettings === "function" && !ctx?.setSetting && !ctx?.storage?.setSetting) {
    return defaultStorage.setSettings(patch);
  }
  for (const [k, v] of Object.entries(patch)) {
    writeSetting(ctx, k, v);
  }
  return readSettings(ctx);
}

function triggerFlip(ctx) {
  const ctrl = getActiveVideoVisual();
  if (ctrl) return ctrl.toggleFlipX();
  const next = !readSettings(ctx).videoFlipX;
  writeSetting(ctx, "videoFlipX", next);
  return next;
}

function triggerRotate90(ctx) {
  const ctrl = getActiveVideoVisual();
  if (ctrl) return ctrl.rotateBy(90);
  const next = stepRotation(readSettings(ctx).videoRotate, 90);
  writeSetting(ctx, "videoRotate", next);
  return next;
}

function triggerResetAll(ctx) {
  const ctrl = getActiveVideoVisual();
  if (ctrl) {
    ctrl.resetAll();
    return;
  }
  const def = resolveFilterPreset("default");
  writeSettingsBatch(ctx, {
    videoFitMode: "default",
    videoFitForceVertical: false,
    videoFlipX: false,
    videoRotate: 0,
    videoBrightness: def.brightness,
    videoContrast: def.contrast,
    videoSaturate: def.saturate,
    videoHue: def.hue,
    videoGrayscale: def.grayscale,
    videoSepia: def.sepia,
    videoFilterPreset: "default",
  });
}

function renderPanel(container, ctx) {
  const ui = ctx.ui;
  const ctrl = getActiveVideoVisual();

  // ==================== F016: 画面比例与影院模式 ====================
  const fitRow = ui.createSelectRow({
    label: "画面比例与裁切",
    desc: "仅作用于视频表面，不影响悬浮弹幕层",
    key: "videoFitMode",
    options: FIT_MODES.map((m) => ({ value: m.id, label: m.label })),
    onChange(val) {
      const active = getActiveVideoVisual();
      if (active) active.setFitMode(val, { userInitiated: true });
    },
  });
  container.appendChild(fitRow);

  const verticalNotice = ui.createHint("");
  verticalNotice.style.display = "none";
  verticalNotice.style.color = "var(--dyex-warn, #f59e0b)";
  container.appendChild(verticalNotice);

  const verticalForceRow = ui.createSwitchRow({
    label: "竖屏直播强制应用比例",
    desc: "默认开启保护，避免竖屏房间被自动拉伸/裁切",
    key: "videoFitForceVertical",
  });
  verticalForceRow.style.display = "none";
  container.appendChild(verticalForceRow);

  const fitActionRow = ui.el(
    "div",
    { className: "dyex-row-inline" },
    ui.createButton({
      label: "重置比例",
      size: "sm",
      onClick() {
        const active = getActiveVideoVisual();
        if (active) active.resetFit();
        else {
          writeSettingsBatch(ctx, {
            videoFitMode: "default",
            videoFitForceVertical: false,
          });
        }
        ctx.toast?.("已恢复默认画面比例", "info");
      },
    })
  );
  container.appendChild(fitActionRow);
  container.appendChild(ui.createDivider());

  // ==================== F018 + F021: 镜像、旋转与光标锚点缩放 ====================
  const flipRow = ui.createSwitchRow({
    label: "水平镜像",
    desc: "左右翻转画面（适配自拍/舞蹈视角）",
    key: "videoFlipX",
  });
  container.appendChild(flipRow);

  const rotateLabel = ui.el("span", { className: "dyex-label", text: "画面旋转" });
  const rotateChips = new Map();
  const rotateGroup = ui.el("div", { className: "dyex-row-inline" });

  for (const deg of [0, 90, 180, 270]) {
    const chip = ui.createChip({
      label: `${deg}°`,
      active: normalizeRotation(readSettings(ctx).videoRotate) === deg,
      onClick() {
        const active = getActiveVideoVisual();
        if (active) active.setRotate(deg);
        else writeSetting(ctx, "videoRotate", deg);
      },
    });
    rotateChips.set(deg, chip);
    rotateGroup.appendChild(chip);
  }
  const rotateStepBtn = ui.createButton({
    label: "+90°",
    size: "sm",
    title: "顺时针旋转 90°",
    onClick() {
      triggerRotate90(ctx);
    },
  });
  rotateGroup.appendChild(rotateStepBtn);

  const rotateRow = ui.el("div", { className: "dyex-row" }, rotateLabel, rotateGroup);
  container.appendChild(rotateRow);

  const zoomSwitchRow = ui.createSwitchRow({
    label: "Ctrl + 滚轮缩放 / 拖拽平移",
    desc: "仅在播放器画面内拦截（1.0x–5.0x），双击画面快速复位",
    key: "videoZoomEnabled",
  });
  container.appendChild(zoomSwitchRow);

  const initZoom = ctrl ? ctrl.getSnapshot().zoom : ZOOM_MIN;
  const zoomSliderRow = ui.createSliderRow({
    label: "当前缩放倍率",
    min: ZOOM_MIN,
    max: ZOOM_MAX,
    step: 0.05,
    value: initZoom,
    formatValue: (v) => `${Number(v).toFixed(2)}x`,
    onInput(v) {
      getActiveVideoVisual()?.setZoom(v);
    },
    onChange(v) {
      getActiveVideoVisual()?.setZoom(v, { showFeedback: true });
    },
  });
  container.appendChild(zoomSliderRow);

  const transformStatus = ui.createHint("");
  const transformResetBtn = ui.createButton({
    label: "重置变换 (1x / 0°)",
    size: "sm",
    onClick() {
      const active = getActiveVideoVisual();
      if (active) active.resetTransform();
      else {
        writeSettingsBatch(ctx, {
          videoFlipX: false,
          videoRotate: 0,
        });
      }
      zoomSliderRow.setValue(ZOOM_MIN);
      ctx.toast?.("已重置缩放、旋转与镜像", "info");
    },
  });
  container.appendChild(
    ui.el("div", { className: "dyex-row" }, transformStatus, transformResetBtn)
  );
  container.appendChild(ui.createDivider());

  // ==================== F017: 色彩调节与精选预设 ====================
  const presetHeader = ui.el(
    "div",
    { className: "dyex-row" },
    ui.el("span", { className: "dyex-label", text: "色彩滤镜预设" }),
    ui.el("span", { className: "dyex-desc", text: "仅作用于视频，不影响弹幕" })
  );
  container.appendChild(presetHeader);

  const presetWrap = ui.el("div", { className: "dyex-row-inline" });
  const presetChips = new Map();
  const currentPreset = readSettings(ctx).videoFilterPreset || "default";

  for (const preset of FILTER_PRESETS) {
    const chip = ui.createChip({
      label: preset.label,
      active: currentPreset === preset.id,
      onClick() {
        const active = getActiveVideoVisual();
        if (active) {
          active.applyFilterPreset(preset.id);
        } else {
          const resolved = resolveFilterPreset(preset.id);
          writeSettingsBatch(ctx, {
            videoBrightness: resolved.brightness,
            videoContrast: resolved.contrast,
            videoSaturate: resolved.saturate,
            videoHue: resolved.hue,
            videoGrayscale: resolved.grayscale,
            videoSepia: resolved.sepia,
            videoFilterPreset: resolved.preset,
          });
        }
      },
    });
    presetChips.set(preset.id, chip);
    presetWrap.appendChild(chip);
  }
  container.appendChild(presetWrap);

  const brightnessRow = ui.createSliderRow({
    label: "亮度",
    key: "videoBrightness",
    min: 50,
    max: 200,
    step: 1,
    unit: "%",
    onInput(v) {
      getActiveVideoVisual()?.setFilterPreview({ brightness: v });
    },
    onChange(v) {
      getActiveVideoVisual()?.commitFilterField("videoBrightness", v);
    },
  });
  const contrastRow = ui.createSliderRow({
    label: "对比度",
    key: "videoContrast",
    min: 50,
    max: 200,
    step: 1,
    unit: "%",
    onInput(v) {
      getActiveVideoVisual()?.setFilterPreview({ contrast: v });
    },
    onChange(v) {
      getActiveVideoVisual()?.commitFilterField("videoContrast", v);
    },
  });
  const saturateRow = ui.createSliderRow({
    label: "饱和度",
    key: "videoSaturate",
    min: 0,
    max: 200,
    step: 1,
    unit: "%",
    onInput(v) {
      getActiveVideoVisual()?.setFilterPreview({ saturate: v });
    },
    onChange(v) {
      getActiveVideoVisual()?.commitFilterField("videoSaturate", v);
    },
  });
  const hueRow = ui.createSliderRow({
    label: "色相",
    key: "videoHue",
    min: -180,
    max: 180,
    step: 1,
    unit: "°",
    onInput(v) {
      getActiveVideoVisual()?.setFilterPreview({ hue: v });
    },
    onChange(v) {
      getActiveVideoVisual()?.commitFilterField("videoHue", v);
    },
  });
  container.append(brightnessRow, contrastRow, saturateRow, hueRow);

  const footerActions = ui.el(
    "div",
    { className: "dyex-row-inline" },
    ui.createButton({
      label: "重置滤镜",
      size: "sm",
      onClick() {
        const active = getActiveVideoVisual();
        if (active) active.resetFilter();
        else {
          const def = resolveFilterPreset("default");
          writeSettingsBatch(ctx, {
            videoBrightness: def.brightness,
            videoContrast: def.contrast,
            videoSaturate: def.saturate,
            videoHue: def.hue,
            videoGrayscale: def.grayscale,
            videoSepia: def.sepia,
            videoFilterPreset: "default",
          });
        }
        ctx.toast?.("已重置色彩滤镜", "info");
      },
    }),
    ui.createButton({
      label: "全部重置",
      variant: "danger",
      size: "sm",
      onClick() {
        triggerResetAll(ctx);
        zoomSliderRow.setValue(ZOOM_MIN);
      },
    })
  );
  container.appendChild(footerActions);

  // ==================== 响应式同步面板状态（绑定 Tab 级 signal，零泄漏） ====================
  function refreshUiFromState(snap) {
    const s = readSettings(ctx);
    const rot = normalizeRotation(snap ? snap.rotate : s.videoRotate);
    const flip = snap ? snap.flipX : !!s.videoFlipX;
    const z = snap ? snap.zoom : ZOOM_MIN;
    const presetId = (snap ? snap.filterPreset : s.videoFilterPreset) || "default";

    for (const [deg, chip] of rotateChips.entries()) {
      chip.setActive(deg === rot);
    }
    for (const [id, chip] of presetChips.entries()) {
      chip.setActive(id === presetId);
    }

    zoomSliderRow.setValue(z);
    transformStatus.textContent = `当前 ${z.toFixed(2)}x · 旋转 ${rot}°${flip ? " · 已镜像" : ""}`;

    const plan = snap?.fitPlan;
    if (plan?.isVertical) {
      verticalNotice.textContent = plan.notice;
      verticalNotice.style.display = "";
      verticalForceRow.style.display = "";
    } else {
      verticalNotice.style.display = "none";
      verticalForceRow.style.display = "none";
    }
  }

  refreshUiFromState(ctrl ? ctrl.getSnapshot() : null);

  const unsubActive = subscribeActiveVideoVisual((snap) => refreshUiFromState(snap), {
    signal: ctx.signal,
  });
  ctx.onCleanup?.(() => {
    unsubActive();
    getActiveVideoVisual()?.setFilterPreview(null);
  });

  ctx.onSettingChange?.((key) => {
    if (typeof key === "string" && key.startsWith("video")) {
      refreshUiFromState(getActiveVideoVisual()?.getSnapshot() || null);
    }
  });
}

export default defineModule({
  id: "video-visual",
  name: "画面与滤镜",
  tab: "player",
  order: 25,
  routes: ["room"],
  settings: {
    videoFitMode: { type: "enum", enum: [...FIT_MODE_IDS], default: "default" },
    videoFitForceVertical: { type: "boolean", default: false },
    videoFilterPreset: { type: "enum", enum: [...FILTER_PRESET_IDS], default: "default" },
    videoBrightness: { type: "number", min: 50, max: 200, integer: true, default: 100 },
    videoContrast: { type: "number", min: 50, max: 200, integer: true, default: 100 },
    videoSaturate: { type: "number", min: 0, max: 200, integer: true, default: 100 },
    videoHue: { type: "number", min: -180, max: 180, integer: true, default: 0 },
    videoGrayscale: { type: "number", min: 0, max: 100, integer: true, default: 0 },
    videoSepia: { type: "number", min: 0, max: 100, integer: true, default: 0 },
    videoFlipX: { type: "boolean", default: false },
    videoRotate: { type: "number", default: 0, normalize: normalizeRotation },
    videoZoomEnabled: { type: "boolean", default: true },
  },
  toolbar: [
    {
      id: "video-visual:flip",
      type: "toggle",
      label: "镜像",
      tooltip: "水平镜像翻转画面",
      order: 25,
      isActive: (c) => !!readSettings(c).videoFlipX,
      onClick: (c) => triggerFlip(c),
      action: (c) => triggerFlip(c),
    },
    {
      id: "video-visual:rotate",
      label: "旋转 90°",
      tooltip: "顺时针旋转 90°（自动按容器宽高比缩放防裁切）",
      order: 26,
      getBadge: (c) => {
        const rot = normalizeRotation(readSettings(c).videoRotate);
        return rot ? `${rot}°` : "";
      },
      onClick: (c) => triggerRotate90(c),
      action: (c) => triggerRotate90(c),
    },
    {
      id: "video-visual:reset",
      label: "重置画面",
      tooltip: "一键重置比例、缩放、旋转、镜像与滤镜",
      order: 27,
      onClick: (c) => triggerResetAll(c),
      action: (c) => triggerResetAll(c),
    },
  ],
  panel: {
    title: "画面与滤镜",
    order: 25,
    render: renderPanel,
  },
  mount(ctx) {
    return mountVideoVisual(ctx);
  },
});
