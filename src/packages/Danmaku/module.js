import { defineModule } from "../../core/registry.js";
import { storage } from "../../core/storage.js";
import {
  DM_AREAS,
  DM_AREA_DEFAULT,
  DM_SPEED_MIN,
  DM_SPEED_MAX,
  DM_SPEED_DEFAULT,
} from "../../lib/barrage.js";
import { mountDanmakuLayer } from "./Layer.js";

const AREA_KEYS = DM_AREAS.map((a) => a.key);

function createCheckboxRow(doc, key, labelText, store, onChange) {
  const row = doc.createElement("div");
  row.className = "dyex-row";

  const label = doc.createElement("label");
  label.className = "dyex-label";
  label.style.cssText = "display:flex;align-items:center;gap:8px;cursor:pointer;flex:1;";

  const input = doc.createElement("input");
  input.type = "checkbox";
  input.className = "dyex-switch";
  input.dataset.key = key;
  input.checked = !!store.getSettings()[key];
  input.addEventListener("change", () => {
    store.setSetting(key, input.checked);
    onChange?.(input.checked);
  });

  const span = doc.createElement("span");
  span.textContent = labelText;

  label.append(input, span);
  row.append(label);
  return { row, input };
}

function renderDanmakuPanel(container, ctx = {}) {
  const doc = container.ownerDocument || document;
  const store = ctx.storage || storage;

  const items = [
    ["danmakuTakeover", "接管悬浮弹幕（画面弹幕 +1 与屏蔽）"],
    ["plus1", "弹幕 +1（悬停显示）"],
    ["dmAvoidOverlap", "密集时优先减少重叠（挤不下的弹幕直接丢弃）"],
  ];

  const inputs = new Map();
  for (const [key, label] of items) {
    const { row, input } = createCheckboxRow(doc, key, label, store);
    inputs.set(key, input);
    container.append(row);
  }

  const hint = doc.createElement("div");
  hint.className = "dyex-hint dyex-desc";
  hint.textContent = "字号 / 透明度 / 速度 / 区域默认跟随抖音原生「弹幕设置」面板";
  container.append(hint);

  const off = (ctx.onSettingChange || store.onSettingChange)((key, value) => {
    const input = inputs.get(key);
    if (input) input.checked = !!value;
  });
  ctx.onCleanup?.(off);
  return off;
}

export default defineModule({
  id: "danmaku-layer",
  name: "悬浮弹幕层",
  tab: "danmaku",
  order: 10,
  routes: ["room"],
  settings: {
    danmakuTakeover: { type: "boolean", default: true },
    plus1: { type: "boolean", default: true },
    dmFontSize: { type: "number", min: 12, max: 40, integer: true, default: 20 },
    dmOpacity: { type: "number", min: 20, max: 100, integer: true, default: 80 },
    dmSpeed: {
      type: "number",
      min: DM_SPEED_MIN,
      max: DM_SPEED_MAX,
      integer: true,
      default: DM_SPEED_DEFAULT,
    },
    dmArea: { type: "enum", enum: AREA_KEYS, default: DM_AREA_DEFAULT },
    dmAvoidOverlap: { type: "boolean", default: false },
  },
  panel: {
    id: "danmaku-layer:panel",
    title: "画面悬浮弹幕",
    tab: "danmaku",
    order: 10,
    render: renderDanmakuPanel,
  },
  mount(ctx) {
    return mountDanmakuLayer(ctx);
  },
});
