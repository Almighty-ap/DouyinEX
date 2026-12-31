import { sleep } from "../../common/dom.js";
import { chatSender } from "../../core/chatSender.js";
import { markSelfSend } from "./historyStore.js";

export const CHAT_EDITOR = ".webcast-chatroom___input-container .editor-kit-container";
const CHAT_EDITOR_SELECTORS = Object.freeze([
  '.webcast-chatroom___input-container .editor-kit-container[contenteditable="true"]',
  '.webcast-chatroom___input-container [contenteditable="true"]',
  CHAT_EDITOR,
  '.webcast-chatroom .editor-kit-container[contenteditable="true"]',
  '.webcast-chatroom [contenteditable="true"]',
]);
const SEND_BTN = ".webcast-chatroom___send-btn";
const ZERO_WIDTH = String.fromCharCode(0x200b);
const ZERO_WIDTH_RE = /[\u200b\ufeff]/g;
const EMOJI_SHORTCODE_RE = /\[[^\[\]]{1,16}\]/;
const CLEAR_POLL_MS = 250;
const CLEAR_POLL_TIMES = 10;

function getDoc(overrideDoc) {
  if (overrideDoc) return overrideDoc;
  return typeof document !== "undefined" ? document : null;
}

/** 聊天输入框是 Slate / EditorKit 富文本编辑器（contenteditable），登录后才有 */
export function findChatInput(doc = getDoc()) {
  if (!doc || typeof doc.querySelector !== "function") return null;
  for (const sel of CHAT_EDITOR_SELECTORS) {
    const el = doc.querySelector(sel);
    if (el) return el;
  }
  return null;
}

function normalizeEditorValue(raw) {
  return String(raw == null ? "" : raw).replace(ZERO_WIDTH_RE, "").trim();
}

function getEditorText(el) {
  if (!el) return "";
  const raw = typeof el.innerText === "string" ? el.innerText : el.textContent || "";
  return normalizeEditorValue(raw);
}

function getEditorRichText(el) {
  if (!el) return "";
  if (!el.childNodes || !el.childNodes.length) return getEditorText(el);
  const parts = [];
  const walk = (node) => {
    if (!node) return;
    if (node.nodeType === 3) {
      parts.push(String(node.nodeValue || ""));
      return;
    }
    if (node.nodeType === 1) {
      const tag = String(node.tagName || "").toUpperCase();
      if (tag === "IMG") {
        const alt =
          (typeof node.getAttribute === "function" &&
            (node.getAttribute("alt") ||
              node.getAttribute("data-emoji") ||
              node.getAttribute("data-text"))) ||
          node.alt ||
          "";
        if (alt) parts.push(String(alt));
        return;
      }
      if (node.childNodes && node.childNodes.length) {
        for (const child of Array.from(node.childNodes)) walk(child);
      }
    }
  };
  walk(el);
  const combined = normalizeEditorValue(parts.join(""));
  return combined || getEditorText(el);
}

function matchesEditorText(el, value) {
  const expected = normalizeEditorValue(value);
  const plain = getEditorText(el);
  if (expected === "") {
    const hasImg = typeof el?.querySelector === "function" && !!el.querySelector("img");
    return plain === "" && !hasImg;
  }
  if (plain === expected) return true;
  if (EMOJI_SHORTCODE_RE.test(expected)) {
    const rich = getEditorRichText(el);
    if (rich === expected) return true;
  }
  return false;
}

function resolveEditableTarget(el) {
  if (!el) return null;
  if (typeof el.getAttribute === "function" && el.getAttribute("contenteditable") === "true") {
    return el;
  }
  if (typeof el.matches === "function") {
    try {
      if (el.matches('[contenteditable="true"]')) return el;
    } catch {}
  }
  if (typeof el.querySelector === "function") {
    const inner = el.querySelector('[contenteditable="true"]');
    if (inner) return inner;
  }
  return el;
}

