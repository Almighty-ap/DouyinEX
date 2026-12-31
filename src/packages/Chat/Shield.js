import { storage } from "../../core/storage.js";
import * as coreStyles from "../../core/styles.js";
import { isElement } from "../../core/player.js";
import { createChatObserver } from "../../core/chatObserver.js";
import {
  parseKeywords,
  matchKeywords,
  parseLevelFromSrc,
  createDomRepeatTracker,
} from "../../lib/filter.js";
import {
  normalizeChatText,
  isEnterRowText,
  buildVirtualSafeCollapseCss,
} from "../../lib/chatFilterPro.js";

export const ITEM = ".webcast-chatroom___item";
export const SYSTEM_MSG = ".webcast-chatroom__room-message";
export const LIST = ".webcast-chatroom___list";
export const CONTENT_EMOJI_SEL = ".webcast-chatroom___content-with-emoji-text";
export const BTN_ATTR = "data-dyex-btn";
export const HIDDEN_ATTR = "data-dyex-hidden";
export const SHIELD_STYLE_ID = "dyex-chat-shield-hide";

// 仅在非 visibility 占位模式下虚拟列表安全 1px 折叠隐藏（兼容 ResizeObserver，底部非虚拟化飘条保留 0px 折叠）
export const SHIELD_HIDE_CSS = buildVirtualSafeCollapseCss(
  HIDDEN_ATTR,
  "公屏屏蔽虚拟列表安全折叠隐藏（兼容 ResizeObserver 与 visibility 占位模式）"
);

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

const EMPTY_CONTENT_COLON_RE = /^[^：:]+[：:]\s*$/;
const LEAF_USER_COLON_RE = /^([^：:]{1,48})[：:]$/;
const LEAF_USER_LINE_RE = /^([^：:]{1,48})[：:]\s*(.+)$/;
const LINE_COLON_PREFIX_RE = /^([^：:]+[：:]\s*)(.*)$/;
const MSG_ID_ATTRS = ["data-msg-id", "data-message-id", "data-id"];

function isNodeElement(node) {
  return !!node && typeof node === "object" && node.nodeType === 1;
}

function isBtnNode(node) {
  if (!isNodeElement(node)) return false;
  if (typeof node.hasAttribute === "function" && node.hasAttribute(BTN_ATTR)) return true;
  if (typeof node.closest === "function") {
    try {
      if (node.closest(`[${BTN_ATTR}]`)) return true;
    } catch {}
  }
  return false;
}

function isInsideSubtree(ancestor, node) {
  if (!ancestor || !node) return false;
  if (ancestor === node) return true;
  if (typeof ancestor.contains === "function") {
    try {
      return !!ancestor.contains(node);
    } catch {}
  }
  let cur = node.parentNode || node.parentElement;
  for (let i = 0; i < 16 && cur; i += 1) {
    if (cur === ancestor) return true;
    cur = cur.parentNode || cur.parentElement;
  }
  return false;
}

function hasElementChildren(el) {
  if (!isNodeElement(el)) return false;
  if (el.children && el.children.length > 0) return true;
  const kids = el.childNodes;
  if (kids && kids.length) {
    for (let i = 0; i < kids.length; i += 1) {
      if (isNodeElement(kids[i])) return true;
    }
  }
  return false;
}

function readLeafText(el) {
  if (!isNodeElement(el)) return "";
  if (typeof el.textContent === "string" && el.textContent) {
    return normalizeChatText(el.textContent);
  }
  const kids = el.childNodes;
  if (!kids || !kids.length) return "";
  let out = "";
  for (let i = 0; i < kids.length; i += 1) {
    if (kids[i]?.nodeType === 3) out += String(kids[i].nodeValue || "");
  }
  return normalizeChatText(out);
}

