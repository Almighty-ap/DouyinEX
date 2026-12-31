import { isElement } from "../../core/player.js";
import { markSelfSend } from "../Chat/historyStore.js";

/**
 * 增强聊天发送通道（Tier 1 & Tier 2，优先级高于 Wave 0b 的 Tier 30/40/50 兜底）：
 * - Tier 1 (priority 10: `react-fiber-setText`)：严格限定编辑器自身 `__reactProps$` 与 <= 4 跳 Fiber 内的显式 `setText` / `insertText`（严禁收集或盲调祖先 `onChange`），验证落字与按钮解锁后点击发送，未解锁则干净回滚并降级；
 * - Tier 2 (priority 20: `slate-clipboard-paste`)：
 *   * 针对抖音 ByteDance EditorKit（`.editor-kit-container` / `.ace-line`，无 `data-slate-editor="true"`），规避不同步的合成 `ClipboardEvent("paste")`，直接走受控 `execCommand("selectAll") + execCommand("insertText")`；
 *   * 针对标准 Slate 编辑器，聚焦并清空后派发携带 `clipboardData` 的 `ClipboardEvent("paste")`（支持 `[微笑]` 表情短码）；
 *   * 任意路径若未落字或发送按钮仍禁用，降级返回 `false` 前立即干净回滚/清空未同步 DOM 残留，确保 Tier 3 在干净状态下接管；
 * - 铁律：点击发送按钮后绝不补发 `Enter` keydown，彻底杜绝重复发送。
 */

const ZERO_WIDTH_RE = /[\u200b\ufeff]/g;
const EMOJI_SHORTCODE_RE = /\[[^\[\]]{1,16}\]/g;

export const PRO_EDITOR_SELECTORS = Object.freeze([
  '.webcast-chatroom___input-container .editor-kit-container[contenteditable="true"]',
  '.webcast-chatroom___input-container [contenteditable="true"]',
  '.webcast-chatroom .editor-kit-container[contenteditable="true"]',
  '.webcast-chatroom [contenteditable="true"]',
  ".webcast-chatroom___input-container .editor-kit-container",
  '.editor-kit-container[contenteditable="true"]',
]);

export const SEND_BTN_SELECTORS = Object.freeze([
  ".webcast-chatroom svg.webcast-chatroom___send-btn",
  ".webcast-chatroom .webcast-chatroom___send-btn",
  "svg.webcast-chatroom___send-btn",
  ".webcast-chatroom___send-btn",
]);

function resolveDoc(overrideDoc) {
  if (overrideDoc) return overrideDoc;
  return typeof document !== "undefined" ? document : null;
}

export function findProChatEditor(doc = resolveDoc()) {
  if (!doc || typeof doc.querySelector !== "function") return null;
  for (const sel of PRO_EDITOR_SELECTORS) {
    const el = doc.querySelector(sel);
    if (el) return el;
  }
  return null;
}

export function findSendButton(doc = resolveDoc()) {
  if (!doc || typeof doc.querySelector !== "function") return null;
  for (const sel of SEND_BTN_SELECTORS) {
    const btn = doc.querySelector(sel);
    if (btn) return btn;
  }
  return null;
}

export function isEditorReady(el) {
  if (!el || el.isConnected === false) return false;
  if (typeof el.getClientRects === "function") {
    return el.getClientRects().length > 0;
  }
  return true;
}

export function isEditorFocused(el, doc = resolveDoc()) {
  if (!el || !doc) return false;
  const active = doc.activeElement;
  if (!active) return false;
  return active === el || (typeof el.contains === "function" && el.contains(active));
}

export function isSendButtonDisabled(btn) {
  if (!btn || btn.isConnected === false) return true;
  if (btn.disabled === true) return true;
  if (btn.classList?.contains?.("disable") || btn.classList?.contains?.("disabled")) {
    return true;
  }
  if (typeof btn.getAttribute === "function" && btn.getAttribute("aria-disabled") === "true") {
    return true;
  }
  return false;
}