/**
 * 输入框此刻是否真的能用：存在、还在文档里、且已渲染出盒子。
 * 完全全屏会把整个评论区 `display: none`（输入框节点仍在 DOM 里，但没有盒子），
 * 这种状态下 focus() 无效、发送按钮也是 disable。
 */
export function isChatInputReady(el = findChatInput()) {
  if (!el || !el.isConnected) return false;
  return typeof el.getClientRects === "function" ? el.getClientRects().length > 0 : true;
}

/** 输入框是否真的拿到了焦点（focus() 对未渲染的元素是静默失败的） */
function editorFocused(el, doc = getDoc()) {
  const active = doc?.activeElement;
  return active === el || (!!active && typeof el.contains === "function" && el.contains(active));
}

/** 输入框没吃到这次输入时，清掉可能落在整个文档上的选区（否则整页蓝色高亮会一直挂着） */
function clearPageSelection(el, fallbackDoc = null) {
  try {
    const d = el?.ownerDocument || fallbackDoc || getDoc();
    const sel = d?.getSelection?.();
    if (!sel || !sel.rangeCount) return;
    if (
      sel.anchorNode &&
      (sel.anchorNode === el || (typeof el.contains === "function" && el.contains(sel.anchorNode)))
    ) {
      return;
    }
    sel.removeAllRanges();
  } catch {}
}

/** 将选区精确锁定在编辑器内容上（优先 Range/Selection，单行 EditorKit 保留 .ace-line 边界，回退 execCommand("selectAll")） */
function selectEditorContents(el, doc, { collapseToEnd = false } = {}) {
  const sel = doc?.getSelection?.();
  if (sel && typeof doc.createRange === "function") {
    try {
      const aceLines =
        typeof el?.querySelectorAll === "function" ? el.querySelectorAll(".ace-line") : null;
      const selectRoot = aceLines && aceLines.length === 1 ? aceLines[0] : el;
      const range = doc.createRange();
      range.selectNodeContents(selectRoot);
      if (collapseToEnd) range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      if (typeof sel.rangeCount !== "number" || sel.rangeCount > 0) return true;
    } catch {}
  }
  if (!collapseToEnd && typeof doc?.execCommand === "function") {
    try {
      return !!doc.execCommand("selectAll", false);
    } catch {}
  }
  return false;
}

function placeCaretAtEnd(el, doc) {
  selectEditorContents(el, doc, { collapseToEnd: true });
}

function isByteDanceEditorKit(editor) {
  if (!editor) return false;
  const isExplicitSlate =
    typeof editor.getAttribute === "function" &&
    editor.getAttribute("data-slate-editor") === "true";
  if (isExplicitSlate) return false;

  if (editor.classList?.contains?.("editor-kit-container")) return true;
  if (typeof editor.matches === "function") {
    try {
      if (editor.matches(".editor-kit-container")) return true;
    } catch {}
  }
  if (typeof editor.querySelector === "function") {
    try {
      if (editor.querySelector('.ace-line, [data-string="true"][data-leaf="true"]')) {
        return true;
      }
    } catch {}
  }
  return false;
}

function hasEditorContent(el) {
  if (!el) return false;
  if (getEditorText(el).length > 0) return true;
  try {
    return typeof el.querySelector === "function" && !!el.querySelector("img");
  } catch {
    return false;
  }
}

/**
 * 将焦点可靠迁移到 Light DOM `[contenteditable="true"]` 编辑器：
 * 当由 Open Shadow DOM（如 `#dyex-panel-host`）按钮触发时，`document.activeElement` 为 Shadow 宿主，
 * 需先显式 blur Shadow DOM 内部聚焦节点与宿主，再聚焦 Light DOM 编辑器；
 * 对 ByteDance EditorKit 禁用 Range.collapse(false) 以免污染内部光标偏移。
 */
