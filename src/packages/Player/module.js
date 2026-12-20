import { defineModule } from "../../core/registry.js";
import { toast } from "../../common/dom.js";
import { mountFullscreen } from "./fullscreen.js";
import { mountWheelVolume } from "./wheelVolume.js";
import { mountSyncTime, syncToLive } from "./syncTime.js";
import { mountCleanMode } from "./cleanMode.js";

function showToast(ctx, msg, type = "info") {
  if (ctx?.eventBus?.listenerCount?.("ui:toast") > 0) {
    ctx.eventBus.emit("ui:toast", { message: msg, msg, text: msg, type });
    return;
  }
  toast(msg, type);
}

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

const legacyWheelVolumeModule = defineModule({
  id: "legacy-wheel-volume",
  name: "滚轮调音量",
  tab: "player",
  order: 20,
  routes: ["room"],
  settings: {
    wheelVolume: { type: "boolean", default: true },
  },
  panel: {
    title: "滚轮调音量",
    order: 20,
    render(container, ctx) {
      return renderSwitchList(container, ctx, [
        { key: "wheelVolume", label: "播放器内滚轮调音量", desc: "每次滚动 ±5% 音量" },
      ]);
    },
  },
  mount(ctx) {
    mountWheelVolume(ctx);
  },
});

const legacySyncTimeModule = defineModule({
  id: "legacy-sync-time",
  name: "同步时间",
  tab: "player",
  order: 30,
  routes: ["room"],
  panel: {
    title: "同步时间",
    order: 30,
    render(container, ctx) {
      const row = document.createElement("div");
      row.className = "dyex-row";

      const hint = document.createElement("span");
      hint.className = "dyex-hint";
      hint.textContent = "控制栏「刷新」右侧已注入同步按钮";

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dyex-btn";
      btn.textContent = "立即同步最新画面";
      btn.addEventListener("click", () => {
        const ok = syncToLive(ctx);
        showToast(ctx, ok ? "已同步至直播最新画面" : "同步冷却中或播放器未就绪", ok ? "success" : "info");
      });

      row.append(hint, btn);
      container.appendChild(row);
    },
  },
  mount(ctx) {
    mountSyncTime(ctx);
  },
});

const legacyCleanModeModule = defineModule({
  id: "legacy-clean-mode",
  name: "简洁模式与净化",
  tab: "player",
  order: 40,
  routes: ["room"],
  settings: {
    hideGiftBar: { type: "boolean", default: false },
    simpleMode: { type: "boolean", default: false },
    simpleRestore: { type: "any", default: null },
  },
  panel: {
    title: "简洁模式与净化",
    order: 40,
    render(container, ctx) {
      return renderSwitchList(container, ctx, [
        { key: "hideGiftBar", label: "隐藏底部礼物栏" },
        {
          key: "simpleMode",
          label: "简洁模式",
          desc: "隐藏横幅/小黄车/榜单/礼物特效；开启自动抢福袋时保留福袋入口",
        },
      ]);
    },
  },
  mount(ctx) {
    mountCleanMode(ctx);
  },
});

export default [
  legacyFullscreenModule,
  legacyWheelVolumeModule,
  legacySyncTimeModule,
  legacyCleanModeModule,
];
