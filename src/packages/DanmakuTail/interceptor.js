import { isElement } from "../../core/player.js";
import { applyDanmakuTail, shouldApplyTail } from "../../lib/chatTail.js";
import {
  findProChatEditor,
  isSendButtonDisabled,
  readEditorRichText,
} from "../ChatSendPro/tiers.js";
import { setEditorText } from "../Chat/send.js";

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

const BYPASS_NATIVE_TTL_MS = 15000;

/** 创建可独立单测的手动输入框小尾巴拦截器 */
export function createManualTailInterceptor({
  doc = resolveDoc(),
  signal = null,
  getSettings = () => ({}),
  chatSender = null,
  onError = () => {},
  now = () => Date.now(),
} = {}) {
  let composing = false;
  let reentrant = false;
  let disposed = false;
  let bypassNextNative = null; // { text, expiresAt }

  const isDead = () => disposed || !!signal?.aborted;

  function restoreRawDraft(editor, rawText, tailedText) {
    if (isDead() || !rawText) return false;
    const target = editor && editor.isConnected !== false ? editor : findProChatEditor(doc);
    if (!target) return false;
    const current = readEditorRichText(target);
    if (current === rawText) return true;
    // 仅当输入框停留在小尾巴文本或已被回滚清空时恢复原稿，绝不覆盖用户新输入的草稿
    if (current !== "" && current !== tailedText) return false;
    return setEditorText(target, rawText, doc);
  }

  async function dispatchTailedSend(tailedText, rawText, editor) {
    if (!chatSender || typeof chatSender.sendChat !== "function") return false;
    reentrant = true;
    try {
      const ok = await chatSender.sendChat(tailedText, {
        record: true,
        source: "manual",
        automated: false,
        allowExpand: false,
        respectDraft: false,
        meta: { skipTail: true },
      });
      if (!ok) {
        restoreRawDraft(editor, rawText, tailedText);
        bypassNextNative = { text: rawText, expiresAt: now() + BYPASS_NATIVE_TTL_MS };
        onError("小尾巴发送失败，再按回车将原样发送");
      } else {
        bypassNextNative = null;
      }
      return ok;
    } catch {
      restoreRawDraft(editor, rawText, tailedText);
      bypassNextNative = { text: rawText, expiresAt: now() + BYPASS_NATIVE_TTL_MS };
      onError("小尾巴发送失败，再按回车将原样发送");
      return false;
    } finally {
      reentrant = false;
    }
  }

  function tryIntercept(editor, e) {
    if (!chatSender || typeof chatSender.sendChat !== "function") return false;
    if (
      typeof chatSender.getSenderTiers === "function" &&
      chatSender.getSenderTiers().length === 0
    ) {
      return false;
    }

    const s = getSettings() || {};
    const hookCtx = { source: "manual", automated: false };
    if (!shouldApplyTail(s, hookCtx)) return false;

    const rawText = readEditorRichText(editor);
    if (!rawText) return false;

    // 一次性失败放行：若上一次小尾巴发送失败且正文未变，放行本次 Enter/点击走抖音原生发送
    if (bypassNextNative) {
      const bp = bypassNextNative;
      bypassNextNative = null;
      if (now() <= bp.expiresAt && bp.text === rawText) {
        return false;
      }
    }

    const tailed = applyDanmakuTail(rawText, s, hookCtx);
    if (!tailed || tailed === rawText) return false;

    e.preventDefault?.();
    e.stopPropagation?.();
    e.stopImmediatePropagation?.();

    dispatchTailedSend(tailed, rawText, editor);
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
    bypassNextNative = null;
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
