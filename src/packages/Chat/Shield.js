import { storage } from "../../core/storage.js";
import * as coreStyles from "../../core/styles.js";
import { isElement } from "../../core/player.js";
import { createChatObserver } from "../../core/chatObserver.js";
import {
  parseKeywords,
  matchKeywords,
  parseLevelFromSrc,
  createRepeatFilter,
} from "../../lib/filter.js";
import { normalizeChatText, isEnterRowText } from "../../lib/chatFilterPro.js";

export const ITEM = ".webcast-chatroom___item";
export const SYSTEM_MSG = ".webcast-chatroom__room-message";
export const LIST = ".webcast-chatroom___list";
export const CONTENT_EMOJI_SEL = ".webcast-chatroom___content-with-emoji-text";
export const BTN_ATTR = "data-dyex-btn";
export const HIDDEN_ATTR = "data-dyex-hidden";
export const SHIELD_STYLE_ID = "dyex-chat-shield-hide";

// 仅在非 visibility 占位模式下折叠隐藏，避免破坏 ChatPurify 的安全占位与原生 flex 布局
export const SHIELD_HIDE_CSS = `:root:not([data-dyex-safe-hide="visibility"]) .webcast-chatroom___item[${HIDDEN_ATTR}="1"] { display: none !important; }`;

// 观众榜底部独立高光进场横幅（如 [44] xxx 加入了直播间，位于 #chatroom 观众面板内、.webcast-chatroom 外）
// 采用纯结构 :has() + CDN 资源语义前缀（零哈希类名），严格保护 live-room-audience 与聊天区本体
const ENTER_BANNER_ROOTS = ["#chatroom", "#RightBackgroundLayout"];
const ENTER_BANNER_TOKENS = ["enter_honor_level", "webcast/enter_"];
const ENTER_BANNER_GUARD =
  ":not(.webcast-chatroom)" +
  ":not(.webcast-chatroom *)" +
  ':not(:has([data-e2e="live-room-audience"]))' +
  ":not(:has(.webcast-chatroom))" +
  ":not(:has(.webcast-chatroom___list))" +
  ":not(:has(.webcast-chatroom___input-container))";

export const SHIELD_ENTER_BANNER_CSS =
  ENTER_BANNER_ROOTS.flatMap((root) =>
    ENTER_BANNER_TOKENS.flatMap((token) => [
      `${root} :has(> [style*="${token}" i])${ENTER_BANNER_GUARD}`,
      `${root} :has(> * > [style*="${token}" i])${ENTER_BANNER_GUARD}`,
      `${root} [style*="${token}" i]${ENTER_BANNER_GUARD}`,
      `${root} [src*="${token}" i]${ENTER_BANNER_GUARD}`,
    ])
  ).join(",\n") + " { display: none !important; }";

function buildShieldStyleCss(settings) {
  const parts = [SHIELD_HIDE_CSS];
  if (settings?.shieldEnter) {
    parts.push(SHIELD_ENTER_BANNER_CSS);
  }
  return parts.join("\n\n");
}

const SHIELD_RESCAN_KEYS = new Set([
  "shieldKeywords",
  "shieldLevelBelow",
  "shieldEnter",
  "shieldRepeat",
  "simpleMode",
]);

/**
 * 只读提取公屏条目文本（零 `cloneNode(true)` 分配）：
 * - 默认快路径直接读取 `item.textContent`；
 * - 若条目内残留 `[data-dyex-btn]` 节点，走轻量递归文本遍历跳过按钮子树。
 */
export function getItemText(item) {
  if (!isElement(item)) return "";
  const hasBtn =
    typeof item.querySelector === "function" && !!item.querySelector(`[${BTN_ATTR}]`);
  if (!hasBtn) {
    return String(item.textContent || "").replace(/\s+/g, " ").trim();
  }

  const parts = [];
  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3) {
      parts.push(String(node.nodeValue || ""));
      return;
    }
    if (isElement(node)) {
      if (typeof node.hasAttribute === "function" && node.hasAttribute(BTN_ATTR)) return;
      const children = node.childNodes || [];
      for (let i = 0; i < children.length; i += 1) {
        walk(children[i]);
      }
    }
  };
  walk(item);
  return parts.join("").replace(/\s+/g, " ").trim();
}

