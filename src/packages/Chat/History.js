import { storage } from "../../core/storage.js";
import { chatSender } from "../../core/chatSender.js";
import { isElement } from "../../core/player.js";
import { nextHistoryIndex } from "../../lib/history.js";
import { CHAT_EDITOR, findChatInput, setEditorText } from "./send.js";
import { getChatHistory, isSelfSendRecent, recordSent } from "./historyStore.js";

/**
 * 输入框上下键调取「我发送过的弹幕」（F040，上限支持 200 条，分片键 `dyex:history`）：
 * - 修复 BUG-3：评论区折叠/展开重建或 SPA 切房后自动重绑 MutationObserver（容器监听 + 焦点自检 + 周期巡检），
 *   绝不再永久失联，且通过 `AbortSignal` 彻底杜绝重复绑定与泄漏；
 * - 修复折叠/卸载误记草稿：仅在编辑框仍挂载于文档（`isConnected === true`）且由非空变为空时才记为已发送；
 * - 向 `ctx.chatSender.registerHistoryRecorder(...)` 注册手动发送记录器（配合 BUG-7）。
 */

const ZERO_WIDTH = String.fromCharCode(0x200b);
export const INPUT_BOX = ".webcast-chatroom___input-container";
const USER_EDIT_MS = 300;
const WRITE_DEBOUNCE_MS = 50;
const REPEAT_MIN_MS = 150;
const REATTACH_POLL_MS = 1500;

function readEditorText(el) {
  if (!el) return "";
  const raw = typeof el.innerText === "string" ? el.innerText : el.textContent || "";
  return raw.split(ZERO_WIDTH).join("").replace(/\s+/g, " ").trim();
}

/**
 * 创建可独立实例化与单测的发送历史控制器（无顶层 DOM 依赖，纯 Node 可测 BUG-3 重绑逻辑）。
 */