/**
 * 优先从 DOM 精准提取叶级用户名 span（跳过正文容器与 `[data-dyex-btn]`）：
 * - Pass 1：以 `：`/`:` 结尾的独立叶级用户名 span（如 `<span>张三：</span>`），天然免疫无空格前缀徽章；
 * - Pass 2：无独立用户名 span 时，匹配 `用户名：正文` 且正文等于 `content` 的叶级 span（如 `<span>12铁粉</span><span>张三：666</span>`）。
 */
function findDomUsername(item, contentEl, content = "") {
  if (!isNodeElement(item)) return "";
  const leafSpans = [];

  const collectFromTree = (node, depth) => {
    if (!isNodeElement(node)) return;
    if (depth > 0) {
      if (contentEl && node === contentEl) return;
      if (typeof node.hasAttribute === "function" && node.hasAttribute(BTN_ATTR)) return;
      const tag = String(node.tagName || node.nodeName || "").toUpperCase();
      if (tag === "SPAN" && !hasElementChildren(node)) {
        leafSpans.push(node);
        return;
      }
    }
    const kids = node.childNodes;
    if (kids && kids.length) {
      for (let i = 0; i < kids.length; i += 1) {
        collectFromTree(kids[i], depth + 1);
      }
    }
  };
  collectFromTree(item, 0);

  if (leafSpans.length === 0 && typeof item.querySelectorAll === "function") {
    try {
      const spans = item.querySelectorAll("span") || [];
      for (let i = 0; i < spans.length; i += 1) {
        const span = spans[i];
        if (!isNodeElement(span)) continue;
        if (contentEl && isInsideSubtree(contentEl, span)) continue;
        if (isBtnNode(span)) continue;
        if (hasElementChildren(span)) continue;
        leafSpans.push(span);
      }
    } catch {}
  }

  for (let i = 0; i < leafSpans.length; i += 1) {
    const t = readLeafText(leafSpans[i]);
    const m = t.match(LEAF_USER_COLON_RE);
    if (m) {
      const name = normalizeChatText(m[1]);
      if (name) return name;
    }
  }

  if (content) {
    for (let i = 0; i < leafSpans.length; i += 1) {
      const t = readLeafText(leafSpans[i]);
      const m = t.match(LEAF_USER_LINE_RE);
      if (m && normalizeChatText(m[2]) === content) {
        const name = normalizeChatText(m[1]);
        if (name) return name;
      }
    }
  }

  return "";
}

/**
 * 按 DOM 子元素边界以空格拼接条目文本（供无独立用户名 span 时的回退 `ownerKey` 构造，不改变导出 `getItemText` 行为）。
 */
function readSeparatedItemText(item) {
  if (!isNodeElement(item)) return "";
  const tokens = [];
  let sawElementChild = false;
  const walk = (node, depth) => {
    if (!node) return;
    if (node.nodeType === 3) {
      const v = normalizeChatText(node.nodeValue);
      if (v) tokens.push(v);
      return;
    }
    if (isNodeElement(node)) {
      if (depth > 0 && typeof node.hasAttribute === "function" && node.hasAttribute(BTN_ATTR)) {
        return;
      }
      if (depth > 0) sawElementChild = true;
      const kids = node.childNodes;
      if (kids && kids.length) {
        for (let i = 0; i < kids.length; i += 1) {
          walk(kids[i], depth + 1);
        }
      } else if (depth > 0 && typeof node.textContent === "string") {
        const v = normalizeChatText(node.textContent);
        if (v) tokens.push(v);
      }
    }
  };
  walk(item, 0);
  if (!sawElementChild || tokens.length === 0) return "";
  return normalizeChatText(tokens.join(" "));
}