/** 拆出「用户名：正文」中的正文，拿不到分隔符时返回整条 */
export function getContentOnly(text) {
  const m = String(text || "").match(/^[^：:]{1,40}[：:]\s*(.+)$/);
  return m ? m[1] : String(text || "");
}

/** 送礼消息：正文不是普通文本节点，且「昵称：」后紧跟「送出了/赠送了」 */
export function isGiftMessage(item, preExtractedText = null, hasChatContentNode = null) {
  if (!isElement(item)) return false;
  const hasContent =
    hasChatContentNode !== null
      ? hasChatContentNode
      : !!item.querySelector?.(CONTENT_EMOJI_SEL);
  if (hasContent) return false;
  const text = preExtractedText !== null ? preExtractedText : getItemText(item);
  return /[：:]\s*(送出了|赠送了|送给)/.test(text);
}

/**
 * 挂载公屏屏蔽模块（`chat-shield`）：
 * - 关键词 / 正则 / 用户等级 / 10s 重复 / 进场消息 / 简洁模式送礼隐藏；
 * - 复用 `ctx.chatObserver`（单观察者、无规则时 0 监听），独立测试环境下自动回退本地 `createChatObserver`；
 * - 使用 `WeakMap` 签名缓存 + 双向 `data-dyex-hidden` 属性控制（零行内 `style.display`、虚拟列表 DOM 复用安全）。
 */