export function createChatHistoryController({
  doc = typeof document !== "undefined" ? document : null,
  signal = null,
  chatObserver = null,
  getHistory = () => getChatHistory(),
  isKeysEnabled = () => !!storage.getSettings().chatHistoryKeys,
  recordSentFn = (text) => recordSent(text),
  isSelfSendRecentFn = () => isSelfSendRecent(),
  findInputFn = (d) => findChatInput(d),
  setEditorTextFn = (el, text) => setEditorText(el, text),
  MutationObserverCtor = typeof MutationObserver === "function" ? MutationObserver : null,
  setIntervalFn = (fn, ms) => setInterval(fn, ms),
  clearIntervalFn = (id) => clearInterval(id),
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn = (id) => clearTimeout(id),
  now = () => Date.now(),
} = {}) {
  let browseIndex = null;
  let applied = null;
  let tracked = "";
  let trackedEl = null;
  let userDeletedAt = 0;
  let writeTimer = null;
  let lastStepAt = 0;

  let observedBox = null;
  let boxObserver = null;
  let observedBoxParent = null;
  let parentObserver = null;
  let unsubListChange = null;
  let pollTimer = null;
  let attachCount = 0;
  let disposed = false;

  const isDead = () => disposed || !!signal?.aborted;

  function resetBrowse() {
    browseIndex = null;
    applied = null;
  }

  function clearWriteTimer() {
    if (writeTimer !== null && writeTimer !== undefined) {
      clearTimeoutFn(writeTimer);
      writeTimer = null;
    }
  }

  function flushWrite(el) {
    writeTimer = null;
    if (isDead() || !el || !el.isConnected) {
      resetBrowse();
      return;
    }
    if (browseIndex === null) {
      const current = readEditorText(el);
      if (current === "" || current === applied) setEditorTextFn(el, "");
      applied = null;
      return;
    }
    const list = getHistory();
    const target = list[browseIndex];
    const current = readEditorText(el);
    if (target === undefined || (current !== "" && current !== applied)) {
      resetBrowse();
      return;
    }
    setEditorTextFn(el, target);
    applied = target;
  }

  function scheduleWrite(el) {
    clearWriteTimer();
    writeTimer = setTimeoutFn(() => flushWrite(el), WRITE_DEBOUNCE_MS);
  }

  /**
   * 跟踪编辑框正文由「非空 → 空」翻转（手动发送后页面自动清空）。
   * 关键防护：若编辑框已从文档卸载（如全屏折叠评论区或 SPA 切房），仅重置跟踪态，绝不误将未发送草稿记入历史。
   */
  function trackText() {
    if (isDead()) return;
    const el = findInputFn(doc);
    if (!el || !el.isConnected) {
      tracked = "";
      trackedEl = null;
      return;
    }
    if (trackedEl && trackedEl !== el) {
      // 编辑框 DOM 节点已换新（重建/切房），直接同步基线文本，避免跨节点误判清空
      trackedEl = el;
      tracked = readEditorText(el);
      resetBrowse();
      return;
    }
    trackedEl = el;
    const current = readEditorText(el);
    if (current === tracked) return;
    const prev = tracked;
    tracked = current;
    if (!prev || current) return;
    if (isSelfSendRecentFn()) return;
    if (now() - userDeletedAt < USER_EDIT_MS) return;
    recordSentFn(prev);
  }

  /**
   * BUG-3 修复：检测输入容器是否被重建或替换，发现失联即断开旧观察者并立即重绑。
   * 仅观察 `box.parentElement` 的直接子节点变化（`subtree: false`），绝不再对 `.webcast-chatroom` 开启 `subtree: true`
   * 避免每条公屏新消息都触发 `ensureAttached()`。
   */
  function syncParentObserver(box) {
    const parent = box && isElement(box.parentElement) && box.parentElement !== box ? box.parentElement : null;
    if (parent === observedBoxParent && (!observedBoxParent || observedBoxParent.isConnected !== false)) {
      return;
    }
    parentObserver?.disconnect();
    parentObserver = null;
    observedBoxParent = parent && parent.isConnected !== false ? parent : null;
    if (observedBoxParent && MutationObserverCtor) {
      try {
        parentObserver = new MutationObserverCtor(() => {
          if (!isDead()) ensureAttached();
        });
        parentObserver.observe(observedBoxParent, { childList: true, subtree: false });
      } catch {}
    }
  }

  function ensureAttached() {
    if (isDead() || !doc || typeof doc.querySelector !== "function") return false;

    // 维护 INPUT_BOX（或直接 CHAT_EDITOR）正文变化观察者
    const box = doc.querySelector(INPUT_BOX) || findInputFn(doc);
    if (box && box === observedBox && box.isConnected !== false) {
      syncParentObserver(box);
      return true;
    }

    boxObserver?.disconnect();
    boxObserver = null;
    observedBox = null;

    if (!box || box.isConnected === false) {
      syncParentObserver(null);
      tracked = "";
      trackedEl = null;
      return false;
    }

    observedBox = box;
    syncParentObserver(box);
    const currentInput = findInputFn(doc);
    trackedEl = currentInput && currentInput.isConnected !== false ? currentInput : null;
    tracked = trackedEl ? readEditorText(trackedEl) : "";
    resetBrowse();

    if (MutationObserverCtor) {
      try {
        boxObserver = new MutationObserverCtor(() => trackText());
        boxObserver.observe(box, {
          childList: true,
          subtree: true,
          characterData: true,
        });
        attachCount += 1;
      } catch {}
    }

    return true;
  }

  function onFocusIn(e) {
    if (isDead()) return;
    const target = e?.target;
    const el =
      isElement(target) && typeof target.closest === "function"
        ? target.closest(CHAT_EDITOR)
        : null;
    if (el) ensureAttached();
  }

  function onKeyDown(e) {
    if (isDead()) return;
    if (e.isComposing || e.keyCode === 229) return;
    const target = e.target;
    const el =
      isElement(target) && typeof target.closest === "function"
        ? target.closest(CHAT_EDITOR)
        : null;
    if (!el) return;

    // 按键落入编辑框时立即校验一次绑定，确保折叠展开后首条手动发送必被捕获
    ensureAttached();

    if (
      e.key === "Backspace" ||
      e.key === "Delete" ||
      ((e.ctrlKey || e.metaKey) && String(e.key).toLowerCase() === "x")
    ) {
      userDeletedAt = now();
    }

    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
    if (!isKeysEnabled()) return;
    const list = getHistory();
    if (!list.length) return;

    const dir = e.key === "ArrowUp" ? -1 : 1;
    const text = readEditorText(el);
    const writing = writeTimer !== null;
    const browsing = browseIndex !== null && (text === applied || (writing && text === ""));
    if (dir < 0) {
      if (!browsing && text !== "") return;
    } else if (!browsing) {
      return;
    }

    e.preventDefault();
    e.stopPropagation();
    const ts = now();
    if (e.repeat && ts - lastStepAt < REPEAT_MIN_MS) return;
    lastStepAt = ts;
    if (!browsing) resetBrowse();
    browseIndex = nextHistoryIndex(browseIndex, list.length, dir);
    scheduleWrite(el);
  }

  function start() {
    if (isDead()) return;
    if (doc && typeof doc.addEventListener === "function") {
      doc.addEventListener("keydown", onKeyDown, true);
      doc.addEventListener("focusin", onFocusIn, true);
    }
    ensureAttached();
    if (chatObserver && typeof chatObserver.onListChange === "function") {
      unsubListChange = chatObserver.onListChange(() => {
        if (!isDead()) ensureAttached();
      }, { signal });
    } else {
      pollTimer = setIntervalFn(ensureAttached, REATTACH_POLL_MS);
    }
    signal?.addEventListener?.("abort", dispose, { once: true });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    clearWriteTimer();
    unsubListChange?.();
    unsubListChange = null;
    if (pollTimer !== null && pollTimer !== undefined) {
      clearIntervalFn(pollTimer);
      pollTimer = null;
    }
    boxObserver?.disconnect();
    boxObserver = null;
    observedBox = null;
    parentObserver?.disconnect();
    parentObserver = null;
    observedBoxParent = null;
    if (doc && typeof doc.removeEventListener === "function") {
      doc.removeEventListener("keydown", onKeyDown, true);
      doc.removeEventListener("focusin", onFocusIn, true);
    }
    resetBrowse();
    tracked = "";
    trackedEl = null;
  }

  return {
    start,
    dispose,
    ensureAttached,
    trackText,
    onKeyDown,
    getObservedBox: () => observedBox,
    getAttachCount: () => attachCount,
  };
}

