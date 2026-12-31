/**
 * F044 零侵入单实例 Open Shadow DOM 公屏悬浮操作条 + 双作用域用户黑名单 + 实验性悬停锁滚
 *
 * 硬约束：
 * - 严禁向 React 托管的 `.webcast-chatroom___item` 节点执行 `appendChild`；
 * - 严禁对任何 React 虚拟列表节点调用 `.remove()`；
 * - 全部 DOM 判定使用跨 realm 安全的 `isElement`，全部监听/定时器/样式绑定至 `ctx.signal` / `ctx.onCleanup`。
 */

import overlayBarCss from "./OverlayBar.css";
import { storage, STORAGE_KEYS } from "../../core/storage.js";
import * as coreStyles from "../../core/styles.js";
import { eventBus, EVENTS } from "../../core/eventBus.js";
import { isElement, player as defaultPlayer } from "../../core/player.js";
import { createChatObserver } from "../../core/chatObserver.js";
import { chatSender } from "../../core/chatSender.js";
import { danmakuBridge } from "../../core/danmakuBridge.js";
import { addFavorite, hasFavorite, normalizeFavorites } from "../../lib/favorites.js";
import {
  PLUS1_COOLDOWN_MS,
  normalizeChatText,
  normalizeUsername,
  parseChatRowText,
  formatMention,
  isOverlayActionableRow,
  normalizeBlacklist,
  addBlockedUser,
  isUserBlocked,
  appendShieldKeyword,
  createCooldownGate,
  computeOverlayBarPosition,
  buildVirtualSafeCollapseCss,
} from "../../lib/chatFilterPro.js";
import { toast } from "../../common/dom.js";

export const OVERLAY_HOST_ID = "dyex-chat-bar-host";
export const OVERLAY_STYLE_ID = "dyex-chat-overlay-bar";
export const BLACKLIST_STYLE_ID = "dyex-chat-blacklist-base";
export const BLOCKED_ATTR = "data-dyex-blocked";

const CHAT_ITEM_SEL = ".webcast-chatroom___item";
const CHAT_LIST_SEL = ".webcast-chatroom___list";
const CHAT_ITEMS_SEL = ".webcast-chatroom___items";
const CHAT_SYSTEM_SEL = ".webcast-chatroom__room-message";
const CHAT_CONTENT_SEL = ".webcast-chatroom___content-with-emoji-text";
const CHAT_EDITOR_SEL = ".webcast-chatroom___input-container .editor-kit-container";
const PLAYER_TEXTAREA_SEL = '.douyin-player textarea[placeholder="说点什么"], .douyin-player textarea';

const HIDE_GRACE_MS = 160;
const USER_SCROLL_GRACE_MS = 280;
const ZERO_WIDTH = String.fromCharCode(0x200b);

// 虚拟列表安全 1px 折叠隐藏规则（受 data-dyex-safe-hide="visibility" 门控，保留原生 display 排版）
const BLACKLIST_BASE_CSS = buildVirtualSafeCollapseCss(
  BLOCKED_ATTR,
  "公屏黑名单虚拟列表安全折叠隐藏（受 data-dyex-safe-hide 门控）"
);

function notify(ctx, message, type = "info") {
  const bus = ctx?.eventBus || eventBus;
  if (bus?.listenerCount?.("ui:toast") > 0) {
    bus.emit("ui:toast", { message, msg: message, text: message, type });
    return;
  }
  toast(message, type);
}

function getTargetMountParent(doc) {
  if (!doc) return null;
  const fsEl = doc.fullscreenElement || doc.webkitFullscreenElement || null;
  if (fsEl && isElement(fsEl) && fsEl.tagName !== "VIDEO" && fsEl.tagName !== "IFRAME") {
    return fsEl;
  }
  return doc.body || doc.documentElement || null;
}

/** 复制文本到剪贴板：优先 GM_setClipboard，依次回退 navigator.clipboard 与 execCommand */
export async function copyTextToClipboard(text) {
  const value = String(text == null ? "" : text);
  if (!value) return false;

  if (typeof GM_setClipboard === "function") {
    try {
      GM_setClipboard(value, "text");
      return true;
    } catch {}
  }

  if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {}
  }

  if (typeof document !== "undefined" && document.body && typeof document.execCommand === "function") {
    try {
      const ta = document.createElement("textarea");
      ta.value = value;
      ta.setAttribute("readonly", "");
      ta.style.cssText = "position:fixed;left:-9999px;top:-9999px;opacity:0;";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return !!ok;
    } catch {}
  }

  return false;
}

function getEditorPlainText(el) {
  if (!el) return "";
  const raw = typeof el.innerText === "string" ? el.innerText : el.textContent || "";
  return raw.split(ZERO_WIDTH).join("").trim();
}

function isEditorFocused(el, doc) {
  const active = doc?.activeElement;
  return active === el || (!!active && typeof el.contains === "function" && el.contains(active));
}

function placeCaretAtEnd(el, doc) {
  try {
    const sel = doc?.getSelection?.();
    if (!sel || typeof doc.createRange !== "function") return;
    const range = doc.createRange();
    range.selectNodeContents(el);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  } catch {}
}

/**
 * 将 `@用户名 ` 插入公屏 Slate 富文本输入框（或全屏底部 textarea）并聚焦，供用户继续键入回复。
 */
