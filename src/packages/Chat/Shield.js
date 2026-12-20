import shieldCss from "./Shield.css";
import { storage } from "../../core/storage.js";
import * as coreStyles from "../../core/styles.js";
import { eventBus } from "../../core/eventBus.js";
import { isElement } from "../../core/player.js";
import { chatSender } from "../../core/chatSender.js";
import {
  parseKeywords,
  matchKeywords,
  parseLevelFromSrc,
  createRepeatFilter,
  isActionableChatText,
} from "../../lib/filter.js";
import { makeFavoriteButton } from "./collect.js";
import { toast } from "../../common/dom.js";

export const ITEM = ".webcast-chatroom___item";
export const SYSTEM_MSG = ".webcast-chatroom__room-message";
export const LIST = ".webcast-chatroom___list";
export const PLUS_CLASS = "dyex-plus1";
export const FAV_CLASS = "dyex-fav";
export const BTN_ATTR = "data-dyex-btn";
export const HIDDEN_ATTR = "data-dyex-hidden";
export const LEGACY_BTNS_STYLE_ID = "dyex-chat-legacy-btns";

const SHIELD_RESCAN_KEYS = new Set([
  "shieldKeywords",
  "shieldLevelBelow",
  "shieldEnter",
  "shieldRepeat",
  "simpleMode",
]);

function notify(ctx, message, type = "info") {
  const bus = ctx?.eventBus || eventBus;
  if (bus?.listenerCount?.("ui:toast") > 0) {
    bus.emit("ui:toast", { message, msg: message, text: message, type });
    return;
  }
  toast(message, type);
}

/** 提取消息正文：去掉 +1 / 收藏 按钮文案；用户名与正文无稳定类名，取整条文本 */
export function getItemText(item) {
  const clone = item.cloneNode(true);
  clone.querySelectorAll(`[${BTN_ATTR}]`).forEach((n) => n.remove());
  return clone.textContent.replace(/\s+/g, " ").trim();
}

/** 拆出「用户名：正文」中的正文，拿不到分隔符时返回整条 */
export function getContentOnly(text) {
  const m = String(text || "").match(/^[^：:]{1,40}[：:]\s*(.+)$/);
  return m ? m[1] : String(text || "");
}

/** 送礼消息：正文不是普通文本节点，且「昵称：」后紧跟「送出了/赠送了」 */
export function isGiftMessage(item) {
  if (!isElement(item)) return false;
  if (item.querySelector(".webcast-chatroom___content-with-emoji-text")) return false;
  return /[：:]\s*(送出了|赠送了|送给)/.test(getItemText(item));
}

function hideItem(item) {
  item.style.display = "none";
  item.setAttribute(HIDDEN_ATTR, "1");
}

function textAtEvent(e, fallback) {
  const node = e && e.currentTarget;
  const item = isElement(node) && typeof node.closest === "function" ? node.closest(ITEM) : null;
  if (!item) return fallback;
  const text = getContentOnly(getItemText(item));
  return text || fallback;
}

/**
 * 挂载公屏屏蔽模块（`chat-shield`）：
 * 关键词 / 正则 / 用户等级 / 10s 重复 / 进场消息 / 简洁模式送礼隐藏。
 * 与悬停按钮（`legacy-chat-hover-btns`）完全解耦，Wave 2 取代悬停按钮时屏蔽能力不受影响。
 */