/** 读取纯文本（剔除 Slate 零宽占位符） */
export function readEditorPlainText(el) {
  if (!el) return "";
  const raw = typeof el.innerText === "string" ? el.innerText : el.textContent || "";
  return raw.replace(ZERO_WIDTH_RE, "").trim();
}

/** 读取富文本（兼容抖音 Slate 将 `[微笑]` 转为 `<img alt="[微笑]">` 的场景） */
export function readEditorRichText(el) {
  if (!el) return "";
  if (!el.childNodes || !el.childNodes.length) {
    return readEditorPlainText(el);
  }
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
        for (const child of Array.from(node.childNodes)) {
          walk(child);
        }
      }
    }
  };
  walk(el);
  const combined = parts.join("").replace(ZERO_WIDTH_RE, "").trim();
  return combined || readEditorPlainText(el);
}

/** 校验目标文本是否已真实写入编辑器（兼容 `[微笑]` 表情短码节点转换） */
export function hasEditorSettled(el, expectedText) {
  const expected = String(expectedText ?? "").replace(ZERO_WIDTH_RE, "").trim();
  if (!el || !expected) return false;

  const plain = readEditorPlainText(el);
  if (plain === expected) return true;

  const rich = readEditorRichText(el);
  if (rich === expected) return true;

  // 若预期包含 `[微笑]` 类短码且 Slate 将其转为 <img>，检查剩余非短码正文与图片节点
  if (EMOJI_SHORTCODE_RE.test(expected)) {
    EMOJI_SHORTCODE_RE.lastIndex = 0;
    const imgs =
      typeof el.querySelectorAll === "function" ? el.querySelectorAll("img") : [];
    if (imgs && imgs.length > 0) {
      const strippedExpected = expected
        .replace(EMOJI_SHORTCODE_RE, "")
        .replace(/\s+/g, " ")
        .trim();
      const strippedPlain = plain.replace(/\s+/g, " ").trim();
      if (!strippedExpected || strippedPlain.includes(strippedExpected)) {
        return true;
      }
    }
  }
  EMOJI_SHORTCODE_RE.lastIndex = 0;
  return false;
}

/** 等待下一帧或短暂定时器（避免后台标签页 RAF 暂停导致永久挂起） */
export function waitFrameOrTick(signal = null, fallbackMs = 32) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    let rafId = null;
    let timerId = null;

    const finish = () => {
      if (done) return;
      done = true;
      if (rafId !== null && typeof cancelAnimationFrame === "function") {
        try {
          cancelAnimationFrame(rafId);
        } catch {}
      }
      if (timerId !== null) clearTimeout(timerId);
      signal?.removeEventListener?.("abort", finish);
      resolve();
    };

    signal?.addEventListener?.("abort", finish, { once: true });
    if (typeof requestAnimationFrame === "function") {
      try {
        rafId = requestAnimationFrame(finish);
      } catch {}
    }
    timerId = setTimeout(finish, fallbackMs);
  });
}

function clearPageSelection(el) {
  try {
    const sel = el?.ownerDocument?.getSelection?.();
    if (!sel || !sel.rangeCount) return;
    if (sel.anchorNode === el || (typeof el.contains === "function" && el.contains(sel.anchorNode))) {
      return;
    }
    sel.removeAllRanges();
  } catch {}
}

/**
 * 检测当前编辑器是否为抖音 ByteDance EditorKit（`.editor-kit-container` / `.ace-line`）
 * 且未显式声明 `data-slate-editor="true"`。
 * 实机验证表明合成 `ClipboardEvent("paste")` 不会同步 EditorKit 内部文档模型，
 * 会导致发送按钮保持 `.disable` 且污染后续 `execCommand` 覆写状态。
 */
