/**
 * F046 / F047 / F051 公屏深度净化运行时：
 * - F046 精简用户名前缀徽章（CSS，严格豁免正文表情 img）
 * - F047 隐藏右侧榜单/活动条并拉高公屏列表（CSS）
 * - F051 隐藏底部独立进场条（`.webcast-chatroom___bottom-message` / `chatLists[1]`）、
 *        屏蔽「点赞/分享/关注」与「加分/亲密度里程」系统流水（经共享 `ctx.chatObserver` 监听，虚拟列表复用安全）与
 *        可选 `visibility: hidden` 占位隐藏防抖模式（通过 `document.documentElement.dataset.dyexSafeHide`
 *        协同门控所有折叠规则，绝不覆盖原生 flex 布局）。
 *
 * 硬约束：严禁对任何 React 虚拟列表节点调用 `.remove()`；全局使用 `isElement`。
 */

import { storage } from "../../core/storage.js";
import * as coreStyles from "../../core/styles.js";
import { isElement } from "../../core/player.js";
import { createChatObserver } from "../../core/chatObserver.js";
import {
  normalizeChatText,
  isLikeShareFollowSpam,
  isScoreOrIntimacySpam,
  buildChatPurifyCss,
} from "../../lib/chatFilterPro.js";

export const PURIFY_STYLE_ID = "dyex-chat-purify";
export const SPAM_ATTR = "data-dyex-purify-spam";
export const BOTTOM_ENTRY_ATTR = "data-dyex-bottom-entry";
export const SAFE_HIDE_ROOT_ATTR = "data-dyex-safe-hide";

const CHAT_LIST_SEL = ".webcast-chatroom___list";
const CHAT_ITEM_SEL = ".webcast-chatroom___item";
const CHAT_SYSTEM_SEL = ".webcast-chatroom__room-message";
const CHAT_CONTENT_SEL = ".webcast-chatroom___content-with-emoji-text";

const PURIFY_SETTING_KEYS = new Set([
  "chatStripBadges",
  "chatExpandHeight",
  "chatHideBottomEntryBar",
  "chatHideLikeShare",
  "chatHideScoreIntimacy",
  "chatSafeHideMode",
]);

function hasActiveSpamFilter(s) {
  return !!(s?.chatHideLikeShare || s?.chatHideScoreIntimacy);
}