export function mountChatShield(ctx = {}) {
  const doc = ctx.doc || (typeof document !== "undefined" ? document : null);
  if (!doc) return () => {};

  const store = ctx.storage || storage;
  const styleSvc = ctx.styles || coreStyles;
  const signal = ctx.signal || null;
  const getS = () =>
    typeof ctx.getSettings === "function" ? ctx.getSettings() : store.getSettings();
  let cleaned = false;
  const isAborted = () => !!signal?.aborted || cleaned;

  let rules = [];
  let rulesRaw = null;
  let rulesVersion = 1;
  const isRepeat = createRepeatFilter(10000);
  let itemCache = new WeakMap(); // Element -> "${rulesVersion}\0${hasContent}\0${levelSrc}\0${rawText}"
  let appliedCss = "";

  function refreshRules() {
    const raw = getS().shieldKeywords;
    if (raw !== rulesRaw) {
      rulesRaw = raw;
      rules = parseKeywords(raw);
    }
  }

  function hasActiveShieldRules() {
    refreshRules();
    const s = getS();
    return !!(
      rules.length > 0 ||
      Number(s.shieldLevelBelow) > 0 ||
      s.shieldEnter ||
      s.shieldRepeat ||
      s.simpleMode
    );
  }

  function syncStyle() {
    if (isAborted() || !doc.head) return;
    if (hasActiveShieldRules()) {
      const nextCss = buildShieldStyleCss(getS());
      if (nextCss !== appliedCss) {
        styleSvc.applyStyle(doc.head, SHIELD_STYLE_ID, nextCss);
        appliedCss = nextCss;
      }
    } else if (appliedCss) {
      styleSvc.removeStyle(doc.head, SHIELD_STYLE_ID);
      appliedCss = "";
    }
  }

  function clearAllHiddenMarkers() {
    try {
      doc.querySelectorAll?.(`[${HIDDEN_ATTR}]`).forEach((el) => {
        if (isElement(el)) el.removeAttribute(HIDDEN_ATTR);
      });
    } catch {}
    itemCache = new WeakMap();
  }

  function shouldHide(item, { text, hasChatContentNode, isSecondary, levelSrc, settings }) {
    if (item.matches?.(SYSTEM_MSG) || item.querySelector?.(SYSTEM_MSG)) return false;

    if (settings.simpleMode && isGiftMessage(item, text, hasChatContentNode)) return true;
    if (settings.shieldEnter && isEnterRowText(text, { hasChatContentNode })) return true;

    if (Number(settings.shieldLevelBelow) > 0 && levelSrc) {
      const level = parseLevelFromSrc(levelSrc);
      if (level !== null && level < Number(settings.shieldLevelBelow)) return true;
    }

    const content = getContentOnly(text);
    if (rules.length && matchKeywords(content, rules)) return true;
    // 次级列表（list #1 底部飘条）常预览/重复 list #0 消息，跳过重复过滤以免污染 10s 窗口误伤主列表
    if (settings.shieldRepeat && !isSecondary && isRepeat(content)) return true;
    return false;
  }

  function evaluateItem(item, isSecondary = false) {
    if (isAborted() || !isElement(item)) return;
    if (!hasActiveShieldRules()) {
      if (item.hasAttribute?.(HIDDEN_ATTR)) item.removeAttribute(HIDDEN_ATTR);
      return;
    }

    const s = getS();
    const rawText = normalizeChatText(getItemText(item));
    const hasChatContentNode =
      typeof item.querySelector === "function" && !!item.querySelector(CONTENT_EMOJI_SEL);
    let levelSrc = "";
    if (Number(s.shieldLevelBelow) > 0 && typeof item.querySelector === "function") {
      const img = item.querySelector('img[src*="user_grade_level"]');
      levelSrc = img?.getAttribute?.("src") || "";
    }

    const sig = `${rulesVersion}\0${isSecondary ? 1 : 0}\0${hasChatContentNode ? 1 : 0}\0${levelSrc}\0${rawText}`;
    if (itemCache.get(item) === sig) return;
    itemCache.set(item, sig);

    if (shouldHide(item, { text: rawText, hasChatContentNode, isSecondary, levelSrc, settings: s })) {
      if (item.getAttribute?.(HIDDEN_ATTR) !== "1") {
        item.setAttribute?.(HIDDEN_ATTR, "1");
      }
    } else if (item.hasAttribute?.(HIDDEN_ATTR)) {
      item.removeAttribute?.(HIDDEN_ATTR);
    }
  }

  function isSecondaryItem(item, primaryList) {
    if (!primaryList || typeof item?.closest !== "function") return false;
    const owningList = item.closest(LIST);
    return !!owningList && owningList !== primaryList;
  }

  function scanList(targetList = null) {
    if (isAborted()) return;
    if (!hasActiveShieldRules()) {
      clearAllHiddenMarkers();
      return;
    }
    const scope = targetList || doc;
    const primaryList = chatObs.getListElement?.() || null;
    try {
      scope.querySelectorAll?.(ITEM).forEach((el) => {
        evaluateItem(el, isSecondaryItem(el, primaryList));
      });
    } catch {}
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
      listSelector: LIST,
      itemSelector: ITEM,
    });

  syncStyle();

  const unsubObs = chatObs.subscribe({
    id: "chat-shield",
    signal,
    includeSecondaryLists: true,
    isActive: () => !isAborted() && hasActiveShieldRules(),
    onItems(items, sourceList) {
      if (isAborted() || !hasActiveShieldRules()) return;
      const primaryList = chatObs.getListElement?.() || null;
      const isSecondary = !!primaryList && !!sourceList && sourceList !== primaryList;
      items.forEach((el) => evaluateItem(el, isSecondary));
    },
    onListChange(listEl) {
      if (isAborted()) return;
      if (listEl && hasActiveShieldRules()) {
        // 扫描 doc 以覆盖全部 .webcast-chatroom___list 中已挂载条目
        scanList(doc);
      }
    },
  });

  function rescanAll() {
    if (isAborted()) return;
    rulesVersion += 1;
    refreshRules();
    syncStyle();
    chatObs.refresh();
    if (!hasActiveShieldRules()) {
      clearAllHiddenMarkers();
      return;
    }
    scanList(doc);
  }

  const unsubSetting = (ctx.onSettingChange || store.onSettingChange)((key) => {
    if (!isAborted() && SHIELD_RESCAN_KEYS.has(key)) rescanAll();
  });

  const dispose = () => {
    if (cleaned) return;
    cleaned = true;
    signal?.removeEventListener?.("abort", dispose);
    unsubObs?.();
    if (ownsObserver) chatObs.destroy();
    if (typeof ctx.onSettingChange !== "function") unsubSetting?.();
    clearAllHiddenMarkers();
    if (appliedCss && doc.head) {
      styleSvc.removeStyle(doc.head, SHIELD_STYLE_ID);
      appliedCss = "";
    }
  };

  signal?.addEventListener?.("abort", dispose, { once: true });
  ctx.onCleanup?.(dispose);
  return dispose;
}
