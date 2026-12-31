import { defineModule } from "../../core/registry.js";
import { storage } from "../../core/storage.js";
import { danmakuBridge } from "../../core/danmakuBridge.js";
import * as coreStyles from "../../core/styles.js";
import { createBoundUi } from "../Panel/ui.js";
import {
  STYLE_FONT_MIN,
  STYLE_FONT_MAX,
  STYLE_FONT_DEFAULT,
  STYLE_OPACITY_MIN,
  STYLE_OPACITY_MAX,
  STYLE_OPACITY_DEFAULT,
  STYLE_STROKES,
  STYLE_AREAS,
  normalizeHexColor,
  buildDanmakuStyleOverride,
} from "../../lib/barrageCombo.js";

export const DANMAKU_STYLE_ID = "dyex-danmaku-style";

export const STRIP_FANCY_BG_CSS = `
/* F050 去炫彩特权底框：净化右侧公屏气泡与悬浮弹幕特权底框，严格保留文字可读性与表情图片 */
.webcast-chatroom___list .webcast-chatroom___item,
.webcast-chatroom___list .webcast-chatroom___item-wrapper,
.webcast-chatroom___list .webcast-chatroom___item [style*="background"]:not([class*="dyex-"]):not(img):not(svg):not(button),
.webcast-chatroom___list .webcast-chatroom___item [class*="bubble"]:not([class*="dyex-"]):not(img):not(svg):not(button),
.webcast-chatroom___list .webcast-chatroom___item [class*="privilege"]:not([class*="dyex-"]):not(img):not(svg):not(button),
.webcast-chatroom___list .webcast-chatroom___item [class*="barrage-bg"]:not([class*="dyex-"]):not(img):not(svg):not(button),
.webcast-chatroom___list .webcast-chatroom___item [class*="danmaku-bg"]:not([class*="dyex-"]):not(img):not(svg):not(button) {
  background: transparent !important;
  background-image: none !important;
  background-color: transparent !important;
  border-image: none !important;
  box-shadow: none !important;
  -webkit-background-clip: border-box !important;
  background-clip: border-box !important;
  -webkit-text-fill-color: currentColor !important;
}

.webcast-chatroom___list .webcast-chatroom___item::before,
.webcast-chatroom___list .webcast-chatroom___item::after {
  background: transparent !important;
  background-image: none !important;
  box-shadow: none !important;
}

.webcast-chatroom___list .webcast-chatroom___item .webcast-chatroom___content-with-emoji-text,
.webcast-chatroom___list .webcast-chatroom___item .webcast-chatroom___content-with-emoji-text span:not([class*="dyex-"]) {
  background: transparent !important;
  background-image: none !important;
  -webkit-text-fill-color: currentColor !important;
}

/* 悬浮弹幕层去底框协同兜底（配合 Layer.css .dyex-dm-item.is-strip-bg，保留悬停态、自发边框与 .dyex-* 徽标） */
#dyex-dm-layer .dyex-dm-item.is-strip-bg .dyex-dm-text,
#dyex-dm-layer .dyex-dm-item.is-strip-bg .dyex-dm-text > span:not([class*="dyex-"]) {
  background: transparent !important;
  background-image: none !important;
  box-shadow: none !important;
  border-image: none !important;
}
`;

export function mountDanmakuStyle(ctx = {}) {
  const store = ctx.storage || storage;
  const bridge = ctx.danmakuBridge || danmakuBridge;
  const styleSvc = ctx.styles || coreStyles;
  const doc = ctx.doc || (typeof document !== "undefined" ? document : null);
  const signal = ctx.signal || null;

  const getS = () =>
    typeof ctx.getSettings === "function" ? ctx.getSettings() : store.getSettings();
  const isAborted = () => !!signal?.aborted;

  let stripStyleApplied = false;

  function syncStripStyle(enabled) {
    if (!doc?.head) return;
    if (enabled) {
      if (!stripStyleApplied) {
        styleSvc.applyStyle(doc.head, DANMAKU_STYLE_ID, STRIP_FANCY_BG_CSS);
        stripStyleApplied = true;
      }
    } else if (stripStyleApplied) {
      styleSvc.removeStyle(doc.head, DANMAKU_STYLE_ID);
      stripStyleApplied = false;
    }
  }

  syncStripStyle(!!getS().dmStripFancyBg);

  const unsubOverride = bridge.registerStyleOverride(
    () => {
      if (isAborted()) return {};
      return buildDanmakuStyleOverride(getS());
    },
    { id: "danmaku-style", priority: 20, signal }
  );

  const unsubSetting = (ctx.onSettingChange || store.onSettingChange)((key, value) => {
    if (isAborted()) return;
    if (key === "dmStripFancyBg") {
      syncStripStyle(!!value);
    }
  });

  let cleaned = false;
  const dispose = () => {
    if (cleaned) return;
    cleaned = true;
    if (typeof ctx.onSettingChange !== "function") unsubSetting?.();
    unsubOverride?.();
    syncStripStyle(false);
  };

  if (signal && typeof signal.addEventListener === "function") {
    signal.addEventListener("abort", dispose, { once: true });
  }
  ctx.onCleanup?.(dispose);
  return dispose;
}