export function insertMentionIntoChatInput(mentionText, doc = typeof document !== "undefined" ? document : null) {
  const mention = String(mentionText || "");
  if (!mention || !doc || typeof doc.querySelector !== "function") return false;

  const editor = doc.querySelector(CHAT_EDITOR_SEL);
  if (editor && editor.isConnected && (typeof editor.getClientRects !== "function" || editor.getClientRects().length > 0)) {
    try {
      editor.focus();
      if (isEditorFocused(editor, doc) && typeof doc.execCommand === "function") {
        const existing = getEditorPlainText(editor);
        if (existing.startsWith(mention.trim())) {
          placeCaretAtEnd(editor, doc);
          return true;
        }
        placeCaretAtEnd(editor, doc);
        const prefix = existing ? ` ${mention}` : mention;
        const inserted = doc.execCommand("insertText", false, prefix);
        if (inserted) {
          placeCaretAtEnd(editor, doc);
          return true;
        }
      }
    } catch {}
  }

  const textarea = doc.querySelector(PLAYER_TEXTAREA_SEL);
  if (textarea && textarea.isConnected) {
    try {
      const proto =
        textarea.ownerDocument?.defaultView?.HTMLTextAreaElement?.prototype ||
        (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : null);
      const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
      const prev = String(textarea.value || "");
      const next = prev.trim().startsWith(mention.trim())
        ? prev
        : prev
          ? `${prev.replace(/\s+$/, "")} ${mention}`
          : mention;
      textarea.focus();
      if (setter) setter.call(textarea, next);
      else textarea.value = next;
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      if (typeof textarea.setSelectionRange === "function") {
        textarea.setSelectionRange(next.length, next.length);
      }
      return true;
    } catch {}
  }

  return false;
}

/** 只读提取正文容器文本（保留表情 img 的 alt 文本，不修改任何 DOM 节点） */
function readContentNodeText(contentEl) {
  if (!isElement(contentEl)) return "";
  let out = "";
  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3) {
      out += node.nodeValue || "";
      return;
    }
    if (isElement(node)) {
      if (node.tagName === "IMG") {
        const alt = node.getAttribute("alt");
        if (alt) out += alt;
        return;
      }
      for (const child of node.childNodes) walk(child);
    }
  };
  walk(contentEl);
  return normalizeChatText(out);
}

/** 在不触碰正文容器的前提下，尝试从 DOM 中精准查找以「：」结尾的用户名 span（避免前缀徽章文字混入） */
function findDomUsername(item, contentEl) {
  if (!isElement(item) || typeof item.querySelectorAll !== "function") return "";
  const spans = item.querySelectorAll("span");
  for (const span of spans) {
    if (!isElement(span)) continue;
    if (contentEl && (span === contentEl || contentEl.contains(span))) continue;
    if (span.children.length > 0) continue;
    const t = normalizeChatText(span.textContent);
    const m = t.match(/^([^：:]{1,48})[：:]$/);
    if (m) {
      const clean = normalizeUsername(m[1]);
      if (clean) return clean;
    }
  }
  return "";
}

/** 只读解析单个 `.webcast-chatroom___item` 的元数据（绝不修改或克隆写回 DOM） */
export function extractItemMeta(item, recentUsersMap = null) {
  if (!isElement(item)) {
    return {
      rawText: "",
      username: "",
      userId: "",
      content: "",
      hasChatContentNode: false,
      isSystemNode: false,
    };
  }

  const isSystemNode = item.matches(CHAT_SYSTEM_SEL) || !!item.querySelector(CHAT_SYSTEM_SEL);
  const contentEl = item.querySelector(CHAT_CONTENT_SEL);
  const hasChatContentNode = isElement(contentEl);
  const rawText = normalizeChatText(item.textContent);
  const parsed = parseChatRowText(rawText);

  const domUsername = findDomUsername(item, contentEl);
  const username = domUsername || parsed.username;
  const domContent = hasChatContentNode ? readContentNodeText(contentEl) : "";
  const content = domContent || (parsed.hasSeparator ? parsed.content : parsed.raw);

  let userId = "";
  if (username && recentUsersMap) {
    const cached = recentUsersMap.get(username.toLowerCase());
    if (cached?.userId) userId = cached.userId;
  }

  return {
    rawText,
    username,
    userId,
    content,
    hasChatContentNode,
    isSystemNode,
  };
}

function getComputedOverflowY(el) {
  if (!isElement(el)) return "";
  try {
    return getComputedStyle(el)?.overflowY || "";
  } catch {
    return "";
  }
}

function hasScrollableOverflowStyle(el) {
  const oy = getComputedOverflowY(el);
  return oy === "auto" || oy === "scroll" || oy === "overlay";
}

function hasVerticalOverflow(el) {
  if (!isElement(el)) return false;
  return (el.scrollHeight || 0) > (el.clientHeight || 0) + 2;
}

function isScrollableElement(el) {
  if (!isElement(el)) return false;
  const oy = getComputedOverflowY(el);
  if (oy === "auto" || oy === "scroll" || oy === "overlay") return true;
  if (oy === "hidden" || oy === "clip" || oy === "visible") return false;
  return hasVerticalOverflow(el);
}

function collectShallowChildCandidates(listEl, excludeEl = null) {
  const out = [];
  if (!isElement(listEl) || !listEl.children) return out;
  const maxPerLevel = 8;
  const level1 = [];
  for (let i = 0; i < listEl.children.length && level1.length < maxPerLevel; i++) {
    const child = listEl.children[i];
    if (!isElement(child) || child === excludeEl) continue;
    if (typeof child.matches === "function" && child.matches(CHAT_ITEM_SEL)) continue;
    level1.push(child);
    out.push(child);
  }
  for (const child of level1) {
    if (!child.children) continue;
    let added = 0;
    for (let j = 0; j < child.children.length && added < maxPerLevel; j++) {
      const grand = child.children[j];
      if (!isElement(grand) || grand === excludeEl) continue;
      if (typeof grand.matches === "function" && grand.matches(CHAT_ITEM_SEL)) continue;
      out.push(grand);
      added += 1;
    }
  }
  return out;
}

function resolveChatListElement(doc) {
  if (!doc || typeof doc.querySelector !== "function") return null;
  return doc.querySelector(CHAT_LIST_SEL) || doc.getElementById?.("chatroom") || null;
}