/** 挂载公屏深度净化模块（绑定至 ctx.signal 与 ctx.onCleanup，切房零残留） */
export function mountChatPurify(ctx = {}) {
  const doc = ctx.doc || (typeof document !== "undefined" ? document : null);
  if (!doc) return () => {};

  const store = ctx.storage || storage;
  const styleSvc = ctx.styles || coreStyles;
  const signal = ctx.signal || null;

  const getS = () =>
    typeof ctx.getSettings === "function" ? ctx.getSettings() : store.getSettings();
  let disposed = false;
  const isAborted = () => !!signal?.aborted || disposed;

  let itemCache = new WeakMap(); // Element -> last checked text signature

  function syncSafeHideRootAttr(mode) {
    const rootEl = doc.documentElement;
    if (!rootEl) return;
    if (mode === "visibility") {
      if (rootEl.dataset) rootEl.dataset.dyexSafeHide = "visibility";
      else rootEl.setAttribute?.(SAFE_HIDE_ROOT_ATTR, "visibility");
    } else if (rootEl.dataset && "dyexSafeHide" in rootEl.dataset) {
      delete rootEl.dataset.dyexSafeHide;
    } else {
      rootEl.removeAttribute?.(SAFE_HIDE_ROOT_ATTR);
    }
  }

  function applyStyles() {
    if (isAborted()) return;
    const s = getS();
    const safeMode = s.chatSafeHideMode === "visibility" ? "visibility" : "collapse";
    syncSafeHideRootAttr(safeMode);

    if (!doc.head) return;
    const css = buildChatPurifyCss({
      chatStripBadges: !!s.chatStripBadges,
      chatExpandHeight: !!s.chatExpandHeight,
      chatHideBottomEntryBar: !!s.chatHideBottomEntryBar,
      chatHideLikeShare: !!s.chatHideLikeShare,
      chatHideScoreIntimacy: !!s.chatHideScoreIntimacy,
      chatSafeHideMode: safeMode,
    });
    if (css) {
      styleSvc.applyStyle(doc.head, PURIFY_STYLE_ID, css);
    } else {
      styleSvc.removeStyle(doc.head, PURIFY_STYLE_ID);
    }
  }

  /** 标记/还原第二条 `.webcast-chatroom___list`（`chatLists[1]` 底部独立进场区） */
  function syncBottomEntryStrip() {
    if (isAborted()) return;
    const hideBottom = !!getS().chatHideBottomEntryBar;
    const lists = doc.querySelectorAll?.(CHAT_LIST_SEL) || [];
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
    doc.querySelectorAll?.(`[${SPAM_ATTR}]`).forEach((el) => {
      el.removeAttribute(SPAM_ATTR);
    });
    itemCache = new WeakMap();
  }

  function clearAllBottomMarkers() {
    doc.querySelectorAll?.(`[${BOTTOM_ENTRY_ATTR}]`).forEach((el) => {
      el.removeAttribute(BOTTOM_ENTRY_ATTR);
    });
  }

  function evaluateItem(item) {
    if (isAborted() || !isElement(item)) return;
    const s = getS();
    const hideLike = !!s.chatHideLikeShare;
    const hideScore = !!s.chatHideScoreIntimacy;
    if (!hideLike && !hideScore) {
      if (item.hasAttribute(SPAM_ATTR)) item.removeAttribute(SPAM_ATTR);
      return;
    }

    const isSystemNode = !!(
      item.matches?.(CHAT_SYSTEM_SEL) || item.querySelector?.(CHAT_SYSTEM_SEL)
    );
    const rawText = normalizeChatText(item.textContent);
    const hasChatContentNode = !!item.querySelector?.(CHAT_CONTENT_SEL);
    const sig = `${hideLike ? 1 : 0}${hideScore ? 1 : 0}\0${isSystemNode ? 1 : 0}\0${hasChatContentNode ? 1 : 0}\0${rawText}`;
    if (itemCache.get(item) === sig) return;
    itemCache.set(item, sig);

    const matchLike =
      hideLike && !isSystemNode && isLikeShareFollowSpam(rawText, { hasChatContentNode });
    const matchScore = hideScore && isScoreOrIntimacySpam(rawText, { hasChatContentNode });

    if (matchLike || matchScore) {
      item.setAttribute(SPAM_ATTR, "1");
    } else if (item.hasAttribute(SPAM_ATTR)) {
      item.removeAttribute(SPAM_ATTR);
    }
  }

  function scanList(targetList = null) {
    if (isAborted() || !hasActiveSpamFilter(getS())) return;
    const scope = targetList || doc;
    scope.querySelectorAll?.(CHAT_ITEM_SEL).forEach(evaluateItem);
  }

  const ownsObserver = !ctx.chatObserver;
  const chatObs =
    ctx.chatObserver ||
    createChatObserver({
      doc,
      MutationObserverCtor: ctx.MutationObserverCtor,
      setIntervalFn:
        typeof ctx.setInterval === "function" ? ctx.setInterval : (fn, ms) => setInterval(fn, ms),
      clearIntervalFn:
        typeof ctx.clearInterval === "function" ? ctx.clearInterval : (id) => clearInterval(id),
      listSelector: CHAT_LIST_SEL,
      itemSelector: CHAT_ITEM_SEL,
    });

  const unsubObs = chatObs.subscribe({
    id: "chat-purify",
    signal,
    isActive: () => !isAborted() && hasActiveSpamFilter(getS()),
    onItems(items) {
      if (isAborted() || !hasActiveSpamFilter(getS())) return;
      items.forEach(evaluateItem);
    },
    onListChange(listEl) {
      if (isAborted()) return;
      syncBottomEntryStrip();
      if (listEl && hasActiveSpamFilter(getS())) {
        scanList(listEl);
      }
    },
  });

  function syncAll() {
    if (isAborted()) return;
    applyStyles();
    syncBottomEntryStrip();
    chatObs.refresh();
    if (!hasActiveSpamFilter(getS())) {
      clearAllSpamMarkers();
    } else {
      scanList(chatObs.getListElement?.() || doc);
    }
  }

  syncAll();

  const unsubSetting = (ctx.onSettingChange || store.onSettingChange)((key) => {
    if (!isAborted() && PURIFY_SETTING_KEYS.has(key)) {
      syncAll();
    }
  });

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener?.("abort", dispose);
    unsubObs?.();
    if (ownsObserver) chatObs.destroy();
    if (typeof ctx.onSettingChange !== "function") unsubSetting?.();
    syncSafeHideRootAttr("collapse");
    clearAllSpamMarkers();
    clearAllBottomMarkers();
    if (doc.head) {
      styleSvc.removeStyle(doc.head, PURIFY_STYLE_ID);
    }
  };

  signal?.addEventListener?.("abort", dispose, { once: true });
  ctx.onCleanup?.(dispose);
  return dispose;
}