function createMonoColorRow(doc, ctx, store) {
  if (!doc) return null;

  const getColor = () => {
    const s = typeof ctx.getSettings === "function" ? ctx.getSettings() : store.getSettings();
    return normalizeHexColor(s.dmCustomMonoColor || "");
  };
  const saveColor = (raw) => {
    const normalized = normalizeHexColor(raw);
    if (typeof ctx.setSetting === "function") return ctx.setSetting("dmCustomMonoColor", normalized);
    return store.setSetting("dmCustomMonoColor", normalized);
  };

  const row = doc.createElement("div");
  row.className = "dyex-row";

  const labelWrap = doc.createElement("div");
  labelWrap.className = "dyex-label-wrap";
  const lbl = doc.createElement("span");
  lbl.className = "dyex-label";
  lbl.textContent = "统一单色";
  const desc = doc.createElement("span");
  desc.className = "dyex-desc";
  desc.textContent = "留空保留弹幕原色，填写或选取 #hex 统一颜色";
  labelWrap.append(lbl, desc);

  const ctrl = doc.createElement("div");
  ctrl.className = "dyex-row-inline";

  const picker = doc.createElement("input");
  picker.type = "color";
  picker.title = "选择统一弹幕颜色";
  picker.style.cssText =
    "width:28px;height:26px;padding:1px;border:1px solid var(--dyex-border-strong);border-radius:6px;background:transparent;cursor:pointer;";

  const textInput = doc.createElement("input");
  textInput.type = "text";
  textInput.className = "dyex-input";
  textInput.placeholder = "跟随原色";
  textInput.dataset.key = "dmCustomMonoColor";
  textInput.style.cssText = "width:84px;font-family:monospace;";

  const resetBtn = doc.createElement("button");
  resetBtn.type = "button";
  resetBtn.className = "dyex-btn dyex-btn-sm";
  resetBtn.textContent = "原色";
  resetBtn.title = "恢复跟随弹幕原始颜色";

  const syncUi = (hex) => {
    const clean = normalizeHexColor(hex || "");
    textInput.value = clean;
    picker.value = clean || "#ffffff";
    picker.style.opacity = clean ? "1" : "0.45";
    resetBtn.disabled = !clean;
  };

  let colorDebounceTimer = null;
  let hasPendingColor = false;
  let pendingColor = "";

  const scheduleTimer = (fn, ms) =>
    typeof ctx.setTimeout === "function" ? ctx.setTimeout(fn, ms) : setTimeout(fn, ms);
  const cancelTimer = (id) => {
    if (id === null || id === undefined) return;
    if (typeof ctx.clearTimeout === "function") ctx.clearTimeout(id);
    else clearTimeout(id);
  };

  const cancelPendingColor = () => {
    if (colorDebounceTimer !== null) {
      cancelTimer(colorDebounceTimer);
      colorDebounceTimer = null;
    }
    hasPendingColor = false;
  };

  const flushPendingColor = () => {
    if (colorDebounceTimer !== null) {
      cancelTimer(colorDebounceTimer);
      colorDebounceTimer = null;
    }
    if (!hasPendingColor) return;
    hasPendingColor = false;
    const saved = saveColor(pendingColor);
    syncUi(saved);
  };

  syncUi(getColor());

  picker.addEventListener("input", () => {
    const clean = normalizeHexColor(picker.value);
    textInput.value = clean;
    picker.style.opacity = clean ? "1" : "0.45";
    resetBtn.disabled = !clean;
    pendingColor = picker.value;
    hasPendingColor = true;
    if (colorDebounceTimer !== null) cancelTimer(colorDebounceTimer);
    colorDebounceTimer = scheduleTimer(() => {
      colorDebounceTimer = null;
      flushPendingColor();
    }, 150);
  });

  picker.addEventListener("change", () => {
    cancelPendingColor();
    const saved = saveColor(picker.value);
    syncUi(saved);
  });

  textInput.addEventListener("change", () => {
    cancelPendingColor();
    const saved = saveColor(textInput.value);
    syncUi(saved);
  });

  resetBtn.addEventListener("click", () => {
    cancelPendingColor();
    const saved = saveColor("");
    syncUi(saved);
  });

  const off = (ctx.onSettingChange || store.onSettingChange)((key, value) => {
    if (key === "dmCustomMonoColor") syncUi(value);
  });
  const cleanup = () => {
    flushPendingColor();
    if (typeof ctx.onSettingChange !== "function") {
      off?.();
    }
  };
  ctx.onCleanup?.(cleanup);
  if (typeof ctx.onCleanup !== "function" && ctx.signal && typeof ctx.signal.addEventListener === "function") {
    ctx.signal.addEventListener("abort", cleanup, { once: true });
  }

  ctrl.append(picker, textInput, resetBtn);
  row.append(labelWrap, ctrl);
  return { row, off: cleanup };
}