function focusEditor(el, doc, { editorKit = isByteDanceEditorKit(el) } = {}) {
  if (!el || !doc) return false;
  const active = doc.activeElement;
  if (active && active !== el && !(typeof el.contains === "function" && el.contains(active))) {
    try {
      const shadowActive = active.shadowRoot?.activeElement;
      if (shadowActive && typeof shadowActive.blur === "function") {
        shadowActive.blur();
      }
    } catch {}
    try {
      if (typeof active.blur === "function") active.blur();
    } catch {}
  }
  try {
    el.focus({ preventScroll: true });
  } catch {
    try {
      el.focus();
    } catch {}
  }
  if (!editorFocused(el, doc)) {
    if (!editorKit) selectEditorContents(el, doc, { collapseToEnd: true });
    try {
      el.focus();
    } catch {}
  }
  return editorFocused(el, doc);
}

/** 当 execCommand 不可用或未落字时的 InputEvent 兜底写入 */
function dispatchInputFallback(el, value, doc) {
  try {
    const win = doc?.defaultView || (typeof window !== "undefined" ? window : null);
    const InputEventCtor =
      win?.InputEvent || (typeof InputEvent === "function" ? InputEvent : null);
    const EventCtor = win?.Event || (typeof Event === "function" ? Event : null);
    const inputType = value ? "insertText" : "deleteContentBackward";

    selectEditorContents(el, doc);

    if (InputEventCtor && typeof el.dispatchEvent === "function") {
      el.dispatchEvent(
        new InputEventCtor("beforeinput", {
          bubbles: true,
          cancelable: true,
          composed: true,
          inputType,
          data: value || null,
        })
      );
    }

    if (!matchesEditorText(el, value)) {
      el.textContent = value;
    }

    if (typeof el.dispatchEvent === "function") {
      const inputEvt = InputEventCtor
        ? new InputEventCtor("input", {
            bubbles: true,
            cancelable: false,
            composed: true,
            inputType,
            data: value || null,
          })
        : EventCtor
          ? new EventCtor("input", { bubbles: true })
          : { type: "input", bubbles: true };
      el.dispatchEvent(inputEvt);
    }
    return matchesEditorText(el, value);
  } catch {
    return false;
  }
}

/**
 * 覆盖输入框内容（空文本即清空）。
 * 1. 先从 Shadow DOM（如 `#dyex-panel-host`）可靠迁出焦点并聚焦 Light DOM `[contenteditable="true"]`；
 * 2. 对 ByteDance EditorKit（`.editor-kit-container` / `.ace-line`）严格禁用 `Range.selectNodeContents`
 *    与直接写 `el.textContent` 的 `dispatchInputFallback`，仅走 `execCommand("selectAll") + delete`
 *    并确认确实清空后再 `insertText`（避免旧草稿拼接且绝不假报成功）；
 * 3. 对标准 Slate 编辑器保持 `Range`/`Selection` 优先 → `selectAll` 重试 → `InputEvent` 兜底，
 *    严格以 `matchesEditorText` 精确相等判定成功。
 */
export function setEditorText(el, text, overrideDoc = null) {
  const target = resolveEditableTarget(el);
  if (!target) return false;
  const doc = target.ownerDocument || getDoc(overrideDoc);
  if (!doc) return false;
  const value = text == null ? "" : String(text);
  const editorKit = isByteDanceEditorKit(target);

  if (!focusEditor(target, doc, { editorKit })) {
    clearPageSelection(target, doc);
    return false;
  }

  if (!value && matchesEditorText(target, "")) {
    return true;
  }

  const hasExec = typeof doc.execCommand === "function";

  const tryExecReplace = (useExplicitSelectAll) => {
    if (!hasExec) return false;
    if (!focusEditor(target, doc, { editorKit })) return false;

    if (useExplicitSelectAll) {
      try {
        doc.execCommand("selectAll", false);
      } catch {}
      if (hasEditorContent(target)) {
        try {
          doc.execCommand("delete", false);
        } catch {}
        // EditorKit 若未彻底清空旧草稿，严禁直接 insertText 导致两段文本拼接截断
        if (editorKit && value && hasEditorContent(target)) {
          return false;
        }
      }
    } else {
      selectEditorContents(target, doc);
    }

    try {
      if (!value) {
        if (!useExplicitSelectAll || hasEditorContent(target)) {
          doc.execCommand("delete", false);
        }
        return matchesEditorText(target, "");
      }
      const cmdOk = doc.execCommand("insertText", false, value);
      return !!cmdOk && matchesEditorText(target, value);
    } catch {
      return false;
    }
  };

  let ok = false;
  if (editorKit) {
    ok = tryExecReplace(true);
  } else {
    ok = tryExecReplace(false);
    if (!ok) ok = tryExecReplace(true);
    if (!ok && focusEditor(target, doc, { editorKit })) {
      ok = dispatchInputFallback(target, value, doc);
    }
  }

  if (ok) {
    if (value && !editorKit) placeCaretAtEnd(target, doc);
    return true;
  }

  clearPageSelection(target, doc);
  return false;
}

