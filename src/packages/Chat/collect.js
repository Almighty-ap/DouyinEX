import { storage, STORAGE_KEYS } from "../../core/storage.js";
import { eventBus } from "../../core/eventBus.js";
import { toast } from "../../common/dom.js";
import { addFavorite, hasFavorite, normalizeFavorites } from "../../lib/favorites.js";

/**
 * 弹幕收藏（F043，300 条上限，分片存储 `dyex:favorites`）：
 * 画面悬浮弹幕与右侧聊天列表共用同一份分片数据，跨标签页自动同步。
 */

function resolveStorage(ctx) {
  return ctx?.storage || storage;
}

function notify(ctx, message, type = "info") {
  const bus = ctx?.eventBus || eventBus;
  if (bus?.listenerCount?.("ui:toast") > 0) {
    bus.emit("ui:toast", { message, msg: message, text: message, type });
    return;
  }
  toast(message, type);
}

export function getFavorites(ctx) {
  const store = resolveStorage(ctx);
  return normalizeFavorites(store.getShard(STORAGE_KEYS.FAVORITES, []));
}

export function saveFavorites(list, ctx) {
  const store = resolveStorage(ctx);
  return store.setShard(STORAGE_KEYS.FAVORITES, normalizeFavorites(list));
}

export function collectDanmaku(text, ctx) {
  const value = String(text == null ? "" : text).trim();
  if (!value) return false;
  const list = getFavorites(ctx);
  if (hasFavorite(list, value)) {
    notify(ctx, "这条弹幕已在收藏中");
    return false;
  }
  saveFavorites(addFavorite(list, value), ctx);
  notify(ctx, "已收藏弹幕", "success");
  return true;
}

/**
 * 收藏按钮：className 由调用方决定（画面弹幕层与聊天列表样式不同）。
 * text 可以是字符串，也可以是 (event) => string —— 聊天列表的虚拟列表会复用条目节点，
 * 需要在点击那一刻按当前 DOM 重新取正文。
 */
export function makeFavoriteButton(className, text, ctx) {
  const btn = document.createElement("span");
  btn.className = className;
  btn.setAttribute("data-dyex-btn", "fav");
  btn.textContent = "收藏";
  btn.title = "收藏这条弹幕（可在 DouyinEX 面板的弹幕收藏中查看）";
  btn.addEventListener("click", (e) => {
    e.stopPropagation();
    collectDanmaku(typeof text === "function" ? text(e) : text, ctx);
  });
  return btn;
}
