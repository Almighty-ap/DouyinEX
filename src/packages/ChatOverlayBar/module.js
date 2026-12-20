import { defineModule } from "../../core/registry.js";
import { storage, STORAGE_KEYS } from "../../core/storage.js";
import { eventBus } from "../../core/eventBus.js";
import { toast } from "../../common/dom.js";
import {
  normalizeBlacklist,
  addBlockedUser,
  removeBlockedUser,
  listBlockedUsers,
  clearBlacklist,
  countBlacklist,
  normalizeUsername,
} from "../../lib/chatFilterPro.js";
import { mountChatOverlayBar } from "./OverlayBar.js";

function notify(ctx, message, type = "info") {
  if (typeof ctx?.toast === "function") {
    ctx.toast(message, type);
    return;
  }
  const bus = ctx?.eventBus || eventBus;
  if (bus?.listenerCount?.("ui:toast") > 0) {
    bus.emit("ui:toast", { message, msg: message, text: message, type });
    return;
  }
  toast(message, type);
}

function renderOverlayBarPanel(container, ctx = {}) {
  const doc = container.ownerDocument || document;
  const store = ctx.storage || storage;
  const ui = ctx.ui;
  const getWebRid = () => ctx.webRid || ctx.route?.webRid || null;

  // 1. 悬浮操作条与实验性锁滚配置
  if (ui) {
    container.append(
      ui.createSwitchRow({
        label: "启用公屏悬浮操作条",
        desc: "零侵入 Shadow DOM 单实例操作条，悬停触发 +1 / 收藏 / @回复 / 复制 / 屏蔽 / 拉黑",
        key: "chatOverlayEnabled",
      }),
      ui.createSwitchRow({
        label: "操作条显示 +1 按钮",
        desc: "内置 800ms 防连点冷却，跟发默认不计入手动发送历史",
        key: "plus1",
      }),
      ui.createSelectRow({
        label: "快捷拉黑默认范围",
        desc: "点击公屏操作条或悬浮弹幕「拉黑」时的默认生效范围",
        key: "chatBlacklistDefaultScope",
        options: [
          { value: "room", label: "仅当前直播间" },
          { value: "global", label: "全局所有直播间" },
        ],
      }),
      ui.createSwitchRow({
        label: "悬停暂停公屏自动滚底",
        desc: "鼠标悬停右侧公屏或操作条时温和暂停自动滚底，方便挑选弹幕 +1；滚轮仍可自由上下翻看",
        key: "chatHoverScrollLock",
      }),
      ui.createDivider()
    );
  }

  // 2. 用户黑名单管理（分片 dyex:blacklist，支持本房 & 全局）
  const blHeader = doc.createElement("div");
  blHeader.className = "dyex-row";

  const blTitle = doc.createElement("span");
  blTitle.className = "dyex-label";
  blTitle.textContent = "用户黑名单";

  const countBadge = doc.createElement("span");
  countBadge.className = "dyex-badge";

  blHeader.append(blTitle, countBadge);

  // 作用域筛选 Chips
  let activeScope = "all";
  const filterRow = doc.createElement("div");
  filterRow.className = "dyex-row-inline";

  const scopeDefs = [
    { id: "all", label: "全部" },
    { id: "room", label: "当前房间" },
    { id: "global", label: "全局" },
  ];
  const scopeChips = new Map();

  for (const def of scopeDefs) {
    const chip = ui
      ? ui.createChip({
          label: def.label,
          active: def.id === activeScope,
          onClick: () => {
            activeScope = def.id;
            for (const [k, el] of scopeChips.entries()) {
              el.setActive ? el.setActive(k === activeScope) : el.classList.toggle("is-active", k === activeScope);
            }
            renderList();
          },
        })
      : doc.createElement("button");
    if (!ui) {
      chip.type = "button";
      chip.className = `dyex-chip${def.id === activeScope ? " is-active" : ""}`;
      chip.textContent = def.label;
      chip.addEventListener("click", () => {
        activeScope = def.id;
        for (const [k, el] of scopeChips.entries()) el.classList.toggle("is-active", k === activeScope);
        renderList();
      });
    }
    scopeChips.set(def.id, chip);
    filterRow.appendChild(chip);
  }

  // 搜索框
  const searchRow = doc.createElement("div");
  searchRow.className = "dyex-row";
  const searchInput = doc.createElement("input");
  searchInput.type = "text";
  searchInput.className = "dyex-input dyex-grow";
  searchInput.placeholder = "搜索已拉黑的用户名或 ID";
  searchRow.appendChild(searchInput);

  // 手动添加行
  const addRow = doc.createElement("div");
  addRow.className = "dyex-row-inline";

  const addInput = doc.createElement("input");
  addInput.type = "text";
  addInput.className = "dyex-input dyex-grow";
  addInput.placeholder = "手动输入要拉黑的用户名";

  const scopeSelect = doc.createElement("select");
  scopeSelect.className = "dyex-select";
  scopeSelect.style.minWidth = "78px";
  const optRoom = doc.createElement("option");
  optRoom.value = "room";
  optRoom.textContent = "本房";
  const optGlobal = doc.createElement("option");
  optGlobal.value = "global";
  optGlobal.textContent = "全局";
  scopeSelect.append(optRoom, optGlobal);
  scopeSelect.value =
    store.getSettings().chatBlacklistDefaultScope === "global" || !getWebRid() ? "global" : "room";

  const addBtn = doc.createElement("button");
  addBtn.type = "button";
  addBtn.className = "dyex-btn dyex-btn-primary";
  addBtn.textContent = "拉黑";

  addRow.append(addInput, scopeSelect, addBtn);

  // 列表容器
  const listBox = doc.createElement("div");
  listBox.className = "dyex-list";

  // 底部清空操作
  const footerRow = doc.createElement("div");
  footerRow.className = "dyex-row";

  const clearRoomBtn = doc.createElement("button");
  clearRoomBtn.type = "button";
  clearRoomBtn.className = "dyex-btn dyex-btn-sm";
  clearRoomBtn.textContent = "清空本房";

  const clearAllBtn = doc.createElement("button");
  clearAllBtn.type = "button";
  clearAllBtn.className = "dyex-btn dyex-btn-danger dyex-btn-sm";
  clearAllBtn.textContent = "清空全部";

  footerRow.append(clearRoomBtn, clearAllBtn);

  const tip = doc.createElement("p");
  tip.className = "dyex-hint";
  tip.textContent = "拉黑同时生效于右侧公屏与画面悬浮弹幕；已同步注册「复制 / 拉黑」至悬浮弹幕悬停条";

  container.append(blHeader, filterRow, searchRow, addRow, listBox, footerRow, tip);

  function readBlacklist() {
    return normalizeBlacklist(store.getShard(STORAGE_KEYS.BLACKLIST));
  }

  let roomConfirm = null;
  let allConfirm = null;

  function renderList() {
    const bl = readBlacklist();
    const rid = getWebRid();
    const stats = countBlacklist(bl, rid);
    countBadge.textContent = `全局 ${stats.global} · 本房 ${stats.room}`;

    clearRoomBtn.disabled = !rid || stats.room === 0;
    clearAllBtn.disabled = stats.total === 0;
    if (clearRoomBtn.disabled) roomConfirm?.disarm();
    if (clearAllBtn.disabled) allConfirm?.disarm();

    const entries = listBlockedUsers(bl, {
      scope: activeScope,
      webRid: rid,
      query: searchInput.value,
    });

    listBox.replaceChildren();
    if (!entries.length) {
      const empty = doc.createElement("div");
      empty.className = "dyex-hint";
      empty.textContent = stats.total ? "当前筛选下暂无匹配黑名单" : "暂无拉黑用户";
      listBox.appendChild(empty);
      return;
    }

    for (const item of entries) {
      const row = doc.createElement("div");
      row.className = "dyex-list-item";

      const label = doc.createElement("span");
      label.className = "dyex-list-text";
      const display = item.nickname || `ID:${item.userId}`;
      label.textContent = item.userId && item.nickname ? `${item.nickname} (${item.userId})` : display;
      label.title = display;

      const badge = doc.createElement("span");
      badge.className = "dyex-badge";
      badge.textContent =
        item.scope === "global"
          ? "全局"
          : item.webRid && item.webRid !== rid
            ? `房间 ${item.webRid}`
            : "本房";

      const rmBtn = doc.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "dyex-btn dyex-btn-sm";
      rmBtn.textContent = "移除";
      rmBtn.addEventListener("click", () => {
        const next = removeBlockedUser(readBlacklist(), item, {
          scope: item.scope,
          webRid: item.webRid || rid,
        });
        store.setShard(STORAGE_KEYS.BLACKLIST, next);
        notify(ctx, `已移除「${display}」`);
      });

      row.append(label, badge, rmBtn);
      listBox.appendChild(row);
    }
  }

  function handleAdd() {
    const clean = normalizeUsername(addInput.value);
    if (!clean) return;
    const rid = getWebRid();
    const chosenScope = scopeSelect.value === "room" && rid ? "room" : "global";
    const next = addBlockedUser(readBlacklist(), { nickname: clean }, { scope: chosenScope, webRid: rid });
    store.setShard(STORAGE_KEYS.BLACKLIST, next);
    addInput.value = "";
    notify(ctx, `已拉黑「${clean}」（${chosenScope === "global" ? "全局" : "本房"}）`, "success");
  }

  searchInput.addEventListener("input", renderList);
  addBtn.addEventListener("click", handleAdd);
  addInput.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    e.preventDefault();
    handleAdd();
  });

  const scheduleTimer = (fn, ms) =>
    typeof ctx.setTimeout === "function" ? ctx.setTimeout(fn, ms) : setTimeout(fn, ms);

  function bindTwoStepConfirm(btn, { idleText, armedText, armedDanger = false, canRun, onConfirm, onArm }) {
    let armed = false;
    let timer = null;

    const disarm = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (!armed) return;
      armed = false;
      btn.textContent = idleText;
      if (armedDanger) btn.classList.remove("dyex-btn-danger");
    };

    btn.addEventListener("click", () => {
      if (!canRun()) {
        disarm();
        return;
      }
      if (!armed) {
        onArm?.();
        armed = true;
        btn.textContent = armedText;
        if (armedDanger) btn.classList.add("dyex-btn-danger");
        timer = scheduleTimer(() => {
          timer = null;
          disarm();
        }, 3000);
        return;
      }
      disarm();
      onConfirm();
    });

    return { disarm };
  }

  roomConfirm = bindTwoStepConfirm(clearRoomBtn, {
    idleText: "清空本房",
    armedText: "确认清空？",
    armedDanger: true,
    canRun: () => {
      const rid = getWebRid();
      return !!rid && countBlacklist(readBlacklist(), rid).room > 0;
    },
    onArm: () => allConfirm?.disarm(),
    onConfirm: () => {
      const rid = getWebRid();
      if (!rid) return;
      store.setShard(STORAGE_KEYS.BLACKLIST, clearBlacklist(readBlacklist(), { scope: "room", webRid: rid }));
      notify(ctx, "已清空当前房间黑名单");
    },
  });

  allConfirm = bindTwoStepConfirm(clearAllBtn, {
    idleText: "清空全部",
    armedText: "确认清空？",
    canRun: () => countBlacklist(readBlacklist(), getWebRid()).total > 0,
    onArm: () => roomConfirm?.disarm(),
    onConfirm: () => {
      store.setShard(STORAGE_KEYS.BLACKLIST, clearBlacklist(readBlacklist(), { scope: "all" }));
      notify(ctx, "已清空全部黑名单");
    },
  });

  renderList();
  const offShard = store.onShardChange(STORAGE_KEYS.BLACKLIST, renderList);
  const offSetting = (ctx.onSettingChange || store.onSettingChange)((key, val) => {
    if (key === "chatBlacklistDefaultScope") {
      scopeSelect.value = val === "global" || !getWebRid() ? "global" : "room";
    }
  });

  const cleanup = () => {
    roomConfirm?.disarm();
    allConfirm?.disarm();
    offShard?.();
    if (typeof ctx.onSettingChange !== "function") offSetting?.();
  };
  ctx.onCleanup?.(cleanup);
  return cleanup;
}

export default defineModule({
  id: "chat-overlay-bar",
  name: "公屏悬浮操作条与黑名单",
  tab: "danmaku",
  order: 25,
  routes: ["room"],
  replaces: ["legacy-chat-hover-btns"],
  settings: {
    plus1: { type: "boolean", default: true },
    chatOverlayEnabled: { type: "boolean", default: true },
    chatBlacklistDefaultScope: {
      type: "enum",
      enum: ["room", "global"],
      default: "room",
    },
    chatHoverScrollLock: { type: "boolean", default: true },
  },
  panel: {
    id: "chat-overlay-bar:panel",
    title: "公屏悬浮操作条与黑名单",
    tab: "danmaku",
    order: 25,
    render: renderOverlayBarPanel,
  },
  mount(ctx) {
    return mountChatOverlayBar(ctx);
  },
});