function tryClearEditorKit(el, doc) {
  const target = resolveEditableTarget(el);
  if (!target || !doc || typeof doc.execCommand !== "function") return false;
  if (!hasEditorContent(target)) return true;
  if (!focusEditor(target, doc, { editorKit: true })) return false;
  try {
    doc.execCommand("selectAll", false);
    doc.execCommand("delete", false);
  } catch {
    return false;
  }
  return !hasEditorContent(target);
}

/**
 * 异步可靠写入：应对从 Open Shadow DOM 刚点击按钮后 Chromium 焦点迁移或 EditorKit 模型清理滞后一个微任务/帧的边界场景。
 */
async function setEditorTextWithRetry(el, text, { doc = getDoc(), signal = null } = {}) {
  if (setEditorText(el, text, doc)) return true;
  if (signal?.aborted) return false;

  await Promise.resolve();
  if (signal?.aborted) return false;
  const latest1 = el?.isConnected ? el : findChatInput(doc);
  if (isChatInputReady(latest1)) {
    const resolvedDoc = latest1.ownerDocument || doc;
    if (isByteDanceEditorKit(latest1) && text && hasEditorContent(latest1)) {
      tryClearEditorKit(latest1, resolvedDoc);
      await Promise.resolve();
      if (signal?.aborted) return false;
    }
    if (setEditorText(latest1, text, doc)) return true;
  }

  await sleep(16, signal);
  if (signal?.aborted) return false;
  const latest2 = el?.isConnected ? el : findChatInput(doc);
  if (isChatInputReady(latest2)) {
    const resolvedDoc = latest2.ownerDocument || doc;
    if (isByteDanceEditorKit(latest2) && text && hasEditorContent(latest2)) {
      tryClearEditorKit(latest2, resolvedDoc);
      await sleep(16, signal);
      if (signal?.aborted) return false;
    }
    if (setEditorText(latest2, text, doc)) return true;
  }

  return false;
}

/** 判断评论区是否处于折叠态（本地自包含实现，避免跨包强依赖 Player） */
function isChatPanelFolded(doc = getDoc()) {
  if (!doc || typeof doc.querySelector !== "function") return false;
  if (doc.querySelector('.chat_room_fold, [class*="chat_room_fold"]')) return true;
  const rightBg =
    doc.getElementById?.("RightBackgroundLayout") || doc.getElementById?.("chatroom") || null;
  if (!rightBg || typeof rightBg.getBoundingClientRect !== "function") return false;
  return rightBg.getBoundingClientRect().width < 20;
}

function findFoldChatBtn(doc = getDoc()) {
  if (!doc) return null;
  const direct = doc.querySelector("#RightBackgroundLayout .KH9DQgyz, #chatroom .KH9DQgyz");
  if (direct) return direct;
  const aud = doc.querySelector(
    '#RightBackgroundLayout [data-e2e="live-room-audience"], #chatroom [data-e2e="live-room-audience"]'
  );
  if (aud && aud.parentElement) {
    const firstSvgBox = Array.from(aud.parentElement.children).find((el) => el.querySelector("svg"));
    if (firstSvgBox) return firstSvgBox;
  }
  return null;
}