export function mountChatShield(ctx = {}) {
  const store = ctx.storage || storage;
  const signal = ctx.signal || null;
  const getS = () => (typeof ctx.getSettings === "function" ? ctx.getSettings() : store.getSettings());
  const isAborted = () => !!signal?.aborted;

  let rules = [];
  let rulesRaw = null;
  const isRepeat = createRepeatFilter(10000);
  let handled = new WeakSet();
  let listEl = null;
  let observer = null;

  function refreshRules() {
    const raw = getS().shieldKeywords;
    if (raw !== rulesRaw) {
      rulesRaw = raw;
      rules = parseKeywords(raw);
    }
  }

  function shouldHide(item) {
    if (item.matches(SYSTEM_MSG) || item.querySelector(SYSTEM_MSG)) return false;
    const s = getS();
    const text = getItemText(item);

    if (s.simpleMode && isGiftMessage(item)) return true;
    if (s.shieldEnter && /来了$/.test(text)) return true;

    if (s.shieldLevelBelow > 0) {
      const img = item.querySelector('img[src*="user_grade_level"]');
      const level = img ? parseLevelFromSrc(img.getAttribute("src")) : null;
      if (level !== null && level < s.shieldLevelBelow) return true;
    }

    const content = getContentOnly(text);
    if (rules.length && matchKeywords(content, rules)) return true;
    if (s.shieldRepeat && isRepeat(content)) return true;
    return false;
  }

  function processItem(item) {
    if (!isElement(item) || handled.has(item)) return;
    handled.add(item);
    refreshRules();
    if (shouldHide(item)) {
      hideItem(item);
    }
  }

  function scan(node) {
    if (!isElement(node)) return;
    if (node.matches(ITEM)) processItem(node);
    node.querySelectorAll?.(ITEM).forEach(processItem);
  }

  function resolveList() {
    if (isAborted() || typeof document === "undefined") return null;
    const found = document.querySelector(LIST);
    if (found && found === listEl && found.isConnected) return listEl;
    observer?.disconnect();
    observer = null;
    listEl = found || null;
    if (!listEl) return null;
    listEl.querySelectorAll(ITEM).forEach(processItem);
    observer = new MutationObserver((muts) => {
      if (isAborted()) return;
      for (const m of muts) for (const n of m.addedNodes) scan(n);
    });
    observer.observe(listEl, { childList: true, subtree: true });
    return listEl;
  }

  function rescanAll() {
    if (isAborted() || typeof document === "undefined") return;
    handled = new WeakSet();
    document.querySelectorAll(`[${HIDDEN_ATTR}]`).forEach((el) => {
      el.style.display = "";
      el.removeAttribute(HIDDEN_ATTR);
    });
    resolveList();
    document.querySelectorAll(ITEM).forEach(processItem);
  }

  resolveList();
  const registerInterval =
    typeof ctx.setInterval === "function" ? ctx.setInterval : (fn, ms) => setInterval(fn, ms);
  const timerId = registerInterval(resolveList, 2000);
  const unsubSetting = (ctx.onSettingChange || store.onSettingChange)((key) => {
    if (!isAborted() && SHIELD_RESCAN_KEYS.has(key)) rescanAll();
  });

  let cleaned = false;
  const dispose = () => {
    if (cleaned) return;
    cleaned = true;
    if (typeof ctx.setInterval !== "function") clearInterval(timerId);
    if (typeof ctx.onSettingChange !== "function") unsubSetting?.();
    observer?.disconnect();
    observer = null;
    listEl = null;
    handled = new WeakSet();
  };

  ctx.onCleanup?.(dispose);
  return dispose;
}

/**
 * 挂载存量公屏悬停按钮模块（`legacy-chat-hover-btns`）：
 * 仅在该模块活跃（未被 Wave 2 `ChatOverlayBar` 取代）时才注入 `Shield.css` 并渲染 `+1` / 收藏按钮。
 */