function resolveChatScrollerInfo(listEl) {
  if (!isElement(listEl)) return { el: null, confirmed: false };

  // 1. 优先命中已产生实际纵向溢出的可滚容器：listEl 自身（真实抖音 .webcast-chatroom___list[0]）-> .webcast-chatroom___items -> 浅层子容器
  if (isScrollableElement(listEl) && hasVerticalOverflow(listEl)) {
    return { el: listEl, confirmed: true };
  }
  const itemsEl = listEl.querySelector?.(CHAT_ITEMS_SEL);
  if (isElement(itemsEl) && isScrollableElement(itemsEl) && hasVerticalOverflow(itemsEl)) {
    return { el: itemsEl, confirmed: true };
  }
  const childCandidates = collectShallowChildCandidates(listEl, itemsEl);
  for (const child of childCandidates) {
    if (isScrollableElement(child) && hasVerticalOverflow(child)) {
      return { el: child, confirmed: true };
    }
  }

  // 2. 初始内容尚未溢出时，优先命中显式具备滚动样式的 listEl / .webcast-chatroom___items / 浅层子容器（标记 confirmed: false 便于溢出后复探）
  if (hasScrollableOverflowStyle(listEl)) {
    return { el: listEl, confirmed: false };
  }
  if (isElement(itemsEl) && hasScrollableOverflowStyle(itemsEl)) {
    return { el: itemsEl, confirmed: false };
  }
  for (const child of childCandidates) {
    if (hasScrollableOverflowStyle(child)) {
      return { el: child, confirmed: false };
    }
  }

  // 3. 向上回溯至多 3 层非 BODY/HTML 祖先容器
  let parent = listEl.parentElement;
  let styleParent = null;
  for (let i = 0; i < 3 && isElement(parent); i++) {
    if (parent.tagName === "BODY" || parent.tagName === "HTML") break;
    if (isScrollableElement(parent) && hasVerticalOverflow(parent)) {
      return { el: parent, confirmed: true };
    }
    if (!styleParent && hasScrollableOverflowStyle(parent)) {
      styleParent = parent;
    }
    parent = parent.parentElement;
  }
  if (styleParent) {
    return { el: styleParent, confirmed: false };
  }

  return { el: listEl, confirmed: false };
}

function resolveChatScroller(listEl) {
  return resolveChatScrollerInfo(listEl).el;
}