function findUnfoldChatBtn(doc = getDoc()) {
  if (!doc) return null;
  const foldBox = doc.querySelector('.chat_room_fold, [class*="chat_room_fold"]');
  if (!foldBox) return null;
  return foldBox.querySelector("svg")?.parentElement || foldBox;
}

async function clickFoldChatBtn(doc = getDoc(), signal = null) {
  for (let i = 0; i < 5; i++) {
    if (signal?.aborted) return false;
    if (isChatPanelFolded(doc)) return true;
    const btn = findFoldChatBtn(doc);
    if (btn) {
      btn.click();
      await sleep(250, signal);
      if (isChatPanelFolded(doc)) return true;
    }
    await sleep(200, signal);
  }
  return false;
}

async function ensureChatPanelOpen(doc = getDoc(), signal = null) {
  if (!isChatPanelFolded(doc)) return null;
  const btn = findUnfoldChatBtn(doc);
  if (!btn) return null;
  btn.click();
  for (let i = 0; i < 10; i++) {
    if (signal?.aborted) return null;
    await sleep(150, signal);
    if (!isChatPanelFolded(doc)) break;
  }
  if (isChatPanelFolded(doc)) return null;
  return async () => {
    await clickFoldChatBtn(doc, signal);
  };
}

/**
 * 仅把文本填进输入框，不发送（收藏列表点击填充用）；
 * 返回 false 表示未登录/两条输入路径都不可用/填充失败。
 */
export async function fillChat(text, { doc = getDoc(), signal = null } = {}) {
  const input = findChatInput(doc);
  if (isChatInputReady(input)) {
    const filled = await setEditorTextWithRetry(input, text, { doc, signal });
    if (filled) return true;
  }
  if (setTextareaValue(findPlayerBarInput(doc), text)) return true;
  return withUnfoldedChat(
    async () => {
      const el = findChatInput(doc);
      return isChatInputReady(el) ? setEditorTextWithRetry(el, text, { doc, signal }) : false;
    },
    doc,
    signal
  );
}

/** 发送后输入框应被清空，据此判断页面是否真的接受了本次发送 */
export function isEditorEmpty(doc = getDoc()) {
  const input = findChatInput(doc);
  return !input || getEditorText(input) === "";
}

async function waitEditorCleared(doc = getDoc(), signal = null) {
  for (let i = 0; i < CLEAR_POLL_TIMES; i++) {
    if (signal?.aborted) return false;
    await sleep(CLEAR_POLL_MS, signal);
    if (isEditorEmpty(doc)) return true;
  }
  return false;
}

/** 抖音播放器自带的输入条（完全全屏下画面底部的「说点什么」） */
function findPlayerBarInput(doc = getDoc()) {
  if (!doc || typeof doc.querySelector !== "function") return null;
  return (
    doc.querySelector('.douyin-player textarea[placeholder="说点什么"]') ||
    Array.from(doc.querySelectorAll(".douyin-player textarea")).find((t) => t.isConnected) ||
    null
  );
}

/** 给 textarea 写值：必须走原生 setter + input 事件，React 才认这次输入 */
function setTextareaValue(el, value) {
  if (!el) return false;
  const proto =
    el.ownerDocument?.defaultView?.HTMLTextAreaElement?.prototype ||
    (typeof HTMLTextAreaElement !== "undefined" ? HTMLTextAreaElement.prototype : null);
  const setter = proto ? Object.getOwnPropertyDescriptor(proto, "value")?.set : null;
  if (!setter) return false;
  el.focus();
  setter.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return true;
}

function pressEnter(el) {
  const opts = {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
    which: 13,
    bubbles: true,
    cancelable: true,
    composed: true,
  };
  for (const type of ["keydown", "keypress", "keyup"]) {
    el.dispatchEvent(new KeyboardEvent(type, opts));
  }
}