function readContentNodeText(contentEl) {
  if (!isNodeElement(contentEl)) return "";
  const parts = [];
  let visited = false;
  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3) {
      visited = true;
      parts.push(String(node.nodeValue || ""));
      return;
    }
    if (isNodeElement(node)) {
      if (typeof node.hasAttribute === "function" && node.hasAttribute(BTN_ATTR)) return;
      const tag = String(node.tagName || node.nodeName || "").toUpperCase();
      if (tag === "IMG") {
        const alt =
          typeof node.getAttribute === "function" ? node.getAttribute("alt") : node.alt;
        if (alt) {
          visited = true;
          parts.push(String(alt));
        }
        return;
      }
      const children = node.childNodes;
      if (children && children.length) {
        for (let i = 0; i < children.length; i += 1) {
          walk(children[i]);
        }
      } else if (typeof node.textContent === "string" && node.textContent) {
        visited = true;
        parts.push(node.textContent);
      }
    }
  };
  walk(contentEl);
  return visited ? normalizeChatText(parts.join("")) : "";
}

function extractRepeatMeta(item, preRawText = null, preContentEl = undefined) {
  const rawText =
    preRawText !== null && preRawText !== undefined
      ? normalizeChatText(preRawText)
      : normalizeChatText(getItemText(item));
  const contentEl =
    preContentEl !== undefined
      ? preContentEl
      : isNodeElement(item) && typeof item.querySelector === "function"
        ? item.querySelector(CONTENT_EMOJI_SEL)
        : null;

  let content = isNodeElement(contentEl) ? readContentNodeText(contentEl) : "";
  if (!content) {
    if (!rawText || EMPTY_CONTENT_COLON_RE.test(rawText)) {
      content = "";
    } else {
      content = normalizeChatText(getContentOnly(rawText));
    }
  }

  if (!content) {
    return { rawText, content: "", ownerKey: "" };
  }

  // 统一规范 ownerKey：
  // 1) 命中叶级用户名 span -> `${domUsername}：${content}`（彻底免疫无空格徽章增删/数值变化）
  // 2) 未命中但按子元素边界拼接后的行首含冒号前缀 -> `${prefix}${content}`
  // 3) 无冒号前缀（尚无用户名）-> 直接使用 `content`（匹配渐进补全快路径）
  const domUsername = findDomUsername(item, contentEl, content);
  let ownerKey = "";
  if (domUsername) {
    ownerKey = `${domUsername}：${content}`;
  } else {
    const baseLine = readSeparatedItemText(item) || rawText;
    const m = baseLine && baseLine !== content ? baseLine.match(LINE_COLON_PREFIX_RE) : null;
    if (m && (m[2].trim() === content || !content.startsWith(m[1].trim()))) {
      const prefix = m[1].replace(/\s*[：:]\s*$/, "：");
      ownerKey = `${prefix}${content}`;
    } else {
      ownerKey = content;
    }
  }

  return { rawText, content, ownerKey };
}

/**
 * 提取用于重复弹幕判定的正文：
 * - 优先提取 `.webcast-chatroom___content-with-emoji-text` 的文本节点与 `<img alt>`；
 * - 若该节点在单测中为空桩，平滑回退到 `getContentOnly(rawText)`；
 * - 仅含「用户名：」且无正文/表情 alt 时返回空串跳过判重。
 */
export function getRepeatContent(item, rawText = null) {
  return extractRepeatMeta(item, rawText).content;
}