/** 挂载发送历史模块（`chat-history`） */
export function mountChatHistory(ctx = {}) {
  const store = ctx.storage || storage;
  const sender = ctx.chatSender || chatSender;
  const signal = ctx.signal || null;

  const ctrl = createChatHistoryController({
    signal,
    chatObserver: ctx.chatObserver || null,
    getHistory: () => getChatHistory(store),
    isKeysEnabled: () => !!store.getSettings().chatHistoryKeys,
    recordSentFn: (text) => recordSent(text, store),
    isSelfSendRecentFn: () => isSelfSendRecent(),
    setIntervalFn:
      typeof ctx.setInterval === "function" ? ctx.setInterval : (fn, ms) => setInterval(fn, ms),
    clearIntervalFn: (id) => clearInterval(id),
    setTimeoutFn:
      typeof ctx.setTimeout === "function" ? ctx.setTimeout : (fn, ms) => setTimeout(fn, ms),
    clearTimeoutFn: (id) => clearTimeout(id),
  });

  ctrl.start();

  // 向统一发送管线注册手动历史记录器（仅当 sendChat 显式传 record: true 时调用）
  const unregRecorder = sender.registerHistoryRecorder((text) => recordSent(text, store));

  let cleaned = false;
  const dispose = () => {
    if (cleaned) return;
    cleaned = true;
    unregRecorder?.();
    ctrl.dispose();
  };

  ctx.onCleanup?.(dispose);
  return dispose;
}

/** 向后兼容入口 */
export function initChatHistory(ctx) {
  return mountChatHistory(ctx);
}
