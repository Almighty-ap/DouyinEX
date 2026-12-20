/**
 * F046 / F047 / F051 公屏深度净化运行时：
 * - F046 精简用户名前缀徽章（CSS，严格豁免正文表情 img）
 * - F047 隐藏右侧榜单/活动条并拉高公屏列表（CSS）
 * - F051 隐藏底部独立进场条（`.webcast-chatroom___bottom-message` / `chatLists[1]`）、
 *        屏蔽「点赞/分享/关注」系统流水（MutationObserver，虚拟列表复用安全）与
 *        可选 `visibility: hidden` 占位隐藏防抖模式。
 *
 * 硬约束：严禁对任何 React 虚拟列表节点调用 `.remove()`；全局使用 `isElement`。
 */

import { storage } from "../../core/storage.js";
import * as coreStyles from "../../core/styles.js";
import { isElement } from "../../core/player.js";
import {
  normalizeChatText,
  isLikeShareFollowSpam,
  buildChatPurifyCss,
} from "../../lib/chatFilterPro.js";

export const PURIFY_STYLE_ID = "dyex-chat-purify";
export const SPAM_ATTR = "data-dyex-purify-spam";
export const BOTTOM_ENTRY_ATTR = "data-dyex-bottom-entry";

const CHAT_LIST_SEL = ".webcast-chatroom___list";
const CHAT_ITEM_SEL = ".webcast-chatroom___item";
const CHAT_SYSTEM_SEL = ".webcast-chatroom__room-message";
const CHAT_CONTENT_SEL = ".webcast-chatroom___content-with-emoji-text";

const PURIFY_SETTING_KEYS = new Set([
  "chatStripBadges",
  "chatExpandHeight",
  "chatHideBottomEntryBar",
  "chatHideLikeShare",
  "chatSafeHideMode",
]);

function collectItemsFromNode(node, outSet) {
  if (!node) return;
  if (isElement(node)) {
    if (node.matches(CHAT_ITEM_SEL)) outSet.add(node);
    const ancestor = typeof node.closest === "function" ? node.closest(CHAT_ITEM_SEL) : null;
    if (ancestor) outSet.add(ancestor);
    node.querySelectorAll?.(CHAT_ITEM_SEL).forEach((el) => outSet.add(el));
    return;
  }
  const parent = node.parentElement;
  if (isElement(parent)) {
    const ancestor = typeof parent.closest === "function" ? parent.closest(CHAT_ITEM_SEL) : null;
    if (ancestor) outSet.add(ancestor);
  }
}

