import { defineModule } from "../../core/registry.js";
import { storage, STORAGE_KEYS } from "../../core/storage.js";
import { eventBus } from "../../core/eventBus.js";
import { chatSender } from "../../core/chatSender.js";
import { toast } from "../../common/dom.js";
import {
  addFavorite,
  filterFavorites,
  hasFavorite,
  normalizeFavorites,
  removeFavorite,
} from "../../lib/favorites.js";
import { normalizeHistory } from "../../lib/history.js";
import { fillChat, registerLegacySenderTiers } from "./send.js";
import { mountChatShield } from "./Shield.js";
import { mountChatHistory } from "./History.js";
import {
  HISTORY_CAPACITY_MAX,
  HISTORY_CAPACITY_MIN,
  clearChatHistory,
  getChatHistory,
  getHistoryLimit,
} from "./historyStore.js";

function notify(ctx, message, type = "info") {
  const bus = ctx?.eventBus || eventBus;
  if (bus?.listenerCount?.("ui:toast") > 0) {
    bus.emit("ui:toast", { message, msg: message, text: message, type });
    return;
  }
  toast(message, type);
}

function makeCheckboxRow(doc, key, labelText, store) {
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
  });

  const text = doc.createElement("span");
  text.textContent = labelText;

  label.append(input, text);
  row.append(label);
  return { row, input };
}

/* ==================== 1. chat-sender-legacy ==================== */
const chatSenderLegacyModule = defineModule({
  id: "chat-sender-legacy",
  name: "基础聊天发送管线",
  tab: "interact",
  order: 5,
  routes: ["room"],
  mount(ctx) {
    const sender = ctx.chatSender || chatSender;
    const dispose = registerLegacySenderTiers(sender, ctx.signal);
    ctx.onCleanup?.(dispose);
    return dispose;
  },
});

/* ==================== 2. chat-shield ==================== */
function renderShieldPanel(container, ctx = {}) {
  const doc = container.ownerDocument || document;
  const store = ctx.storage || storage;

  const { row: enterRow, input: enterInput } = makeCheckboxRow(
    doc,
    "shieldEnter",
    "屏蔽进场消息",
    store
  );
  const { row: repeatRow, input: repeatInput } = makeCheckboxRow(
    doc,
    "shieldRepeat",
    "屏蔽重复弹幕（10 秒内）",
    store
  );

  const levelRow = doc.createElement("div");
  levelRow.className = "dyex-row";
  levelRow.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
  const levelPrefix = doc.createElement("span");
  levelPrefix.textContent = "屏蔽等级低于";
  const levelInput = doc.createElement("input");
  levelInput.type = "number";
  levelInput.className = "dyex-input";
  levelInput.min = "0";
  levelInput.max = "80";
  levelInput.style.width = "68px";
  levelInput.dataset.key = "shieldLevelBelow";
  levelInput.value = String(store.getSettings().shieldLevelBelow ?? 0);
  levelInput.addEventListener("change", () => {
    const next = store.setSetting("shieldLevelBelow", Number(levelInput.value) || 0);
    levelInput.value = String(next);
  });
  const levelSuffix = doc.createElement("span");
  levelSuffix.textContent = "的用户（0=不限）";
  levelRow.append(levelPrefix, levelInput, levelSuffix);

  const kwTip = doc.createElement("div");
  kwTip.className = "dyex-hint dyex-desc";
  kwTip.textContent = "关键词屏蔽（一行一条，/正则/ 亦可）";

  const kwArea = doc.createElement("textarea");
  kwArea.className = "dyex-textarea";
  kwArea.dataset.key = "shieldKeywords";
  kwArea.placeholder = "例如：刷屏\n/^6{3,}$/";
  kwArea.value = String(store.getSettings().shieldKeywords || "");
  kwArea.addEventListener("change", () => {
    store.setSetting("shieldKeywords", kwArea.value);
  });

  const scopeTip = doc.createElement("div");
  scopeTip.className = "dyex-hint dyex-desc";
  scopeTip.textContent = "以上屏蔽同时作用于画面悬浮弹幕与右侧聊天列表";

  container.append(enterRow, repeatRow, levelRow, kwTip, kwArea, scopeTip);

  const off = (ctx.onSettingChange || store.onSettingChange)((key, value) => {
    if (key === "shieldEnter") enterInput.checked = !!value;
    else if (key === "shieldRepeat") repeatInput.checked = !!value;
    else if (key === "shieldLevelBelow") levelInput.value = String(value ?? 0);
    else if (key === "shieldKeywords") kwArea.value = String(value || "");
  });
  ctx.onCleanup?.(off);
  return off;
}