async function waitInputReady(doc = getDoc(), timeout = 1500, signal = null) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (signal?.aborted) return false;
    if (isChatInputReady(findChatInput(doc))) return true;
    await sleep(100, signal);
  }
  return false;
}

async function withUnfoldedChat(fn, doc = getDoc(), signal = null) {
  const restore = await ensureChatPanelOpen(doc, signal);
  if (!restore) return false;
  try {
    await waitInputReady(doc, 1500, signal);
    return await fn();
  } finally {
    await restore();
  }
}

/** Tier 3 (priority 30)：Slate execCommand + 原生发送按钮 */
export async function sendViaEditor(text, sendCtx = {}) {
  const doc = getDoc(sendCtx.doc);
  const signal = sendCtx.signal || null;
  const input = findChatInput(doc);
  if (!isChatInputReady(input)) return false;
  if (!(await setEditorTextWithRetry(input, text, { doc, signal }))) return false;
  await sleep(80, signal);
  if (signal?.aborted) return false;
  const btn = doc?.querySelector(SEND_BTN);
  if (!btn || btn.classList.contains("disable")) return false;
  markSelfSend();
  btn.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  if (sendCtx.record) {
    await waitEditorCleared(doc, signal);
  }
  return true;
}

/** Tier 4 (priority 40)：完全全屏播放器底部 textarea 输入条 */
export async function sendViaPlayerBar(text, sendCtx = {}) {
  const doc = getDoc(sendCtx.doc);
  const signal = sendCtx.signal || null;
  const bar = findPlayerBarInput(doc);
  if (!bar || !setTextareaValue(bar, text)) return false;
  await sleep(60, signal);
  if (signal?.aborted) return false;
  markSelfSend();
  pressEnter(bar);
  for (let i = 0; i < 8; i++) {
    await sleep(120, signal);
    if (!bar.isConnected || bar.value === "") return true;
  }
  if (bar.isConnected && bar.value) setTextareaValue(bar, "");
  return false;
}

/** Tier 5 (priority 50)：临时展开评论区兜底（仅用户主动且 allowExpand=true 时触发） */
export async function sendViaTempExpand(text, sendCtx = {}) {
  if (!sendCtx.allowExpand) return false;
  const doc = getDoc(sendCtx.doc);
  const signal = sendCtx.signal || null;
  return withUnfoldedChat(() => sendViaEditor(text, sendCtx), doc, signal);
}

/**
 * 向 `core/chatSender` 注册存量 3 级发送管线：
 * - priority 30: `legacy-slate-exec`（Slate execCommand）
 * - priority 40: `legacy-player-bar`（完全全屏底部 textarea）
 * - priority 50: `legacy-temp-expand`（临时展开评论区兜底）
 */
export function registerLegacySenderTiers(sender = chatSender, signal = null) {
  const unsubs = [
    sender.registerSenderTier(30, "legacy-slate-exec", (text, sctx) =>
      sendViaEditor(text, { ...sctx, signal })
    ),
    sender.registerSenderTier(40, "legacy-player-bar", (text, sctx) =>
      sendViaPlayerBar(text, { ...sctx, signal })
    ),
    sender.registerSenderTier(50, "legacy-temp-expand", (text, sctx) =>
      sendViaTempExpand(text, { ...sctx, signal })
    ),
  ];

  const dispose = () => {
    while (unsubs.length) {
      try {
        unsubs.pop()();
      } catch {}
    }
  };
  signal?.addEventListener?.("abort", dispose, { once: true });
  return dispose;
}

/**
 * 发送一条弹幕（经 `core/chatSender` 统一管线）：
 * 修复 BUG-7：默认 `record = false`，+1 / 收藏 / 循环 / 福袋等自动化发送绝不污染手动发送历史；
 * 仅在显式传 `record: true` 时记入历史。
 */
export async function sendChat(text, opts = {}) {
  return chatSender.sendChat(text, { record: false, ...opts });
}