/** 挂载零侵入单实例 Shadow DOM 公屏悬浮操作条、用户黑名单过滤与实验性悬停锁滚 */
export function mountChatOverlayBar(ctx = {}) {
  if (typeof document === "undefined") return () => {};

  const store = ctx.storage || storage;
  const styleSvc = ctx.styles || coreStyles;
  const bus = ctx.eventBus || eventBus;
  const sender = ctx.chatSender || chatSender;
  const bridge = ctx.danmakuBridge || danmakuBridge;
  const playerSvc = ctx.player || defaultPlayer;
  const signal = ctx.signal || null;

  const getS = () => (typeof ctx.getSettings === "function" ? ctx.getSettings() : store.getSettings());
  const getWebRid = () => ctx.webRid || ctx.route?.webRid || null;
  const isAborted = () => !!signal?.aborted || disposed;

  let disposed = false;
  let blacklist = normalizeBlacklist(store.getShard(STORAGE_KEYS.BLACKLIST));
  let blacklistVersion = 1;
  const recentUsers = new Map(); // lowercase nickname -> { nickname, userId }
  const itemCheckCache = new WeakMap(); // Element -> signature string
  const plus1Gate = createCooldownGate(PLUS1_COOLDOWN_MS);

  // 清理潜在遗留宿主
  document.getElementById(OVERLAY_HOST_ID)?.remove();

  // 1. 注入黑名单低优先级隐藏规则至 Light DOM（可被 ChatPurify 的 visibility 占位模式无序覆盖）
  if (document.head) {
    styleSvc.applyStyle(document.head, BLACKLIST_STYLE_ID, BLACKLIST_BASE_CSS);
  }

  // 2. 创建唯一 Open Shadow DOM 宿主与操作条
  const host = document.createElement("div");
  host.id = OVERLAY_HOST_ID;
  const shadowRoot = host.attachShadow({ mode: "open" });
  styleSvc.applyStyle(shadowRoot, OVERLAY_STYLE_ID, overlayBarCss);

  const root = document.createElement("div");
  root.className = "dyex-bar-root";

  const bar = document.createElement("div");
  bar.className = "dyex-chat-bar";
  bar.setAttribute("role", "toolbar");
  bar.setAttribute("aria-label", "公屏消息快捷操作");

  function makeBtn(label, className, title) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `dyex-bar-btn ${className}`;
    btn.textContent = label;
    btn.title = title;
    btn.setAttribute("aria-label", title);
    return btn;
  }

  function makeIconBtn(svgBody, className, title) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `dyex-bar-btn dyex-bar-btn-icon ${className}`;
    btn.title = title;
    btn.setAttribute("aria-label", title);
    btn.innerHTML = `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${svgBody}</svg>`;
    return btn;
  }

  const ICON_FAV_OUTLINE =
    '<path d="M8 2.2l1.8 3.65 4.02.58-2.91 2.84.69 4.01L8 11.38l-3.6 1.9.69-4.01-2.91-2.84 4.02-.58L8 2.2z"/>';
  const ICON_FAV_FILLED =
    '<path fill="currentColor" stroke="currentColor" d="M8 2.2l1.8 3.65 4.02.58-2.91 2.84.69 4.01L8 11.38l-3.6 1.9.69-4.01-2.91-2.84 4.02-.58L8 2.2z"/>';
  const ICON_MENTION =
    '<circle cx="8" cy="8" r="2.4"/><path d="M10.4 8v.9a1.6 1.6 0 0 0 3.2 0V8A5.6 5.6 0 1 0 11 12.6"/>';
  const ICON_COPY =
    '<rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.4"/><path d="M10.5 5.5V4a1.4 1.4 0 0 0-1.4-1.4H4A1.4 1.4 0 0 0 2.6 4v5.1A1.4 1.4 0 0 0 4 10.5h1.5"/>';
  const ICON_SHIELD =
    '<circle cx="8" cy="8" r="5.5"/><path d="M4.1 11.9l7.8-7.8"/>';
  const ICON_BLOCK =
    '<circle cx="6.5" cy="5.5" r="2.4"/><path d="M2.5 13a4 4 0 0 1 7.6-1.7M10.5 9.5l3.5 3.5M14 9.5l-3.5 3.5"/>';

  const btnPlus1 = makeBtn("+1", "dyex-bar-btn-plus", "跟发这条弹幕（800ms 防连点冷却）");
  const btnFav = makeIconBtn(ICON_FAV_OUTLINE, "dyex-bar-btn-fav", "收藏到弹幕收藏夹");
  const btnMention = makeIconBtn(ICON_MENTION, "dyex-bar-btn-mention", "填充 @用户名 到输入框");
  const btnCopy = makeIconBtn(ICON_COPY, "dyex-bar-btn-copy", "复制这条弹幕正文");
  const btnShield = makeIconBtn(ICON_SHIELD, "dyex-bar-btn-shield", "将该句加入关键词屏蔽");
  const btnBlock = makeIconBtn(ICON_BLOCK, "dyex-bar-btn-block", "拉黑该用户并立即隐藏其发言");

  bar.append(btnPlus1, btnFav, btnMention, btnCopy, btnShield, btnBlock);

  const scrollLockBadge = document.createElement("div");
  scrollLockBadge.className = "dyex-scroll-lock-badge";
  scrollLockBadge.textContent = "已暂停滚底";

  root.append(bar, scrollLockBadge);
  shadowRoot.appendChild(root);

  function syncHostParent() {
    if (isAborted()) return;
    const target = getTargetMountParent(document);
    if (!target) return;
    if (host.parentNode !== target) {
      try {
        target.appendChild(host);
      } catch {}
    }
  }
  syncHostParent();

  // ==================== 悬浮条状态与定位 ====================
  let activeItem = null;
  let activeMeta = null;
  let pointerOnBar = false;
  let pointerInChat = false;
  let hideTimer = null;
  let cooldownTimer = null;
  let rafPosId = null;

  function clearHideTimer() {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  function hideBarNow() {
    clearHideTimer();
    activeItem = null;
    activeMeta = null;
    bar.classList.remove("is-visible");
  }

  function scheduleHideBar() {
    clearHideTimer();
    hideTimer = setTimeout(() => {
      hideTimer = null;
      if (!pointerOnBar) {
        hideBarNow();
      }
    }, HIDE_GRACE_MS);
  }

  function refreshButtonStates(meta) {
    const s = getS();
    btnPlus1.classList.toggle("is-hidden", s.plus1 === false);
    const favList = normalizeFavorites(store.getShard(STORAGE_KEYS.FAVORITES, []));
    const alreadyFav = !!meta.content && hasFavorite(favList, meta.content);
    btnFav.classList.toggle("is-fav", alreadyFav);
    const favLabel = alreadyFav ? "已收藏该弹幕" : "收藏到弹幕收藏夹";
    btnFav.title = favLabel;
    btnFav.setAttribute("aria-label", favLabel);
    const favSvg = btnFav.querySelector("svg");
    if (favSvg) favSvg.innerHTML = alreadyFav ? ICON_FAV_FILLED : ICON_FAV_OUTLINE;

    const hasUser = !!meta.username;
    btnMention.disabled = !hasUser;
    const mentionLabel = hasUser ? `在输入框填充 @${meta.username} ` : "未识别到用户名";
    btnMention.title = mentionLabel;
    btnMention.setAttribute("aria-label", mentionLabel);

    btnBlock.disabled = !hasUser && !meta.userId;
    const scopeLabel =
      s.chatBlacklistDefaultScope === "global" || !getWebRid() ? "全局" : "本房";
    const blockLabel = hasUser
      ? `拉黑「${meta.username}」（${scopeLabel}）`
      : "未识别到可拉黑的用户";
    btnBlock.title = blockLabel;
    btnBlock.setAttribute("aria-label", blockLabel);

    btnShield.disabled = !meta.content;
    btnCopy.disabled = !meta.content && !meta.rawText;
  }

  function updateBarPosition() {
    rafPosId = null;
    if (isAborted() || !activeItem || !activeItem.isConnected) {
      hideBarNow();
      return;
    }
    if (
      activeItem.hasAttribute("data-dyex-hidden") ||
      activeItem.hasAttribute(BLOCKED_ATTR) ||
      activeItem.hasAttribute("data-dyex-purify-spam")
    ) {
      hideBarNow();
      return;
    }

    const container = boundContainer && boundContainer.isConnected
      ? boundContainer
      : resolveChatListElement(document);
    if (!container) {
      hideBarNow();
      return;
    }

    const itemRect = activeItem.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const barSize = {
      width: bar.offsetWidth || 148,
      height: bar.offsetHeight || 26,
    };
    const viewport = {
      width: window.innerWidth || document.documentElement?.clientWidth || 1280,
      height: window.innerHeight || document.documentElement?.clientHeight || 720,
    };

    const pos = computeOverlayBarPosition({
      itemRect,
      containerRect,
      barSize,
      viewport,
      margin: 2,
      preferSide: "right",
      verticalAlign: "top",
    });

    if (!pos.visible) {
      hideBarNow();
      return;
    }

    bar.style.left = `${pos.left}px`;
    bar.style.top = `${pos.top}px`;
    if (pos.maxWidth > 0) {
      bar.style.maxWidth = `${pos.maxWidth}px`;
    }
    bar.classList.add("is-visible");
  }

  function schedulePositionUpdate() {
    if (isAborted() || rafPosId !== null) return;
    if (typeof requestAnimationFrame === "function") {
      rafPosId = requestAnimationFrame(updateBarPosition);
    } else {
      updateBarPosition();
    }
  }

  function showBarForItem(item) {
    if (isAborted() || getS().chatOverlayEnabled === false) return;
    if (!isElement(item) || !item.isConnected) return;
    if (
      item.hasAttribute("data-dyex-hidden") ||
      item.hasAttribute(BLOCKED_ATTR) ||
      item.hasAttribute("data-dyex-purify-spam")
    ) {
      return;
    }

    const meta = extractItemMeta(item, recentUsers);
    if (
      !isOverlayActionableRow(meta.rawText, {
        hasChatContentNode: meta.hasChatContentNode,
        isSystemNode: meta.isSystemNode,
      }) &&
      !(meta.hasChatContentNode && meta.content)
    ) {
      if (!pointerOnBar) scheduleHideBar();
      return;
    }

    clearHideTimer();
    activeItem = item;
    activeMeta = meta;
    refreshButtonStates(meta);
    updateBarPosition();
  }

  function getLiveActiveMeta() {
    if (activeItem && activeItem.isConnected) {
      return extractItemMeta(activeItem, recentUsers);
    }
    return activeMeta || { rawText: "", username: "", userId: "", content: "" };
  }

  // ==================== 快捷动作处理 ====================
  function blockUserWithScope({ nickname = "", userId = "" }, fallbackText = "") {
    const s = getS();
    const rid = getWebRid();
    const scope = s.chatBlacklistDefaultScope === "global" || !rid ? "global" : "room";
    const cleanName = normalizeUsername(nickname);
    const cleanUid = String(userId || "").trim();

    if (!cleanName && !cleanUid) {
      if (fallbackText) {
        const nextKw = appendShieldKeyword(s.shieldKeywords, fallbackText);
        store.setSetting("shieldKeywords", nextKw);
        notify(ctx, "未获取到用户信息，已将该弹幕文本加入关键词屏蔽", "info");
        return true;
      }
      notify(ctx, "未识别到可拉黑的用户", "warn");
      return false;
    }

    const latest = normalizeBlacklist(store.getShard(STORAGE_KEYS.BLACKLIST));
    const next = addBlockedUser(
      latest,
      { nickname: cleanName, userId: cleanUid },
      { scope, webRid: rid }
    );
    store.setShard(STORAGE_KEYS.BLACKLIST, next);
    const label = cleanName || `ID:${cleanUid}`;
    notify(ctx, `已拉黑「${label}」（${scope === "global" ? "全局" : "本房"}）`, "success");
    return true;
  }

  btnPlus1.addEventListener("click", async (e) => {
    e.stopPropagation();
    const meta = getLiveActiveMeta();
    const text = meta.content || meta.rawText;
    if (!text) return;

    const gate = plus1Gate.tryTrigger();
    if (!gate.allowed) {
      notify(ctx, `发送冷却中（${gate.remainingMs}ms）`, "info");
      return;
    }

    btnPlus1.classList.add("is-cooldown");
    if (cooldownTimer !== null) clearTimeout(cooldownTimer);
    cooldownTimer = setTimeout(() => {
      cooldownTimer = null;
      btnPlus1.classList.remove("is-cooldown");
    }, PLUS1_COOLDOWN_MS);

    const ok = await sender.sendChat(text, {
      record: false,
      source: "plus1",
      allowExpand: true,
    });
    if (!ok) {
      notify(ctx, "发送失败：请确认已登录抖音，且聊天输入框可用", "error");
    }
  });

  btnFav.addEventListener("click", (e) => {
    e.stopPropagation();
    const meta = getLiveActiveMeta();
    const text = meta.content || meta.rawText;
    if (!text) return;
    const list = normalizeFavorites(store.getShard(STORAGE_KEYS.FAVORITES, []));
    if (hasFavorite(list, text)) {
      notify(ctx, "这条弹幕已在收藏中");
      refreshButtonStates(meta);
      return;
    }
    store.setShard(STORAGE_KEYS.FAVORITES, addFavorite(list, text));
    refreshButtonStates(meta);
    notify(ctx, "已收藏弹幕", "success");
  });

  btnMention.addEventListener("click", (e) => {
    e.stopPropagation();
    const meta = getLiveActiveMeta();
    const mention = formatMention(meta.username);
    if (!mention) {
      notify(ctx, "未识别到用户名", "warn");
      return;
    }
    const ok = insertMentionIntoChatInput(mention, document);
    if (!ok) {
      notify(ctx, "无法填充 @回复：请确认已登录抖音且聊天输入框可见", "error");
    }
  });

  btnCopy.addEventListener("click", async (e) => {
    e.stopPropagation();
    const meta = getLiveActiveMeta();
    const text = meta.content || meta.rawText;
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    notify(ctx, ok ? "已复制弹幕内容" : "复制失败", ok ? "success" : "error");
  });

  btnShield.addEventListener("click", (e) => {
    e.stopPropagation();
    const meta = getLiveActiveMeta();
    const text = meta.content || meta.rawText;
    if (!text) return;
    const prev = String(getS().shieldKeywords || "");
    const normalizedPrev = appendShieldKeyword(prev, "");
    const next = appendShieldKeyword(prev, text);
    if (next === normalizedPrev) {
      notify(ctx, "该屏蔽词已存在");
      return;
    }
    store.setSetting("shieldKeywords", next);
    hideBarNow();
    notify(ctx, "已加入关键词屏蔽", "success");
  });

  btnBlock.addEventListener("click", (e) => {
    e.stopPropagation();
    const meta = getLiveActiveMeta();
    if (blockUserWithScope({ nickname: meta.username, userId: meta.userId })) {
      hideBarNow();
    }
  });

  // 鼠标移上悬浮条自身时保持显示；离开时若未回到聊天容器，立即重置悬停与锁滚状态并计划隐藏
  bar.addEventListener("pointerenter", () => {
    pointerOnBar = true;
    clearHideTimer();
    updateScrollLockBadge();
  });
  bar.addEventListener("pointerleave", (e) => {
    pointerOnBar = false;
    const rel = e.relatedTarget;
    const relEl = isElement(rel) ? rel : rel?.parentElement || null;
    const backInChat =
      isElement(relEl) &&
      !!boundContainer &&
      boundContainer.isConnected &&
      boundContainer.contains(relEl);
    if (!backInChat) {
      pointerInChat = false;
      lockedScrollTop = null;
      cancelPendingScrollRestore();
      clearRestoringScrollFlag();
      scheduleHideBar();
    }
    updateScrollLockBadge();
  });

  // 鼠标停在悬浮操作条上时，将滚轮事件透传给公屏滚动容器，确保随时可上滑找回旧弹幕
  bar.addEventListener(
    "wheel",
    (e) => {
      if (isAborted()) return;
      const targetList =
        boundContainer && boundContainer.isConnected
          ? boundContainer
          : resolveChatListElement(document);
      if (targetList && (!scrollerEl || !scrollerEl.isConnected || !scrollerConfirmed)) {
        attachScroller(targetList);
      }
      const scroller = scrollerEl && scrollerEl.isConnected ? scrollerEl : resolveChatScroller(targetList);
      if (!isElement(scroller)) return;

      const scale =
        e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? Math.max(scroller.clientHeight || 0, 120) : 1;
      const dy = (Number(e.deltaY) || 0) * scale;
      const dx = (Number(e.deltaX) || 0) * scale;
      if (dy === 0 && dx === 0) return;

      e.preventDefault();
      markUserScrolling();
      if (dy !== 0) {
        scroller.scrollTop += dy;
      }
      if (dx !== 0) {
        scroller.scrollLeft += dx;
      }
      lockedScrollTop = scroller.scrollTop;
      schedulePositionUpdate();
    },
    { passive: false }
  );

  // ==================== 黑名单实时过滤（绝不 .remove() 任何节点） ====================
  function hasBlockedUsers() {
    return blacklist.users.length > 0 || Object.keys(blacklist.rooms).length > 0;
  }

  function clearAllBlockedMarkers() {
    document.querySelectorAll(`[${BLOCKED_ATTR}]`).forEach((el) => {
      el.removeAttribute(BLOCKED_ATTR);
    });
  }

  function evaluateBlacklistItem(item) {
    if (!isElement(item)) return;
    // 黑名单为空时直接跳过，避免无意义的 textContent 读取与 WeakMap 写入
    if (!hasBlockedUsers()) {
      if (item.hasAttribute(BLOCKED_ATTR)) item.removeAttribute(BLOCKED_ATTR);
      return;
    }

    const rawText = normalizeChatText(item.textContent);
    const sig = `${blacklistVersion}\0${rawText}`;
    if (itemCheckCache.get(item) === sig) return;
    itemCheckCache.set(item, sig);

    const meta = extractItemMeta(item, recentUsers);
    const blocked =
      (!!meta.username || !!meta.userId) &&
      isUserBlocked(
        blacklist,
        { nickname: meta.username, userId: meta.userId },
        { webRid: getWebRid() }
      );

    if (blocked) {
      item.setAttribute(BLOCKED_ATTR, "1");
      if (item === activeItem) hideBarNow();
    } else if (item.hasAttribute(BLOCKED_ATTR)) {
      item.removeAttribute(BLOCKED_ATTR);
    }
  }

  function scanBlacklistAll() {
    if (isAborted()) return;
    if (!hasBlockedUsers()) {
      clearAllBlockedMarkers();
      return;
    }
    document.querySelectorAll(CHAT_ITEM_SEL).forEach(evaluateBlacklistItem);
  }

  // ==================== 实验性悬停锁滚（温和抑制自动滚底，不破坏 React 虚拟化） ====================
  let scrollerEl = null;
  let scrollerConfirmed = false;
  let scrollerCleanup = null;
  let lockedScrollTop = null;
  let userScrolling = false;
  let userScrollTimer = null;
  let restoringScroll = false;
  let scrollRestoreRaf = null;
  let restoringResetHandle = null;
  let restoringResetUsesRaf = false;

  function cancelPendingScrollRestore() {
    if (scrollRestoreRaf !== null) {
      if (typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scrollRestoreRaf);
      }
      scrollRestoreRaf = null;
    }
  }

  function clearRestoringScrollFlag() {
    if (restoringResetHandle !== null) {
      if (restoringResetUsesRaf) {
        if (typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(restoringResetHandle);
        }
      } else {
        clearTimeout(restoringResetHandle);
      }
      restoringResetHandle = null;
      restoringResetUsesRaf = false;
    }
    restoringScroll = false;
  }

  function updateScrollLockBadge() {
    const active = !!getS().chatHoverScrollLock && (pointerInChat || pointerOnBar);
    if (!active || !boundContainer || !boundContainer.isConnected) {
      scrollLockBadge.classList.remove("is-visible");
      return;
    }
    const rect = boundContainer.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      scrollLockBadge.classList.remove("is-visible");
      return;
    }
    const vw = window.innerWidth || 1280;
    const badgeW = scrollLockBadge.offsetWidth || 110;
    const left = Math.max(4, Math.min(rect.right - badgeW - 8, vw - badgeW - 4));
    const top = Math.max(4, rect.top + 6);
    scrollLockBadge.style.left = `${Math.round(left)}px`;
    scrollLockBadge.style.top = `${Math.round(top)}px`;
    scrollLockBadge.classList.add("is-visible");
  }

  function resetHoverScrollLock() {
    pointerInChat = false;
    pointerOnBar = false;
    lockedScrollTop = null;
    userScrolling = false;
    if (userScrollTimer !== null) {
      clearTimeout(userScrollTimer);
      userScrollTimer = null;
    }
    cancelPendingScrollRestore();
    clearRestoringScrollFlag();
    updateScrollLockBadge();
  }

  function markUserScrolling() {
    userScrolling = true;
    cancelPendingScrollRestore();
    clearRestoringScrollFlag();
    if (scrollerEl && scrollerEl.isConnected) {
      lockedScrollTop = scrollerEl.scrollTop;
    }
    if (userScrollTimer !== null) clearTimeout(userScrollTimer);
    userScrollTimer = setTimeout(() => {
      userScrollTimer = null;
      userScrolling = false;
      if (scrollerEl && scrollerEl.isConnected) {
        lockedScrollTop = scrollerEl.scrollTop;
      }
    }, USER_SCROLL_GRACE_MS);
  }

  function detachScroller() {
    scrollerCleanup?.();
    scrollerCleanup = null;
    scrollerEl = null;
    scrollerConfirmed = false;
    lockedScrollTop = null;
    userScrolling = false;
    if (userScrollTimer !== null) {
      clearTimeout(userScrollTimer);
      userScrollTimer = null;
    }
    cancelPendingScrollRestore();
    clearRestoringScrollFlag();
  }

  function attachScroller(targetList) {
    const resolved = resolveChatScrollerInfo(targetList);
    const nextScroller = resolved.el;
    if (nextScroller === scrollerEl && scrollerEl?.isConnected) {
      scrollerConfirmed = resolved.confirmed;
      return;
    }
    detachScroller();
    if (!isElement(nextScroller)) return;
    scrollerEl = nextScroller;
    scrollerConfirmed = resolved.confirmed;

    const ac = new AbortController();
    const onScroll = () => {
      if (isAborted()) return;
      if (hasVerticalOverflow(scrollerEl)) {
        scrollerConfirmed = true;
      }
      if (activeItem) schedulePositionUpdate();

      if (!getS().chatHoverScrollLock || (!pointerInChat && !pointerOnBar)) {
        lockedScrollTop = scrollerEl.scrollTop;
        return;
      }
      if (restoringScroll) return;
      if (userScrolling || lockedScrollTop === null) {
        lockedScrollTop = scrollerEl.scrollTop;
        return;
      }
      // 仅在非用户滚动且列表被脚本强行拉向底部时温和复位，不干扰用户滚轮浏览
      if (scrollerEl.scrollTop > lockedScrollTop + 2) {
        const targetTop = lockedScrollTop;
        cancelPendingScrollRestore();
        const restore = () => {
          scrollRestoreRaf = null;
          if (isAborted() || !scrollerEl || !scrollerEl.isConnected) return;
          if (!getS().chatHoverScrollLock || (!pointerInChat && !pointerOnBar) || userScrolling) return;
          clearRestoringScrollFlag();
          restoringScroll = true;
          try {
            scrollerEl.scrollTop = targetTop;
          } catch {
            restoringScroll = false;
            return;
          }
          const resetRestoring = () => {
            restoringResetHandle = null;
            restoringResetUsesRaf = false;
            restoringScroll = false;
          };
          if (typeof requestAnimationFrame === "function") {
            restoringResetUsesRaf = true;
            restoringResetHandle = requestAnimationFrame(resetRestoring);
          } else {
            restoringResetUsesRaf = false;
            restoringResetHandle = setTimeout(resetRestoring, 0);
          }
        };
        if (typeof requestAnimationFrame === "function") {
          scrollRestoreRaf = requestAnimationFrame(restore);
        } else {
          restore();
        }
      } else {
        lockedScrollTop = scrollerEl.scrollTop;
      }
    };

    const onWheel = () => markUserScrolling();
    const onTouchMove = () => markUserScrolling();
    const onPointerDown = () => markUserScrolling();

    scrollerEl.addEventListener("scroll", onScroll, { passive: true, signal: ac.signal });
    scrollerEl.addEventListener("wheel", onWheel, { passive: true, signal: ac.signal });
    scrollerEl.addEventListener("touchmove", onTouchMove, { passive: true, signal: ac.signal });
    scrollerEl.addEventListener("pointerdown", onPointerDown, { passive: true, signal: ac.signal });

    scrollerCleanup = () => ac.abort();
  }

  // ==================== 容器委托监听与共享 chatObserver 订阅 ====================
  let boundContainer = null;
  let containerAc = null;

  function unbindContainer() {
    containerAc?.abort();
    containerAc = null;
    boundContainer = null;
    detachScroller();
    resetHoverScrollLock();
  }

  function resolveAndBindContainer(preferredList = null) {
    if (isAborted()) return null;
    const found =
      (isElement(preferredList) && preferredList.isConnected ? preferredList : null) ||
      resolveChatListElement(document);
    if (found && found === boundContainer && found.isConnected) {
      attachScroller(found);
      return found;
    }

    unbindContainer();
    if (!isElement(found)) return null;
    boundContainer = found;
    containerAc = new AbortController();

    const onPointerOver = (e) => {
      if (isAborted()) return;
      if (!pointerInChat) {
        pointerInChat = true;
        if (!scrollerEl || !scrollerEl.isConnected || !scrollerConfirmed) {
          attachScroller(boundContainer);
        }
        if (scrollerEl && scrollerEl.isConnected) {
          lockedScrollTop = scrollerEl.scrollTop;
        }
        updateScrollLockBadge();
      }
      if (getS().chatOverlayEnabled === false) return;
      const target = e.target;
      const item = isElement(target) && typeof target.closest === "function"
        ? target.closest(CHAT_ITEM_SEL)
        : null;
      if (!item) {
        if (!pointerOnBar) scheduleHideBar();
        return;
      }
      if (item === activeItem && bar.classList.contains("is-visible")) {
        clearHideTimer();
        return;
      }
      showBarForItem(item);
    };

    const onPointerLeave = (e) => {
      if (isAborted()) return;
      const rel = e.relatedTarget;
      if (rel === host || (isElement(rel) && shadowRoot.contains(rel))) return;
      pointerInChat = false;
      lockedScrollTop = null;
      if (!pointerOnBar) {
        cancelPendingScrollRestore();
        clearRestoringScrollFlag();
        scheduleHideBar();
      }
      updateScrollLockBadge();
    };

    boundContainer.addEventListener("pointerover", onPointerOver, { signal: containerAc.signal });
    boundContainer.addEventListener("pointerleave", onPointerLeave, { signal: containerAc.signal });

    attachScroller(boundContainer);

    if (hasBlockedUsers()) {
      boundContainer.querySelectorAll(CHAT_ITEM_SEL).forEach(evaluateBlacklistItem);
    }

    return boundContainer;
  }

  // ==================== 桥接悬浮弹幕层（复制 / 拉黑 + 黑名单预处理过滤） ====================
  const unsubPreprocess = bridge.registerPreprocessor(
    (item) => {
      if (!item || item.isSelf) return item;
      const blocked =
        (!!item.nickname || !!item.userId) &&
        isUserBlocked(
          blacklist,
          { nickname: item.nickname, userId: item.userId },
          { webRid: getWebRid() }
        );
      if (blocked) return { action: "drop" };
      return item;
    },
    { id: "chat-overlay:blacklist-filter", priority: 5, signal }
  );

  const unsubCopyAction = bridge.registerHoverAction(
    {
      id: "chat-overlay:copy",
      label: "复制",
      title: "复制这条弹幕",
      order: 10,
      when: (item) => !!(item && item.text),
      onClick: async (item) => {
        const ok = await copyTextToClipboard(item.text);
        notify(ctx, ok ? "已复制弹幕内容" : "复制失败", ok ? "success" : "error");
      },
    },
    { signal }
  );

  const unsubBlockAction = bridge.registerHoverAction(
    {
      id: "chat-overlay:block",
      label: "拉黑",
      title: "拉黑该用户（在设置面板可管理黑名单）",
      order: 20,
      bg: "rgba(220, 38, 38, 0.9)",
      when: (item) => !!(item && (item.nickname || item.userId || item.text)),
      onClick: (item, { el } = {}) => {
        const ok = blockUserWithScope(
          { nickname: item.nickname, userId: item.userId },
          item.text || ""
        );
        if (ok && isElement(el)) {
          el.style.opacity = "0.2";
        }
      },
    },
    { signal }
  );

  // ==================== 订阅事件总线、分片存储、全屏与窗口事件 ====================
  const unsubChat = bus.on(
    EVENTS.CHAT,
    (m) => {
      if (isAborted() || !m) return;
      const u = m.payload?.user || m.user;
      if (!u) return;
      const nick = normalizeUsername(u.nickname || u.nickName || "");
      const uid = String(u.id_str || u.idStr || u.id || "").trim();
      if (!nick || !uid) return;
      recentUsers.set(nick.toLowerCase(), { nickname: nick, userId: uid });
      while (recentUsers.size > 600) {
        recentUsers.delete(recentUsers.keys().next().value);
      }
    },
    { signal }
  );

  const unsubBlacklist = store.onShardChange(STORAGE_KEYS.BLACKLIST, (nextVal) => {
    if (isAborted()) return;
    blacklist = normalizeBlacklist(nextVal);
    blacklistVersion += 1;
    chatObs.refresh();
    scanBlacklistAll();
  });

  const unsubFavorites = store.onShardChange(STORAGE_KEYS.FAVORITES, () => {
    if (isAborted() || !activeItem || !bar.classList.contains("is-visible")) return;
    refreshButtonStates(getLiveActiveMeta());
  });

  const unsubSetting = (ctx.onSettingChange || store.onSettingChange)((key, value) => {
    if (isAborted()) return;
    if (key === "chatOverlayEnabled" && getS().chatOverlayEnabled === false) {
      hideBarNow();
    } else if (key === "plus1" || key === "chatBlacklistDefaultScope") {
      if (activeItem && bar.classList.contains("is-visible")) {
        refreshButtonStates(getLiveActiveMeta());
        schedulePositionUpdate();
      }
    } else if (key === "chatHoverScrollLock") {
      const enabled = value !== undefined ? !!value : !!getS().chatHoverScrollLock;
      if (!enabled) {
        lockedScrollTop = null;
        cancelPendingScrollRestore();
        clearRestoringScrollFlag();
      } else if ((pointerInChat || pointerOnBar) && scrollerEl && scrollerEl.isConnected) {
        lockedScrollTop = scrollerEl.scrollTop;
      }
      updateScrollLockBadge();
    }
  });

  const onFsChange = () => {
    syncHostParent();
    hideBarNow();
    resetHoverScrollLock();
  };
  const unsubFs = playerSvc?.onFullscreenChange?.(onFsChange, { signal }) || (() => {});

  const globalAc = new AbortController();
  document.addEventListener("fullscreenchange", onFsChange, { signal: globalAc.signal });
  document.addEventListener("webkitfullscreenchange", onFsChange, { signal: globalAc.signal });
  document.addEventListener(
    "visibilitychange",
    () => {
      if (document.visibilityState === "hidden") {
        hideBarNow();
        resetHoverScrollLock();
      }
    },
    { signal: globalAc.signal }
  );
  window.addEventListener(
    "resize",
    () => {
      if (activeItem && bar.classList.contains("is-visible")) schedulePositionUpdate();
      updateScrollLockBadge();
    },
    { passive: true, signal: globalAc.signal }
  );

  const ownsObserver = !ctx.chatObserver;
  const chatObs =
    ctx.chatObserver ||
    createChatObserver({
      doc: document,
      MutationObserverCtor: ctx.MutationObserverCtor,
      setIntervalFn:
        typeof ctx.setInterval === "function" ? ctx.setInterval : (fn, ms) => setInterval(fn, ms),
      clearIntervalFn:
        typeof ctx.clearInterval === "function" ? ctx.clearInterval : (id) => clearInterval(id),
      listSelector: CHAT_LIST_SEL,
      itemSelector: CHAT_ITEM_SEL,
    });

  const unsubChatObs = chatObs.subscribe({
    id: "chat-overlay-bar",
    signal,
    isActive: () => !isAborted() && hasBlockedUsers(),
    onItems(items) {
      if (isAborted() || !hasBlockedUsers()) return;
      items.forEach(evaluateBlacklistItem);
      if (activeItem && items.has(activeItem)) {
        if (activeItem.hasAttribute(BLOCKED_ATTR)) {
          hideBarNow();
        } else {
          schedulePositionUpdate();
        }
      }
    },
    onListChange(listEl) {
      if (isAborted()) return;
      syncHostParent();
      resolveAndBindContainer(listEl);
    },
  });

  resolveAndBindContainer(chatObs.getListElement?.());

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    signal?.removeEventListener?.("abort", dispose);
    clearHideTimer();
    if (cooldownTimer !== null) {
      clearTimeout(cooldownTimer);
      cooldownTimer = null;
    }
    if (rafPosId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafPosId);
      rafPosId = null;
    }
    unsubChatObs?.();
    if (ownsObserver) chatObs.destroy();
    if (typeof ctx.onSettingChange !== "function") unsubSetting?.();
    unsubBlacklist?.();
    unsubFavorites?.();
    unsubChat?.();
    unsubFs?.();
    unsubPreprocess?.();
    unsubCopyAction?.();
    unsubBlockAction?.();
    globalAc.abort();
    unbindContainer();
    recentUsers.clear();
    clearAllBlockedMarkers();
    styleSvc.removeStyle(shadowRoot, OVERLAY_STYLE_ID);
    if (document.head) {
      styleSvc.removeStyle(document.head, BLACKLIST_STYLE_ID);
    }
    host.remove();
  };

  signal?.addEventListener?.("abort", dispose, { once: true });
  ctx.onCleanup?.(dispose);
  return dispose;
}