const chatShieldModule = defineModule({
  id: "chat-shield",
  name: "弹幕与公屏屏蔽",
  tab: "danmaku",
  order: 20,
  routes: ["room"],
  settings: {
    shieldKeywords: { type: "string", default: "" },
    shieldLevelBelow: { type: "number", min: 0, max: 80, integer: true, default: 0 },
    shieldEnter: { type: "boolean", default: false },
    shieldRepeat: { type: "boolean", default: false },
  },
  panel: {
    id: "chat-shield:panel",
    title: "弹幕与公屏屏蔽",
    tab: "danmaku",
    order: 20,
    render: renderShieldPanel,
  },
  mount(ctx) {
    return mountChatShield(ctx);
  },
});

/* ==================== 3. chat-favorites (F043, sharded dyex:favorites) ==================== */
function renderFavoritesPanel(container, ctx = {}) {
  const doc = container.ownerDocument || document;
  const store = ctx.storage || storage;
  const sender = ctx.chatSender || chatSender;

  const headerRow = doc.createElement("div");
  headerRow.className = "dyex-row";
  headerRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;";
  const countBadge = doc.createElement("span");
  countBadge.className = "dyex-chip dyex-hint";
  const clearBtn = doc.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "dyex-btn dyex-btn-danger";
  clearBtn.textContent = "清空收藏";
  headerRow.append(countBadge, clearBtn);

  const searchRow = doc.createElement("div");
  searchRow.className = "dyex-row";
  const searchInput = doc.createElement("input");
  searchInput.type = "text";
  searchInput.className = "dyex-input";
  searchInput.style.flex = "1";
  searchInput.placeholder = "搜索收藏";
  searchRow.append(searchInput);

  const addRow = doc.createElement("div");
  addRow.className = "dyex-row";
  addRow.style.cssText = "display:flex;align-items:center;gap:6px;";
  const addInput = doc.createElement("input");
  addInput.type = "text";
  addInput.className = "dyex-input";
  addInput.style.flex = "1";
  addInput.placeholder = "手动添加一条收藏";
  const addBtn = doc.createElement("button");
  addBtn.type = "button";
  addBtn.className = "dyex-btn dyex-btn-primary";
  addBtn.textContent = "添加";
  addRow.append(addInput, addBtn);

  const listBox = doc.createElement("div");
  listBox.className = "dyex-fav-list";
  listBox.style.cssText = "max-height:180px;overflow-y:auto;margin:6px 0;";

  const tip = doc.createElement("div");
  tip.className = "dyex-hint dyex-desc";
  tip.textContent = "悬停画面弹幕或右侧聊天条目点「收藏」即可加入；点列表文字填充到发送框";

  container.append(headerRow, searchRow, addRow, listBox, tip);

  const CLEAR_IDLE_TEXT = "清空收藏";
  const CLEAR_ARMED_TEXT = "确认清空？";
  const CLEAR_ARM_MS = 3000;
  let clearArmed = false;
  let clearTimer = null;

  const scheduleTimer = (fn, ms) =>
    typeof ctx.setTimeout === "function" ? ctx.setTimeout(fn, ms) : setTimeout(fn, ms);
  const cancelTimer = (id) => {
    if (typeof ctx.clearTimeout === "function") ctx.clearTimeout(id);
    else clearTimeout(id);
  };

  function disarmClear() {
    if (clearTimer !== null && clearTimer !== undefined) {
      cancelTimer(clearTimer);
      clearTimer = null;
    }
    if (!clearArmed) return;
    clearArmed = false;
    clearBtn.textContent = CLEAR_IDLE_TEXT;
    clearBtn.removeAttribute?.("data-armed");
  }

  function readList() {
    return normalizeFavorites(store.getShard(STORAGE_KEYS.FAVORITES, []));
  }

  function renderList() {
    const list = readList();
    countBadge.textContent = `共 ${list.length} / 300 条`;
    clearBtn.disabled = list.length === 0;
    if (clearBtn.disabled) disarmClear();
    const shown = filterFavorites(list, searchInput.value);
    listBox.replaceChildren();
    if (!shown.length) {
      const empty = doc.createElement("div");
      empty.className = "dyex-hint";
      empty.textContent = list.length ? "没有匹配的收藏" : "暂无收藏";
      listBox.append(empty);
      return;
    }

    for (const text of shown) {
      const row = doc.createElement("div");
      row.className = "dyex-fav-item dyex-row";
      row.style.cssText =
        "display:flex;align-items:center;gap:6px;padding:3px 0;border-bottom:1px solid rgba(255,255,255,.08);";

      const label = doc.createElement("span");
      label.className = "dyex-fav-text";
      label.style.cssText =
        "flex:1;min-width:0;cursor:pointer;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
      label.textContent = text;
      label.title = "点击填充到发送框";
      label.addEventListener("click", async () => {
        const ok = await fillChat(text, { doc, signal: ctx.signal });
        notify(
          ctx,
          ok ? "已填充到发送框" : "填充失败：请确认已登录抖音，且聊天输入框可用",
          ok ? "success" : "error"
        );
      });

      const sendBtn = doc.createElement("button");
      sendBtn.type = "button";
      sendBtn.className = "dyex-btn dyex-btn-primary";
      sendBtn.style.cssText = "padding:2px 8px;font-size:11px;";
      sendBtn.textContent = "发送";
      sendBtn.title = "直接发送这条收藏";
      sendBtn.addEventListener("click", async () => {
        // BUG-7 修复：收藏快捷发送默认 record: false
        const ok = await sender.sendChat(text, {
          record: false,
          source: "favorite",
          allowExpand: true,
        });
        if (!ok) notify(ctx, "发送失败：请确认已登录抖音，且聊天输入框可用", "error");
      });

      const delBtn = doc.createElement("button");
      delBtn.type = "button";
      delBtn.className = "dyex-btn";
      delBtn.style.cssText = "padding:2px 8px;font-size:11px;";
      delBtn.textContent = "删除";
      delBtn.title = "从收藏中删除";
      delBtn.addEventListener("click", () => {
        store.setShard(STORAGE_KEYS.FAVORITES, removeFavorite(readList(), text));
      });

      row.append(label, sendBtn, delBtn);
      listBox.append(row);
    }
  }

  function handleAdd() {
    const raw = addInput.value;
    if (!raw.trim()) return;
    const list = readList();
    if (hasFavorite(list, raw)) {
      addInput.value = "";
      notify(ctx, "这条弹幕已在收藏中");
      return;
    }
    store.setShard(STORAGE_KEYS.FAVORITES, addFavorite(list, raw));
    addInput.value = "";
    notify(ctx, "已添加到收藏", "success");
  }

  searchInput.addEventListener("input", renderList);
  addBtn.addEventListener("click", handleAdd);
  addInput.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    handleAdd();
  });
  clearBtn.addEventListener("click", () => {
    const list = readList();
    if (!list.length) {
      disarmClear();
      return;
    }
    if (!clearArmed) {
      clearArmed = true;
      clearBtn.textContent = CLEAR_ARMED_TEXT;
      clearBtn.setAttribute?.("data-armed", "1");
      clearTimer = scheduleTimer(() => {
        clearTimer = null;
        disarmClear();
      }, CLEAR_ARM_MS);
      return;
    }
    disarmClear();
    store.setShard(STORAGE_KEYS.FAVORITES, []);
    notify(ctx, "已清空收藏");
  });

  renderList();
  const offShard = store.onShardChange(STORAGE_KEYS.FAVORITES, renderList);
  const cleanup = () => {
    disarmClear();
    offShard?.();
  };
  ctx.onCleanup?.(cleanup);
  return cleanup;
}