export function isByteDanceEditorKit(editor) {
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

function focusEditorReliably(editor, doc) {
  if (!editor) return false;
  const d = editor.ownerDocument || doc;
  try {
    editor.focus?.();
    if (d && !isEditorFocused(editor, d)) {
      d.activeElement?.blur?.();
      editor.focus?.();
    }
  } catch {
    return false;
  }
  return isEditorFocused(editor, d);
}

/** 清空编辑器内容（不越界选中页面其他内容） */
export function clearEditorCleanly(editor, doc = resolveDoc()) {
  if (!editor) return;
  const hasContent =
    readEditorPlainText(editor).length > 0 ||
    (typeof editor.querySelector === "function" && !!editor.querySelector("img"));
  if (!hasContent) return;

  try {
    const d = editor.ownerDocument || doc;
    if (d && focusEditorReliably(editor, d)) {
      // 对 ByteDance EditorKit（.ace-line）使用 execCommand("selectAll")，
      // 避免 range.selectNodeContents(editor) 跨出 .ace-line 内部选区边界破坏模型
      if (isByteDanceEditorKit(editor) && typeof d.execCommand === "function") {
        d.execCommand("selectAll", false);
        d.execCommand("delete", false);
        return;
      }
      const sel = d.getSelection?.();
      if (sel && typeof d.createRange === "function") {
        const range = d.createRange();
        range.selectNodeContents(editor);
        sel.removeAllRanges();
        sel.addRange(range);
      } else if (typeof d.execCommand === "function") {
        d.execCommand("selectAll", false);
      }
      if (typeof d.execCommand === "function") {
        d.execCommand("delete", false);
      }
    }
  } catch {
    clearPageSelection(editor);
  }
}

/**
 * 回滚未同步到编辑器内部模型的 DOM 残留（防止 Tier 2 失败降级时残留脏文本或换行污染）：
 * 1. 优先尝试 `execCommand("undo")` 撤销刚刚的 DOM 写入；
 * 2. 若仍残留文本或表情节点，调用 `clearEditorCleanly`（`selectAll` / `Range` + `delete`）；
 * 3. 若上述命令不可用或未能清空，兜底清理文本节点/表情图片节点（保留 EditorKit `.ace-line` 空结构）。
 */
export function rollbackUnsyncedEditorMutation(editor, doc = resolveDoc()) {
  if (!editor) return;
  const d = editor.ownerDocument || doc;
  const hasResidual = () =>
    readEditorPlainText(editor).length > 0 ||
    (typeof editor.querySelector === "function" && !!editor.querySelector("img"));

  if (!hasResidual()) return;

  try {
    if (d && focusEditorReliably(editor, d) && typeof d.execCommand === "function") {
      try {
        d.execCommand("undo", false);
      } catch {}
    }

    if (hasResidual()) {
      clearEditorCleanly(editor, d);
    }

    if (hasResidual()) {
      if (typeof editor.querySelectorAll === "function") {
        const aceLeaves = editor.querySelectorAll(
          '[data-string="true"][data-leaf="true"]:not([data-enter="true"])'
        );
        if (aceLeaves && aceLeaves.length > 0) {
          for (const leaf of Array.from(aceLeaves)) {
            try {
              leaf.textContent = "";
            } catch {}
          }
        }
        const imgs = editor.querySelectorAll("img");
        for (const img of Array.from(imgs || [])) {
          try {
            img.remove?.();
          } catch {}
        }
      }
      if (hasResidual() && !isByteDanceEditorKit(editor)) {
        try {
          editor.textContent = "";
        } catch {}
      }
    }
  } catch {
    clearPageSelection(editor);
  }
}

/** 构造并派发真实点击事件（显式支持 `SVGElement` 发送按钮，且绝不补发 Enter） */
export function dispatchRealSendClick(btn) {
  if (!btn || typeof btn.dispatchEvent !== "function") return false;
  const evt =
    typeof MouseEvent === "function"
      ? new MouseEvent("click", { bubbles: true, cancelable: true })
      : { type: "click", bubbles: true, cancelable: true };
  btn.dispatchEvent(evt);
  return true;
}

/** 构造携带 `text/plain` 的合成 `ClipboardEvent("paste")`（支持 `[微笑]` 等表情短码） */
export function createSyntheticPasteEvent(text) {
  const payload = String(text ?? "");
  let dt = null;
  if (typeof DataTransfer === "function") {
    try {
      dt = new DataTransfer();
      dt.setData("text/plain", payload);
    } catch {
      dt = null;
    }
  }

  if (typeof ClipboardEvent === "function") {
    try {
      const evt = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt || undefined,
      });
      if (evt.clipboardData?.getData?.("text/plain") === payload) {
        return evt;
      }
    } catch {}
  }

  const shimData = {
    types: ["text/plain"],
    items: [],
    files: [],
    getData(type) {
      if (!type || type === "text/plain" || type === "text") return payload;
      return "";
    },
    setData() {},
  };

  const fallbackEvt =
    typeof Event === "function"
      ? new Event("paste", { bubbles: true, cancelable: true })
      : { type: "paste", bubbles: true, cancelable: true };

  try {
    Object.defineProperty(fallbackEvt, "clipboardData", {
      value: shimData,
      configurable: true,
    });
  } catch {
    fallbackEvt.clipboardData = shimData;
  }

  return fallbackEvt;
}

