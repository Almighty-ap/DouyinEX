import { isElement } from "../../core/player.js";
import { applyDanmakuTail, shouldApplyTail } from "../../lib/chatTail.js";
import {
  findProChatEditor,
  isSendButtonDisabled,
  readEditorRichText,
} from "../ChatSendPro/tiers.js";

/**
 * F041 弹幕小尾巴发送前钩子与手动输入框拦截器（纯 Node 可测）：
 * - 注册 `chatSender.registerBeforeSendHook(50, "danmaku-tail", ...)`；
 * - 可选监听手动聊天框 `Enter` 键与发送按钮点击（捕获阶段）；
 * - 严格 IME 豁免：`e.isComposing === true` / `e.keyCode === 229` / `compositionstart..end` 期间绝不干预；
 * - 仅拦截真实用户输入（`e.isTrusted !== false`），重入锁防止二次触发。
 */

const CHAT_EDITOR_MATCH_SEL =
  '.webcast-chatroom___input-container [contenteditable="true"], .webcast-chatroom___input-container .editor-kit-container, .webcast-chatroom .editor-kit-container';
const SEND_BTN_MATCH_SEL = ".webcast-chatroom___send-btn";

function resolveDoc(overrideDoc) {
  if (overrideDoc) return overrideDoc;
  return typeof document !== "undefined" ? document : null;
}

/** 创建可独立单测的手动输入框小尾巴拦截器 */
export function createManualTailInterceptor({
  doc = resolveDoc(),
  signal = null,
  getSettings = () => ({}),
  chatSender = null,
  onError = () => {},
} = {}) {
  let composing = false;
  let reentrant = false;
  let disposed = false;

  const isDead = () => disposed || !!signal?.aborted;

  async function dispatchTailedSend(tailedText) {
    if (!chatSender || typeof chatSender.sendChat !== "function") return false;
    reentrant = true;
    try {
      const ok = await chatSender.sendChat(tailedText, {
        record: true,
        source: "manual",
        automated: false,
        allowExpand: false,
        respectDraft: false,
      });
      if (!ok) {
        onError("小尾巴发送失败，请确认已登录且聊天输入框可用");
      }
      return ok;
    } catch {
      onError("小尾巴发送失败，请重试");
      return false;
    } finally {
      reentrant = false;
    }
  }

  function tryIntercept(editor, e) {
    const s = getSettings() || {};
    const hookCtx = { source: "manual", automated: false };
    if (!shouldApplyTail(s, hookCtx)) return false;

    const rawText = readEditorRichText(editor);
    if (!rawText) return false;

    const tailed = applyDanmakuTail(rawText, s, hookCtx);
    if (!tailed || tailed === rawText) return false;

    e.preventDefault?.();
    e.stopPropagation?.();
    e.stopImmediatePropagation?.();

    dispatchTailedSend(tailed);
    return true;
  }

  function onCompositionStart() {
    composing = true;
  }

  function onCompositionEnd() {
    composing = false;
  }

  function onKeyDown(e) {
    if (!e || isDead() || reentrant) return;
    // 严格 IME 豁免：中文/日文等输入法组字期间绝不干预 Enter
    if (e.isComposing === true || e.keyCode === 229 || composing) return;
    if (e.isTrusted === false) return;
    if (e.key !== "Enter" || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey) return;

    const target = e.target;
    const editor =
      isElement(target) && typeof target.closest === "function"
        ? target.closest(CHAT_EDITOR_MATCH_SEL)
        : null;
    if (!editor) return;

    tryIntercept(editor, e);
  }

  function onClick(e) {
    if (!e || isDead() || reentrant || composing) return;
    // 仅拦截用户真实点击，绝不拦截脚本 Tier 1/2/3 派发的合成 MouseEvent
    if (e.isTrusted === false) return;

    const target = e.target;
    const btn =
      isElement(target) && typeof target.closest === "function"
        ? target.closest(SEND_BTN_MATCH_SEL)
        : null;
    if (!btn || isSendButtonDisabled(btn)) return;

    const editor = findProChatEditor(doc);
    if (!editor) return;

    tryIntercept(editor, e);
  }

  function start() {
    if (isDead() || !doc || typeof doc.addEventListener !== "function") return;
    doc.addEventListener("compositionstart", onCompositionStart, true);
    doc.addEventListener("compositionend", onCompositionEnd, true);
    doc.addEventListener("keydown", onKeyDown, true);
    doc.addEventListener("click", onClick, true);
    signal?.addEventListener?.("abort", dispose, { once: true });
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    composing = false;
    reentrant = false;
    if (doc && typeof doc.removeEventListener === "function") {
      doc.removeEventListener("compositionstart", onCompositionStart, true);
      doc.removeEventListener("compositionend", onCompositionEnd, true);
      doc.removeEventListener("keydown", onKeyDown, true);
      doc.removeEventListener("click", onClick, true);
    }
    signal?.removeEventListener?.("abort", dispose);
  }

  return {
    start,
    dispose,
    onKeyDown,
    onClick,
    onCompositionStart,
    onCompositionEnd,
    isComposing: () => composing,
  };
}

/** 挂载 F041 弹幕小尾巴：注册 beforeSendHook + 手动输入拦截器 */
export function mountDanmakuTail(ctx = {}) {
  const sender = ctx.chatSender;
  const getSettings = () =>
    typeof ctx.getSettings === "function"
      ? ctx.getSettings()
      : ctx.storage?.getSettings?.() || {};

  const unregHook =
    sender && typeof sender.registerBeforeSendHook === "function"
      ? sender.registerBeforeSendHook(50, "danmaku-tail", (text, hookCtx) =>
          applyDanmakuTail(text, getSettings(), hookCtx)
        )
      : () => {};

  const interceptor = createManualTailInterceptor({
    doc: resolveDoc(ctx.doc),
    signal: ctx.signal || null,
    getSettings,
    chatSender: sender,
    onError: (msg) => {
      if (ctx.eventBus?.listenerCount?.("ui:toast") > 0) {
        ctx.eventBus.emit("ui:toast", { message: msg, msg, text: msg, type: "error" });
      }
    },
  });
  interceptor.start();

  let cleaned = false;
  const dispose = () => {
    if (cleaned) return;
    cleaned = true;
    try {
      unregHook?.();
    } catch {}
    interceptor.dispose();
  };

  ctx.onCleanup?.(dispose);
  return dispose;
}