const chatFavoritesModule = defineModule({
  id: "chat-favorites",
  name: "弹幕收藏",
  tab: "interact",
  order: 10,
  routes: ["room"],
  settings: {
    dmFavorites: {
      type: "array",
      default: () => [],
      storage: STORAGE_KEYS.FAVORITES,
      normalize: normalizeFavorites,
    },
  },
  panel: {
    id: "chat-favorites:panel",
    title: "弹幕收藏",
    tab: "interact",
    order: 10,
    render: renderFavoritesPanel,
  },
});

/* ==================== 4. chat-history (F040, sharded dyex:history, cap 200, BUG-3/7) ==================== */
function renderHistoryPanel(container, ctx = {}) {
  const doc = container.ownerDocument || document;
  const store = ctx.storage || storage;

  const { row: toggleRow, input: toggleInput } = makeCheckboxRow(
    doc,
    "chatHistoryKeys",
    "输入框上下键（↑/↓）调取已发送的弹幕",
    store
  );

  const capRow = doc.createElement("div");
  capRow.className = "dyex-row";
  capRow.style.cssText = "display:flex;align-items:center;gap:6px;flex-wrap:wrap;";
  const capLabel = doc.createElement("span");
  capLabel.textContent = "历史记录容量";
  const capInput = doc.createElement("input");
  capInput.type = "number";
  capInput.className = "dyex-input";
  capInput.min = String(HISTORY_CAPACITY_MIN);
  capInput.max = String(HISTORY_CAPACITY_MAX);
  capInput.step = "10";
  capInput.style.width = "72px";
  capInput.dataset.key = "chatHistoryMax";
  capInput.value = String(getHistoryLimit(store));
  capInput.addEventListener("change", () => {
    const nextMax = store.setSetting("chatHistoryMax", Number(capInput.value) || HISTORY_CAPACITY_MAX);
    capInput.value = String(nextMax);
    const cur = getChatHistory(store);
    if (cur.length > nextMax) {
      store.setShard(STORAGE_KEYS.HISTORY, cur.slice(-nextMax));
    }
    updateCount();
  });
  const capUnit = doc.createElement("span");
  capUnit.textContent = `条（${HISTORY_CAPACITY_MIN}~${HISTORY_CAPACITY_MAX}）`;
  capRow.append(capLabel, capInput, capUnit);

  const statusRow = doc.createElement("div");
  statusRow.className = "dyex-row";
  statusRow.style.cssText = "display:flex;align-items:center;justify-content:space-between;gap:8px;";
  const countChip = doc.createElement("span");
  countChip.className = "dyex-chip dyex-hint";
  const clearBtn = doc.createElement("button");
  clearBtn.type = "button";
  clearBtn.className = "dyex-btn dyex-btn-danger";
  clearBtn.textContent = "清空历史";
  clearBtn.addEventListener("click", () => {
    const list = getChatHistory(store);
    if (!list.length) return;
    clearChatHistory(store);
    notify(ctx, "已清空发送历史");
  });
  statusRow.append(countChip, clearBtn);

  const hint = doc.createElement("div");
  hint.className = "dyex-hint dyex-desc";
  hint.textContent = "仅记录手动发送的弹幕，+1 / 收藏 / 循环 / 福袋发送不会污染历史";

  container.append(toggleRow, capRow, statusRow, hint);

  function updateCount() {
    const list = getChatHistory(store);
    const limit = getHistoryLimit(store);
    countChip.textContent = `已记录 ${list.length} / ${limit} 条`;
    clearBtn.disabled = list.length === 0;
  }

  updateCount();
  const offSetting = (ctx.onSettingChange || store.onSettingChange)((key, value) => {
    if (key === "chatHistoryKeys") toggleInput.checked = !!value;
    else if (key === "chatHistoryMax") {
      capInput.value = String(value ?? HISTORY_CAPACITY_MAX);
      updateCount();
    }
  });
  const offShard = store.onShardChange(STORAGE_KEYS.HISTORY, updateCount);

  const cleanup = () => {
    offSetting?.();
    offShard?.();
  };
  ctx.onCleanup?.(cleanup);
  return cleanup;
}

const chatHistoryModule = defineModule({
  id: "chat-history",
  name: "发送历史（↑/↓）",
  tab: "interact",
  order: 20,
  routes: ["room"],
  settings: {
    chatHistoryKeys: { type: "boolean", default: true },
    chatHistoryMax: {
      type: "number",
      min: HISTORY_CAPACITY_MIN,
      max: HISTORY_CAPACITY_MAX,
      integer: true,
      default: HISTORY_CAPACITY_MAX,
    },
    chatHistory: {
      type: "array",
      default: () => [],
      storage: STORAGE_KEYS.HISTORY,
      normalize: (raw) => normalizeHistory(raw, HISTORY_CAPACITY_MAX),
    },
  },
  panel: {
    id: "chat-history:panel",
    title: "发送历史（↑/↓）",
    tab: "interact",
    order: 20,
    render: renderHistoryPanel,
  },
  mount(ctx) {
    return mountChatHistory(ctx);
  },
});

export default [
  chatSenderLegacyModule,
  chatShieldModule,
  chatFavoritesModule,
  chatHistoryModule,
];