export function mountLegacyChatHoverBtns(ctx = {}) {
  const store = ctx.storage || storage;
  const styleSvc = ctx.styles || coreStyles;
  const sender = ctx.chatSender || chatSender;
  const signal = ctx.signal || null;
  const getS = () => (typeof ctx.getSettings === "function" ? ctx.getSettings() : store.getSettings());
  const isAborted = () => !!signal?.aborted;

  let listEl = null;
  let observer = null;

  if (typeof document !== "undefined" && document.head) {
    styleSvc.applyStyle(document.head, LEGACY_BTNS_STYLE_ID, shieldCss);
  }

  function addButtons(item) {
    if (!isElement(item)) return;
    if (item.hasAttribute(HIDDEN_ATTR)) return;
    if (item.querySelector(`[${BTN_ATTR}]`)) return;
    if (isGiftMessage(item)) return;
    const itemText = getItemText(item);
    if (!isActionableChatText(itemText)) return;
    const text = getContentOnly(itemText);
    if (!text) return;

    if (getS().plus1) {
      const plus = document.createElement("span");
      plus.className = PLUS_CLASS;
      plus.setAttribute(BTN_ATTR, "plus");
      plus.textContent = "+1";
      plus.title = "跟发这条弹幕";
      plus.addEventListener("click", async (e) => {
        e.stopPropagation();
        // BUG-7 修复：公屏 +1 默认 record: false
        const ok = await sender.sendChat(textAtEvent(e, text), {
          record: false,
          source: "plus1",
          allowExpand: true,
        });
        if (!ok) notify(ctx, "发送失败：请确认已登录抖音，且聊天输入框可用", "error");
      });
      item.appendChild(plus);
    }
    item.appendChild(makeFavoriteButton(FAV_CLASS, (e) => textAtEvent(e, text), ctx));
  }

  function ensureButtonsOnHover(e) {
    if (isAborted()) return;
    const node = e.target;
    const item = isElement(node) && typeof node.closest === "function" ? node.closest(ITEM) : null;
    if (!item || item.hasAttribute(HIDDEN_ATTR)) return;
    if (item.querySelector(`[${BTN_ATTR}]`)) return;
    addButtons(item);
  }

  function scan(node) {
    if (!isElement(node)) return;
    if (node.matches(ITEM)) addButtons(node);
    node.querySelectorAll?.(ITEM).forEach(addButtons);
  }

  function resolveList() {
    if (isAborted() || typeof document === "undefined") return null;
    const found = document.querySelector(LIST);
    if (found && found === listEl && found.isConnected) return listEl;
    observer?.disconnect();
    observer = null;
    listEl = found || null;
    if (!listEl) return null;
    listEl.querySelectorAll(ITEM).forEach(addButtons);
    observer = new MutationObserver((muts) => {
      if (isAborted()) return;
      for (const m of muts) for (const n of m.addedNodes) scan(n);
    });
    observer.observe(listEl, { childList: true, subtree: true });
    return listEl;
  }

  function refreshButtons() {
    if (isAborted() || typeof document === "undefined") return;
    document.querySelectorAll(`[${BTN_ATTR}]`).forEach((el) => el.remove());
    resolveList();
    document.querySelectorAll(ITEM).forEach(addButtons);
  }

  resolveList();
  const registerInterval =
    typeof ctx.setInterval === "function" ? ctx.setInterval : (fn, ms) => setInterval(fn, ms);
  const timerId = registerInterval(resolveList, 2000);

  if (typeof document !== "undefined") {
    document.addEventListener("mouseover", ensureButtonsOnHover, signal ? { signal } : undefined);
  }

  const unsubSetting = (ctx.onSettingChange || store.onSettingChange)((key) => {
    if (!isAborted() && (key === "plus1" || key === "simpleMode")) {
      refreshButtons();
    }
  });

  let cleaned = false;
  const dispose = () => {
    if (cleaned) return;
    cleaned = true;
    if (typeof ctx.setInterval !== "function") clearInterval(timerId);
    if (typeof ctx.onSettingChange !== "function") unsubSetting?.();
    if (!signal && typeof document !== "undefined") {
      document.removeEventListener("mouseover", ensureButtonsOnHover);
    }
    observer?.disconnect();
    observer = null;
    listEl = null;
    if (typeof document !== "undefined") {
      document.querySelectorAll(`[${BTN_ATTR}]`).forEach((el) => el.remove());
      if (document.head) {
        styleSvc.removeStyle(document.head, LEGACY_BTNS_STYLE_ID);
      }
    }
  };

  ctx.onCleanup?.(dispose);
  return dispose;
}

/** 向后兼容入口 */
export function initChatShield(ctx) {
  return mountChatShield(ctx);
}