function renderDanmakuStylePanel(container, ctx = {}) {
  const doc = container?.ownerDocument || (typeof document !== "undefined" ? document : null);
  const store = ctx.storage || storage;
  const ui = ctx.ui || createBoundUi(ctx);

  const colorCtrl = createMonoColorRow(doc, ctx, store);

  container.append(
    ui.createSwitchRow({
      key: "dmStripFancyBg",
      label: "去除炫彩特权底框",
      desc: "净化悬浮弹幕与右侧公屏的炫彩/渐变气泡底框，保留文字与表情图",
    }),
    ui.createDivider(),
    ui.createSwitchRow({
      key: "dmStyleOverride",
      label: "自定义悬浮弹幕样式覆写",
      desc: "开启后由以下参数覆盖抖音原生悬浮弹幕外观",
    }),
    ui.createSliderRow({
      key: "dmCustomFontSize",
      label: "自定义字号",
      min: STYLE_FONT_MIN,
      max: STYLE_FONT_MAX,
      step: 1,
      unit: " px",
    }),
    ui.createSliderRow({
      key: "dmCustomOpacity",
      label: "不透明度",
      min: STYLE_OPACITY_MIN,
      max: STYLE_OPACITY_MAX,
      step: 5,
      unit: "%",
    }),
    ...(colorCtrl ? [colorCtrl.row] : []),
    ui.createSelectRow({
      key: "dmCustomStroke",
      label: "文字描边",
      options: [
        { value: "default", label: "默认描边" },
        { value: "strong", label: "加粗强描边" },
        { value: "none", label: "无描边" },
      ],
    }),
    ui.createSelectRow({
      key: "dmCustomArea",
      label: "显示区域",
      options: [
        { value: "", label: "跟随原生设置" },
        { value: "top25", label: "顶部 1/4（25%）" },
        { value: "top50", label: "上半屏（50%）" },
        { value: "top75", label: "上 3/4（75%）" },
        { value: "full", label: "全屏（100%）" },
      ],
    }),
    ui.createHint(
      "样式覆写需开启「接管悬浮弹幕」并即时作用于新发射的弹幕；「去除炫彩特权底框」可独立生效。"
    )
  );
}

export default defineModule({
  id: "danmaku-style",
  name: "弹幕外观与净化",
  tab: "danmaku",
  order: 15,
  routes: ["room"],
  settings: {
    dmStripFancyBg: { type: "boolean", default: false },
    dmStyleOverride: { type: "boolean", default: false },
    dmCustomFontSize: {
      type: "number",
      min: STYLE_FONT_MIN,
      max: STYLE_FONT_MAX,
      integer: true,
      default: STYLE_FONT_DEFAULT,
    },
    dmCustomOpacity: {
      type: "number",
      min: STYLE_OPACITY_MIN,
      max: STYLE_OPACITY_MAX,
      integer: true,
      default: STYLE_OPACITY_DEFAULT,
    },
    dmCustomMonoColor: {
      type: "string",
      default: "",
      normalize: normalizeHexColor,
    },
    dmCustomStroke: {
      type: "enum",
      enum: [...STYLE_STROKES],
      default: "default",
    },
    dmCustomArea: {
      type: "enum",
      enum: [...STYLE_AREAS],
      default: "",
    },
  },
  panel: {
    id: "danmaku-style:panel",
    title: "弹幕样式与去炫彩底框",
    tab: "danmaku",
    order: 15,
    render: renderDanmakuStylePanel,
  },
  mount(ctx) {
    return mountDanmakuStyle(ctx);
  },
});