function getItemMsgId(item) {
  if (!isElement(item) || typeof item.getAttribute !== "function") return "";
  for (let i = 0; i < MSG_ID_ATTRS.length; i += 1) {
    const val = item.getAttribute(MSG_ID_ATTRS[i]);
    if (val && String(val).trim()) return String(val).trim();
  }
  return "";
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
  let lastShieldRepeat = !!getS().shieldRepeat;
  const repeatTracker = createDomRepeatTracker({
    windowMs: 10000,
    getOwnerKey: (el) => (isElement(el) ? extractRepeatMeta(el).ownerKey : ""),
    getNow: typeof ctx.getNow === "function" ? ctx.getNow : () => Date.now(),
  });
  let itemCache = new WeakMap(); // Element -> "${rulesVersion}\0${isSecondary}\0${hasContent}\0${levelSrc}\0${rawText}\0${repeatContent}"
  let appliedCss = "";

  function refreshRules() {
    const raw = getS().shieldKeywords;
    if (raw !== rulesRaw) {
      rulesRaw = raw;
      rules = parseKeywords(raw);
    }
  }

  function hasSecondaryShieldRules() {
    refreshRules();
    const s = getS();
    return !!(
      rules.length > 0 ||
      Number(s.shieldLevelBelow) > 0 ||
      s.shieldEnter ||
      s.simpleMode
    );
  }

  function hasActiveShieldRules() {
    return hasSecondaryShieldRules() || !!getS().shieldRepeat;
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

  function shouldHide(
    item,
    { text, repeatContent, ownerKey, msgId, hasChatContentNode, isSecondary, levelSrc, settings }
  ) {
    if (item.matches?.(SYSTEM_MSG) || item.querySelector?.(SYSTEM_MSG)) {
      repeatTracker.forgetItem(item);
      return false;
    }

    if (settings.simpleMode && isGiftMessage(item, text, hasChatContentNode)) {
      repeatTracker.forgetItem(item);
      return true;
    }
    if (settings.shieldEnter && isEnterRowText(text, { hasChatContentNode })) {
      repeatTracker.forgetItem(item);
      return true;
    }

    if (Number(settings.shieldLevelBelow) > 0 && levelSrc) {
      const level = parseLevelFromSrc(levelSrc);
      if (level !== null && level < Number(settings.shieldLevelBelow)) {
        repeatTracker.forgetItem(item);
        return true;
      }
    }

    const content = getContentOnly(text);
    if (rules.length && matchKeywords(content, rules)) {
      repeatTracker.forgetItem(item);
      return true;
    }
    // 次级列表（list #1 底部飘条）常预览/重复 list #0 消息，跳过重复过滤以免污染 10s 窗口误伤主列表
    if (isSecondary) {
      repeatTracker.forgetItem(item);
      return false;
    }
    if (
      settings.shieldRepeat &&
      repeatTracker.shouldBlock(item, { content: repeatContent, ownerKey, msgId })
    ) {
      return true;
    }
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
    const contentEl =
      typeof item.querySelector === "function" ? item.querySelector(CONTENT_EMOJI_SEL) : null;
    const hasChatContentNode = !!contentEl;
    let repeatContent = "";
    let ownerKey = "";
    let msgId = "";
    if (s.shieldRepeat && !isSecondary) {
      const meta = extractRepeatMeta(item, rawText, contentEl);
      repeatContent = meta.content;
      ownerKey = meta.ownerKey;
      msgId = getItemMsgId(item);
    }
    let levelSrc = "";
    if (Number(s.shieldLevelBelow) > 0 && typeof item.querySelector === "function") {
      const img = item.querySelector('img[src*="user_grade_level"]');
      levelSrc = img?.getAttribute?.("src") || "";
    }

    const sig = `${rulesVersion}\0${isSecondary ? 1 : 0}\0${hasChatContentNode ? 1 : 0}\0${levelSrc}\0${rawText}\0${repeatContent}\0${ownerKey}\0${msgId}`;
    if (itemCache.get(item) === sig) return;
    itemCache.set(item, sig);

    if (
      shouldHide(item, {
        text: rawText,
        repeatContent,
        ownerKey,
        msgId,
        hasChatContentNode,
        isSecondary,
        levelSrc,
        settings: s,
      })
    ) {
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
    includeSecondaryLists: () => !isAborted() && hasSecondaryShieldRules(),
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
    const nextShieldRepeat = !!getS().shieldRepeat;
    if (nextShieldRepeat !== lastShieldRepeat) {
      lastShieldRepeat = nextShieldRepeat;
      repeatTracker.reset();
    }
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
    repeatTracker.reset();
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