const MAX_FIBER_HOPS = 4;

function collectFiberCandidates(editor) {
  const candidates = [];
  const seenObjs = new Set();
  const seenFns = new Set();

  const inspectObject = (obj) => {
    if (!obj || typeof obj !== "object" || seenObjs.has(obj)) return;
    seenObjs.add(obj);

    const recordFn = (kind, target, fn) => {
      if (typeof fn !== "function" || seenFns.has(fn)) return;
      seenFns.add(fn);
      candidates.push({ kind, target, fn });
    };

    try {
      // 严禁收集/盲调泛用 onChange（大多期望 SyntheticEvent / Slate Document 而非纯字符串）
      if (typeof obj.setText === "function") recordFn("setText", obj, obj.setText);
      if (typeof obj.insertText === "function") recordFn("insertText", obj, obj.insertText);

      for (const subKey of ["editor", "controller", "instance"]) {
        const sub = obj[subKey];
        if (sub && typeof sub === "object" && !seenObjs.has(sub)) {
          if (typeof sub.setText === "function") recordFn("setText", sub, sub.setText);
          if (typeof sub.insertText === "function") recordFn("insertText", sub, sub.insertText);
        }
      }
      if (obj.editorRef && typeof obj.editorRef === "object" && obj.editorRef.current) {
        const cur = obj.editorRef.current;
        if (typeof cur.setText === "function") recordFn("setText", cur, cur.setText);
        if (typeof cur.insertText === "function") recordFn("insertText", cur, cur.insertText);
      }
    } catch {}
  };

  // 仅从编辑器自身节点探测，避免越界爬入无关祖先组件
  const rootNode = editor.wrappedJSObject || editor;
  let keys = [];
  try {
    keys = Object.keys(rootNode);
  } catch {
    return candidates;
  }

  for (const k of keys) {
    if (k.startsWith("__reactProps$")) {
      try {
        inspectObject(rootNode[k]);
      } catch {}
    }
  }

  for (const k of keys) {
    if (k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")) {
      try {
        let fiber = rootNode[k];
        for (let hop = 0; fiber && hop < MAX_FIBER_HOPS; hop++) {
          inspectObject(fiber.memoizedProps);
          inspectObject(fiber.pendingProps);
          // 跳过原生 DOM 节点本身，只检查类组件/控制器 stateNode
          if (fiber.stateNode && !isElement(fiber.stateNode)) {
            inspectObject(fiber.stateNode);
          }
          fiber = fiber.return || null;
        }
      } catch {}
    }
  }

  // 严格按可靠性排序：setText > insertText
  const rank = { setText: 1, insertText: 2 };
  candidates.sort((a, b) => (rank[a.kind] || 9) - (rank[b.kind] || 9));
  return candidates;
}

