import { defineModule } from "../../core/registry.js";
import { storage } from "../../core/storage.js";
import {
  SAFE_HIDE_MODES,
  CHAT_WIDTH_DEFAULT,
  CHAT_WIDTH_MIN,
  CHAT_WIDTH_MAX,
  normalizeChatWidth,
} from "../../lib/chatFilterPro.js";
import {
  mountChatPurify,
  getActiveChatPurify,
  measureCurrentChatWidth,
} from "./Purify.js";

function readChatWidth(ctx, store) {
  const s =
    typeof ctx?.getSettings === "function"
      ? ctx.getSettings()
      : typeof store?.getSettings === "function"
        ? store.getSettings()
        : {};
  return normalizeChatWidth(s?.chatWidth);
}

function writeChatWidth(ctx, store, rawVal) {
  const normalized = normalizeChatWidth(rawVal);
  if (typeof ctx?.setSetting === "function") return ctx.setSetting("chatWidth", normalized);
  if (typeof store?.setSetting === "function") return store.setSetting("chatWidth", normalized);
  return normalized;
}

/** 设置页简明说明与恢复默认行（主交互为直播间聊天栏左边缘直接左右拖拽） */
function createChatWidthInfoRow(container, ctx = {}) {
  const ui = ctx.ui;
  const store = ctx.storage || storage;
  const doc = container?.ownerDocument || (typeof document !== "undefined" ? document : null);

  if (!doc || typeof ui?.el !== "function") {
    return null;
  }

  const labelWrap = ui.el(
    "div",
    { className: "dyex-label-wrap" },
    ui.el("span", { className: "dyex-label", text: "右侧聊天栏宽度" }),
    ui.el("span", {
      className: "dyex-desc",
      text: `将鼠标移至聊天栏左边缘按住左右拖动即可连续调节（${CHAT_WIDTH_MIN}–${CHAT_WIDTH_MAX}px）`,
    })
  );

  const valEl = ui.el("span", {
    className: "dyex-val",
    dataset: { role: "chat-width-value" },
  });

  const resetBtn =
    typeof ui.createButton === "function"
      ? ui.createButton({
          label: "恢复默认",
          size: "sm",
          title: "恢复抖音原生聊天栏宽度",
        })
      : ui.el("button", {
          type: "button",
          className: "dyex-btn dyex-btn-sm",
          text: "恢复默认",
          title: "恢复抖音原生聊天栏宽度",
        });

  const ctrl = ui.el("div", { className: "dyex-row-inline" }, valEl, resetBtn);
  const row = ui.el("div", { className: "dyex-row" }, labelWrap, ctrl);
  row.key = "chatWidth";

  const syncUi = (rawWidth) => {
    const w = normalizeChatWidth(rawWidth);
    const isDefault = w === CHAT_WIDTH_DEFAULT;
    if (isDefault) {
      const measured =
        getActiveChatPurify()?.getCurrentChatWidth?.() || measureCurrentChatWidth(doc);
      valEl.textContent = "默认";
      valEl.title = measured > 0 ? `跟随页面默认（当前约 ${measured}px）` : "跟随页面默认宽度";
    } else {
      valEl.textContent = `${w}px`;
      valEl.title = `当前已手动拖拽设为 ${w}px`;
    }
    resetBtn.disabled = isDefault;
  };

  resetBtn.addEventListener("click", () => {
    getActiveChatPurify()?.setChatWidthPreview?.(null);
    const saved = writeChatWidth(ctx, store, CHAT_WIDTH_DEFAULT);
    syncUi(saved);
  });

  syncUi(readChatWidth(ctx, store));

  const onSettingChangeFn =
    typeof ctx.onSettingChange === "function"
      ? ctx.onSettingChange
      : typeof store?.onSettingChange === "function"
        ? store.onSettingChange
        : null;

  const offSetting = onSettingChangeFn
    ? onSettingChangeFn((key, value) => {
        if (key === "chatWidth") syncUi(value);
      })
    : null;

  const cleanup = () => {
    if (typeof ctx.onSettingChange !== "function") {
      offSetting?.();
    }
  };
  ctx.onCleanup?.(cleanup);
  if (
    typeof ctx.onCleanup !== "function" &&
    ctx.signal &&
    typeof ctx.signal.addEventListener === "function"
  ) {
    ctx.signal.addEventListener("abort", cleanup, { once: true });
  }

  return row;
}

function renderChatPurifyPanel(container, ctx = {}) {
  const ui = ctx.ui;
  if (!ui) return;

  const widthRow = createChatWidthInfoRow(container, ctx);

  const rows = [
    ui.createSwitchRow({
      label: "精简用户名前缀徽章",
      desc: "隐藏财富等级 / 粉丝团 / 房管等前缀图标，保留消息正文表情",
      key: "chatStripBadges",
    }),
    ui.createSwitchRow({
      label: "隐藏右侧榜单并拉高公屏",
      desc: "隐藏右侧顶部观众榜与活动横幅，让公屏列表占满纵向空间",
      key: "chatExpandHeight",
    }),
  ];

  if (widthRow) {
    rows.push(widthRow);
  }

  rows.push(
    ui.createSwitchRow({
      label: "隐藏底部独立进场条",
      desc: "直接隐藏公屏底部独立「xxx 来了」进场飘条区",
      key: "chatHideBottomEntryBar",
    }),
    ui.createSwitchRow({
      label: "屏蔽点赞 / 分享 / 关注流水",
      desc: "隐藏「点赞了直播间」「分享了直播间」「关注了主播」等系统提示行",
      key: "chatHideLikeShare",
    }),
    ui.createSwitchRow({
      label: "屏蔽加分 / 亲密度里程流水",
      desc: "隐藏「为主播加了 XX分」「解锁新里程：总亲密度达 XXXX」等互动提示行",
      key: "chatHideScoreIntimacy",
    }),
    ui.createSelectRow({
      label: "隐藏行占位模式",
      desc: "高流速直播间切换为占位隐藏可保持行高，减少虚拟列表滚动抖动",
      key: "chatSafeHideMode",
      options: [
        { value: "collapse", label: "折叠隐藏（不占行高）" },
        { value: "visibility", label: "占位隐藏（防滚动抖动）" },
      ],
    })
  );

  container.append(...rows);
}

export default defineModule({
  id: "chat-purify",
  name: "公屏深度净化",
  tab: "danmaku",
  order: 28,
  routes: ["room"],
  settings: {
    chatStripBadges: { type: "boolean", default: false },
    chatExpandHeight: { type: "boolean", default: false },
    chatWidth: {
      type: "number",
      default: CHAT_WIDTH_DEFAULT,
      normalize: normalizeChatWidth,
    },
    chatHideBottomEntryBar: { type: "boolean", default: false },
    chatHideLikeShare: { type: "boolean", default: false },
    chatHideScoreIntimacy: { type: "boolean", default: false },
    chatSafeHideMode: {
      type: "enum",
      enum: [...SAFE_HIDE_MODES],
      default: "collapse",
    },
  },
  panel: {
    id: "chat-purify:panel",
    title: "公屏深度净化",
    tab: "danmaku",
    order: 28,
    render: renderChatPurifyPanel,
  },
  mount(ctx) {
    return mountChatPurify(ctx);
  },
});
