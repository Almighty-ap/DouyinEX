import { defineModule } from "../../core/registry.js";
import { mountFullscreen } from "./fullscreen.js";

/** 渲染与 storage 双向同步的布尔开关行（面板重渲染或断开时自动退订，零泄漏） */
function renderSwitchList(container, ctx, items) {
  const inputs = new Map();
  const readSettings = () => ctx.storage?.getSettings?.() || ctx.getSettings?.() || {};
  const writeSetting = (k, v) =>
    ctx.storage?.setSetting ? ctx.storage.setSetting(k, v) : ctx.setSetting?.(k, v);

  const settings = readSettings();
  for (const item of items) {
    const row = document.createElement("label");
    row.className = "dyex-row";

    const labelWrap = document.createElement("span");
    labelWrap.className = "dyex-label";
    labelWrap.textContent = item.label;
    if (item.desc) {
      const desc = document.createElement("span");
      desc.className = "dyex-desc";
      desc.textContent = item.desc;
      labelWrap.appendChild(desc);
    }

    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "dyex-switch";
    input.dataset.key = item.key;
    input.checked = !!settings[item.key];
    input.addEventListener("change", () => {
      writeSetting(item.key, input.checked);
    });

    row.append(labelWrap, input);
    container.appendChild(row);
    inputs.set(item.key, input);
  }

  let unsub = () => {};
  const onChange = (key, val) => {
    if (!container.isConnected) {
      unsub();
      return;
    }
    const el = inputs.get(key);
    if (el) el.checked = !!val;
  };
  if (ctx.storage?.onSettingChange) {
    unsub = ctx.storage.onSettingChange(onChange);
  } else if (ctx.onSettingChange) {
    unsub = ctx.onSettingChange(onChange);
  }
  ctx.signal?.addEventListener?.("abort", unsub, { once: true });
  return unsub;
}

const legacyFullscreenModule = defineModule({
  id: "legacy-fullscreen",
  name: "全屏与布局",
  tab: "player",
  order: 10,
  routes: ["room"],
  settings: {
    autoWebFull: { type: "boolean", default: false, mutex: "autoFull" },
    autoFull: { type: "boolean", default: false, mutex: "autoWebFull" },
    fullscreenFoldChat: { type: "boolean", default: true },
  },
  panel: {
    title: "全屏与布局",
    order: 10,
    render(container, ctx) {
      return renderSwitchList(container, ctx, [
        { key: "autoWebFull", label: "进房自动网页全屏" },
        {
          key: "autoFull",
          label: "进房自动完全全屏",
          desc: "支持无手势软全屏兜底、首次交互升级真全屏及 8 秒看门狗",
        },
        { key: "fullscreenFoldChat", label: "全屏时自动折叠评论区" },
      ]);
    },
  },
  mount(ctx) {
    mountFullscreen(ctx);
  },
});

export default [legacyFullscreenModule];