/**
 * Tier 1 (priority 10: `react-fiber-setText`)：
 * 探测编辑器自身 `__reactProps$` 及 <= 4 跳 Fiber 内的显式 `setText` / `insertText`，验证落字与发送按钮可用后点击发送。
 * 若候选写入后未解锁发送按钮，先回滚未同步 DOM 再继续降级到 Tier 2。
 */
export async function sendViaReactFiber(text, sendCtx = {}) {
  const signal = sendCtx.signal || null;
  if (signal?.aborted) return false;
  const doc = resolveDoc(sendCtx.doc);
  const editor = findProChatEditor(doc);
  if (!isEditorReady(editor)) return false;

  const candidates = collectFiberCandidates(editor);
  if (!candidates.length) return false;

  const frameWaitMs = Number.isFinite(Number(sendCtx.frameWaitMs)) ? Number(sendCtx.frameWaitMs) : 32;

  for (const cand of candidates) {
    if (signal?.aborted) return false;
    const beforePlain = readEditorPlainText(editor);
    const beforeRich = readEditorRichText(editor);
    try {
      if (cand.kind === "insertText") {
        if (typeof cand.target?.clear === "function") {
          cand.target.clear();
        } else {
          clearEditorCleanly(editor, doc);
        }
      }
      cand.fn.call(cand.target, text);
    } catch {
      if (readEditorPlainText(editor) !== beforePlain || readEditorRichText(editor) !== beforeRich) {
        rollbackUnsyncedEditorMutation(editor, doc);
      }
      continue;
    }

    await Promise.resolve();
    await waitFrameOrTick(signal, frameWaitMs);
    if (signal?.aborted) {
      if (readEditorPlainText(editor) !== beforePlain || readEditorRichText(editor) !== beforeRich) {
        rollbackUnsyncedEditorMutation(editor, doc);
      }
      return false;
    }

    if (!hasEditorSettled(editor, text)) {
      if (readEditorPlainText(editor) !== beforePlain || readEditorRichText(editor) !== beforeRich) {
        rollbackUnsyncedEditorMutation(editor, doc);
      }
      continue;
    }

    let sendBtn = findSendButton(doc);
    if (isSendButtonDisabled(sendBtn)) {
      await waitFrameOrTick(signal, Math.max(frameWaitMs, 48));
      if (signal?.aborted) {
        rollbackUnsyncedEditorMutation(editor, doc);
        return false;
      }
      sendBtn = findSendButton(doc);
    }
    if (isSendButtonDisabled(sendBtn)) {
      rollbackUnsyncedEditorMutation(editor, doc);
      continue;
    }

    markSelfSend();
    dispatchRealSendClick(sendBtn);
    // 严禁在点击发送按钮后补发 Enter keydown（防止重复发送）
    return true;
  }

  return false;
}

/**
 * Tier 2 (priority 20: `slate-clipboard-paste`)：
 * - 在抖音 ByteDance EditorKit（`.editor-kit-container` / `.ace-line`）上规避不同步的合成 `ClipboardEvent("paste")`，
 *   直接通过 `execCommand("selectAll") + execCommand("insertText")` 同步内部模型；
 * - 在标准 Slate 编辑器上清空后派发 `ClipboardEvent("paste", { clipboardData })`（支持 `[微笑]` 等表情短码）；
 * - 等待微任务/RAF 校验文本落定且发送按钮确实解除禁用后，使用真实 `MouseEvent("click")` 点击发送按钮；
 * - 若模型拒绝同步（未落字或按钮仍禁用），立即干净回滚/清空未同步 DOM 残留后再返回 `false` 降级至 Tier 3。
 */