/** 挂载公屏深度净化模块（绑定至 ctx.signal 与 ctx.onCleanup，切房零残留） */
export function mountChatPurify(ctx = {}) {
  if (typeof document === "undefined") return () => {};

  const store = ctx.storage || storage;
  const styleSvc = ctx.styles || coreStyles;
  const signal = ctx.signal || null;

  const getS = () => (typeof ctx.getSettings === "function" ? ctx.getSettings() : store.getSettings());
  let disposed = false;
  const isAborted = () => !!signal?.aborted || disposed;

  let listEl = null;
  let observer = null;
  let itemCache = new WeakMap(); // Element -> last checked text

  function applyStyles() {
    if (isAborted() || !document.head) return;
    const s = getS();
    const css = buildChatPurifyCss({
      chatStripBadges: !!s.chatStripBadges,
      chatExpandHeight: !!s.chatExpandHeight,
      chatHideBottomEntryBar: !!s.chatHideBottomEntryBar,
      chatHideLikeShare: !!s.chatHideLikeShare,
      chatSafeHideMode: s.chatSafeHideMode === "visibility" ? "visibility" : "collapse",
    });
    if (css) {
      styleSvc.applyStyle(document.head, PURIFY_STYLE_ID, css);
    } else {
      styleSvc.removeStyle(document.head, PURIFY_STYLE_ID);
    }
  }

  /** 标记/还原第二条 `.webcast-chatroom___list`（`chatLists[1]` 底部独立进场区） */
  function syncBottomEntryStrip() {
    if (isAborted()) return;
    const hideBottom = !!getS().chatHideBottomEntryBar;
    const lists = document.querySelectorAll(CHAT_LIST_SEL);
    lists.forEach((el, idx) => {
      if (!isElement(el)) return;
      if (hideBottom && idx >= 1) {
        if (el.getAttribute(BOTTOM_ENTRY_ATTR) !== "1") {
          el.setAttribute(BOTTOM_ENTRY_ATTR, "1");
        }
      } else if (el.hasAttribute(BOTTOM_ENTRY_ATTR)) {
        el.removeAttribute(BOTTOM_ENTRY_ATTR);
      }
    });
  }

  function clearAllSpamMarkers() {
    document.querySelectorAll(`[${SPAM_ATTR}]`).forEach((el) => {
      el.removeAttribute(SPAM_ATTR);
    });
    itemCache = new WeakMap();
  }

  function clearAllBottomMarkers() {
    document.querySelectorAll(`[${BOTTOM_ENTRY_ATTR}]`).forEach((el) => {
      el.removeAttribute(BOTTOM_ENTRY_ATTR);
    });
  }

  function evaluateItem(item) {
    if (!isElement(item)) return;
    if (!getS().chatHideLikeShare) {
      if (item.hasAttribute(SPAM_ATTR)) item.removeAttribute(SPAM_ATTR);
      return;
    }

    if (item.matches(CHAT_SYSTEM_SEL) || item.querySelector(CHAT_SYSTEM_SEL)) {
      if (item.hasAttribute(SPAM_ATTR)) item.removeAttribute(SPAM_ATTR);
      return;
    }

    const rawText = normalizeChatText(item.textContent);
    const hasChatContentNode = !!item.querySelector(CHAT_CONTENT_SEL);
    const sig = `${hasChatContentNode ? 1 : 0}\0${rawText}`;
    if (itemCache.get(item) === sig) return;
    itemCache.set(item, sig);

    if (isLikeShareFollowSpam(rawText, { hasChatContentNode })) {
      item.setAttribute(SPAM_ATTR, "1");
    } else if (item.hasAttribute(SPAM_ATTR)) {
      item.removeAttribute(SPAM_ATTR);
    }
  }

  function disconnectObserver() {
    observer?.disconnect();
    observer = null;
    listEl = null;
  }

  function syncObserverAndScan() {
    if (isAborted()) return;
    syncBottomEntryStrip();

    if (!getS().chatHideLikeShare) {
      disconnectObserver();
      clearAllSpamMarkers();
      return;
    }

    const found = document.querySelector(CHAT_LIST_SEL);
    if (!isElement(found)) {
      disconnectObserver();
      return;
    }

    if (found === listEl && found.isConnected && observer) {
      return;
    }

    disconnectObserver();
    listEl = found;
    listEl.querySelectorAll(CHAT_ITEM_SEL).forEach(evaluateItem);

    if (typeof MutationObserver === "function") {
      observer = new MutationObserver((mutations) => {
        if (isAborted() || !getS().chatHideLikeShare) return;
        const touched = new Set();
        for (const m of mutations) {
          if (m.type === "characterData") {
            collectItemsFromNode(m.target, touched);
          } else if (m.type === "childList") {
            for (const n of m.addedNodes) collectItemsFromNode(n, touched);
            collectItemsFromNode(m.target, touched);
          }
        }
        touched.forEach(evaluateItem);
      });
      observer.observe(listEl, {
        childList: true,
        subtree: true,
        characterData: true,
      });
    }
  }

  function syncAll() {
    if (isAborted()) return;
    applyStyles();
    syncObserverAndScan();
  }

  syncAll();

  const registerInterval =
    typeof ctx.setInterval === "function" ? ctx.setInterval : (fn, ms) => setInterval(fn, ms);
  const pollTimer = registerInterval(() => {
    if (isAborted()) return;
    const s = getS();
    if (s.chatHideBottomEntryBar || s.chatHideLikeShare) {
      syncObserverAndScan();
    }
  }, 1500);

  const unsubSetting = (ctx.onSettingChange || store.onSettingChange)((key) => {
    if (!isAborted() && PURIFY_SETTING_KEYS.has(key)) {
      syncAll();
    }
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener?.("abort", dispose);
    if (typeof ctx.setInterval !== "function") clearInterval(pollTimer);
    if (typeof ctx.onSettingChange !== "function") unsubSetting?.();
    disconnectObserver();
    clearAllSpamMarkers();
    clearAllBottomMarkers();
    if (document.head) {
      styleSvc.removeStyle(document.head, PURIFY_STYLE_ID);
    }
  };

  signal?.addEventListener?.("abort", dispose, { once: true });
  ctx.onCleanup?.(dispose);
  return dispose;
}