export async function sendViaSlatePaste(text, sendCtx = {}) {
  const signal = sendCtx.signal || null;
  if (signal?.aborted) return false;
  const doc = resolveDoc(sendCtx.doc);
  const editor = findProChatEditor(doc);
  if (!isEditorReady(editor)) return false;

  const d = editor.ownerDocument || doc;
  const frameWaitMs = Number.isFinite(Number(sendCtx.frameWaitMs)) ? Number(sendCtx.frameWaitMs) : 32;

  if (!focusEditorReliably(editor, d)) return false;

  const payload = String(text ?? "");

  if (isByteDanceEditorKit(editor)) {
    // ByteDance EditorKit 不接受无选区映射的合成 ClipboardEvent("paste")；
    // 若无法走受控 execCommand("insertText")，零污染直接返回 false 交由后续 Tier 接管。
    if (!d || typeof d.execCommand !== "function") {
      return false;
    }
    try {
      d.execCommand("selectAll", false);
      const inserted = d.execCommand("insertText", false, payload);
      if (inserted === false) {
        rollbackUnsyncedEditorMutation(editor, d);
        return false;
      }
    } catch {
      clearPageSelection(editor);
      rollbackUnsyncedEditorMutation(editor, d);
      return false;
    }
  } else {
    clearEditorCleanly(editor, d);
    await Promise.resolve();
    if (signal?.aborted) return false;

    const pasteEvt = createSyntheticPasteEvent(payload);
    try {
      editor.dispatchEvent(pasteEvt);
    } catch {
      rollbackUnsyncedEditorMutation(editor, d);
      return false;
    }
  }

  await Promise.resolve();
  await waitFrameOrTick(signal, frameWaitMs);
  if (signal?.aborted) {
    rollbackUnsyncedEditorMutation(editor, d);
    return false;
  }

  if (!hasEditorSettled(editor, payload)) {
    await waitFrameOrTick(signal, Math.max(frameWaitMs, 48));
    if (signal?.aborted) {
      rollbackUnsyncedEditorMutation(editor, d);
      return false;
    }
    if (!hasEditorSettled(editor, payload)) {
      rollbackUnsyncedEditorMutation(editor, d);
      return false;
    }
  }

  let sendBtn = findSendButton(d);
  if (isSendButtonDisabled(sendBtn)) {
    await waitFrameOrTick(signal, Math.max(frameWaitMs, 48));
    if (signal?.aborted) {
      rollbackUnsyncedEditorMutation(editor, d);
      return false;
    }
    sendBtn = findSendButton(d);
  }
  if (isSendButtonDisabled(sendBtn)) {
    // 编辑器模型未同步（发送按钮仍禁用）：降级前必须回滚清空未同步 DOM，防止污染 Tier 3 与后续输入
    rollbackUnsyncedEditorMutation(editor, d);
    return false;
  }

  markSelfSend();
  dispatchRealSendClick(sendBtn);
  // 严禁在点击发送按钮后补发 Enter keydown（防止重复发送）
  return true;
}

/**
 * 向 `ctx.chatSender` 注册 Tier 1 (priority 10) 与 Tier 2 (priority 20) 发送通道。
 */
export function registerProSenderTiers(sender, signal = null) {
  if (!sender || typeof sender.registerSenderTier !== "function") {
    return () => {};
  }

  const unsubs = [
    sender.registerSenderTier(10, "react-fiber-setText", (text, sctx) =>
      sendViaReactFiber(text, { ...sctx, signal })
    ),
    sender.registerSenderTier(20, "slate-clipboard-paste", (text, sctx) =>
      sendViaSlatePaste(text, { ...sctx, signal })
    ),
  ];

  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    while (unsubs.length) {
      try {
        unsubs.pop()();
      } catch {}
    }
    signal?.removeEventListener?.("abort", dispose);
  };

  signal?.addEventListener?.("abort", dispose, { once: true });
  return dispose;
}
