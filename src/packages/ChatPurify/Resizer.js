/**
 * Issue #4 右侧聊天栏左边缘拖拽调宽手柄（单实例 Open Shadow DOM，零侵入 React DOM）：
 * - 贴合 `#chatroom` 左边缘（`left - 5px`，宽 10px），常态透明不打扰观播；
 * - 鼠标悬停显示垂直高亮指示线 + 跟随指尖 Y 坐标的圆角抓手，光标切为 `ew-resize / col-resize`；
 * - 按住左键左右连续拖拽（1px 精度、不吸附档位），rAF 按帧预览，松手一次性写入 `chatWidth`；
 * - 拖拽期间启用全屏透明遮罩 + 临时防选区样式 + 一次性防穿透 click 拦截，彻底杜绝选中文字与误触播放器/聊天区；
 * - 完整处理 `setPointerCapture` / `lostpointercapture`、`Escape` / `pointercancel` / `window.blur` 取消回滚、
 *   聊天室折叠/展开隐藏与恢复、原生全屏 Top Layer 迁移、窗口缩放与 SPA 切房零残留清理。
 */

import * as coreStyles from "../../core/styles.js";
import { isElement } from "../../core/player.js";
import {
  CHAT_WIDTH_MIN,
  CHAT_WIDTH_MAX,
  CHAT_RESIZER_HANDLE_WIDTH,
  computeChatWidthDragBounds,
  computeDraggedChatWidth,
  computeResizerHandleRect,
} from "../../lib/chatFilterPro.js";

export const RESIZER_HOST_ID = "dyex-chat-resizer-host";
export const RESIZER_STYLE_ID = "dyex-chat-resizer-style";
export const DRAG_GUARD_STYLE_ID = "dyex-chat-resizer-drag-guard";

const DRAG_THRESHOLD_PX = 2;
const CLICK_SUPPRESS_MS = 120;
const ANCHOR_POLL_MS = 800;

export const DRAG_GUARD_CSS = `/* Issue #4: 拖拽调节聊天栏宽度期间临时禁止文字选中、锁定双向缩放光标并关闭容器宽度缓动实现跟手响应 */
html,
body,
#ContainerBackgroundLayout,
#LeftBackgroundLayout,
#RightBackgroundLayout,
#chatroom,
#chatroom * {
  user-select: none !important;
  -webkit-user-select: none !important;
  cursor: ew-resize !important;
  cursor: col-resize !important;
}

#LeftBackgroundLayout,
#RightBackgroundLayout,
#chatroom {
  transition: none !important;
}`;

export const RESIZER_SHADOW_CSS = `/* DouyinEX — Chat Sidebar Left-Edge Drag Resizer (Open Shadow DOM) */
:host {
  all: initial !important;
  position: fixed !important;
  top: 0 !important;
  left: 0 !important;
  width: 0 !important;
  height: 0 !important;
  overflow: visible !important;
  z-index: 2147482850 !important;
  pointer-events: none !important;
  color-scheme: dark;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
    "Hiragino Sans GB", "Microsoft YaHei", sans-serif !important;
}

.dyex-resizer-root,
.dyex-resizer-root *,
.dyex-resizer-root *::before,
.dyex-resizer-root *::after {
  box-sizing: border-box;
}

.dyex-resizer-backdrop {
  position: fixed;
  inset: 0;
  background: transparent;
  pointer-events: none;
  cursor: ew-resize;
  cursor: col-resize;
  user-select: none;
  -webkit-user-select: none;
  touch-action: none;
}

.dyex-resizer-root.is-dragging .dyex-resizer-backdrop {
  pointer-events: auto;
}

.dyex-resizer-hit {
  position: fixed;
  top: 0;
  left: 0;
  width: ${CHAT_RESIZER_HANDLE_WIDTH}px;
  height: 0;
  background: transparent;
  pointer-events: auto;
  cursor: ew-resize;
  cursor: col-resize;
  user-select: none;
  -webkit-user-select: none;
  touch-action: none;
}

.dyex-resizer-hit.is-hidden {
  display: none !important;
  pointer-events: none !important;
}

.dyex-resizer-line {
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  width: 2px;
  transform: translateX(-50%);
  background: rgba(254, 44, 85, 0.78);
  box-shadow: 0 0 8px rgba(254, 44, 85, 0.36);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.14s ease, width 0.12s ease, background 0.12s ease;
}

.dyex-resizer-hit:hover .dyex-resizer-line,
.dyex-resizer-hit.is-hover .dyex-resizer-line {
  opacity: 1;
}

.dyex-resizer-root.is-dragging .dyex-resizer-line {
  opacity: 1;
  width: 3px;
  background: #fe2c55;
  box-shadow: 0 0 12px rgba(254, 44, 85, 0.55);
}

.dyex-resizer-grip {
  position: absolute;
  left: 50%;
  top: 50%;
  width: 5px;
  height: 44px;
  border-radius: 999px;
  transform: translate(-50%, -50%);
  background: rgba(255, 255, 255, 0.94);
  border: 1px solid rgba(254, 44, 85, 0.88);
  box-shadow: 0 2px 10px rgba(0, 0, 0, 0.48), 0 0 0 1px rgba(254, 44, 85, 0.35);
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.14s ease, transform 0.12s ease, background 0.12s ease;
}

.dyex-resizer-hit:hover .dyex-resizer-grip,
.dyex-resizer-hit.is-hover .dyex-resizer-grip {
  opacity: 1;
}

.dyex-resizer-root.is-dragging .dyex-resizer-grip {
  opacity: 1;
  background: #ffffff;
  transform: translate(-50%, -50%) scaleY(1.12);
  box-shadow: 0 3px 14px rgba(254, 44, 85, 0.5), 0 0 0 1.5px #fe2c55;
}

.dyex-resizer-tip {
  position: absolute;
  right: calc(100% + 10px);
  top: 50%;
  transform: translateY(-50%);
  padding: 4px 9px;
  border-radius: 999px;
  background: rgba(18, 18, 24, 0.92);
  border: 1px solid rgba(254, 44, 85, 0.52);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.48);
  color: #f9fafb;
  font-size: 12px;
  font-weight: 600;
  font-variant-numeric: tabular-nums;
  line-height: 1.25;
  white-space: nowrap;
  pointer-events: none;
  opacity: 0;
  visibility: hidden;
  transition: opacity 0.1s ease, visibility 0.1s ease;
}

.dyex-resizer-root.is-dragging .dyex-resizer-tip {
  opacity: 1;
  visibility: visible;
}
`;

function getTargetMountParent(doc) {
  if (!doc) return null;
  const fsEl = doc.fullscreenElement || doc.webkitFullscreenElement || null;
  if (fsEl && isElement(fsEl) && fsEl.tagName !== "VIDEO" && fsEl.tagName !== "IFRAME") {
    return fsEl;
  }
  return doc.body || doc.documentElement || null;
}

function isNodeFolded(doc, chatroomEl) {
  if (doc?.querySelector?.('.chat_room_fold, [class*="chat_room_fold"]')) return true;
  if (!isElement(chatroomEl)) return true;
  const inlineStyle = String(chatroomEl.getAttribute?.("style") || "");
  if (/display\s*:\s*none/i.test(inlineStyle)) return true;
  if (typeof chatroomEl.getBoundingClientRect === "function") {
    const r = chatroomEl.getBoundingClientRect();
    if (!r || r.width < 20 || r.height < 60) return true;
  }
  return false;
}

function parsePx(raw, fallback = 0) {
  const n = Number.parseFloat(String(raw ?? ""));
  return Number.isFinite(n) ? n : fallback;
}

function readLiveDragBounds(doc, win) {
  const viewportWidth =
    win?.innerWidth || doc?.documentElement?.clientWidth || 1920;
  const containerEl = doc?.getElementById?.("ContainerBackgroundLayout") || null;
  const leftEl = doc?.getElementById?.("LeftBackgroundLayout") || null;
  const rightEl = doc?.getElementById?.("RightBackgroundLayout") || null;

  const containerWidth =
    isElement(containerEl) && typeof containerEl.getBoundingClientRect === "function"
      ? containerEl.getBoundingClientRect().width
      : 0;

  let leftMinWidth = 736;
  let gapWidth = 0;
  let sideAreaWidth = 0;
  const getCS = win?.getComputedStyle || (typeof getComputedStyle === "function" ? getComputedStyle : null);

  if (getCS) {
    if (isElement(leftEl)) {
      try {
        const cs = getCS(leftEl);
        const parsedMin = parsePx(cs?.minWidth, 0);
        if (parsedMin > 0) leftMinWidth = parsedMin;
        gapWidth = parsePx(cs?.marginRight, 0);
      } catch {}
    }
    if (isElement(rightEl)) {
      try {
        const cs = getCS(rightEl);
        sideAreaWidth = parsePx(cs?.getPropertyValue?.("--layout-side-area-width"), 0);
      } catch {}
    }
  }

  return computeChatWidthDragBounds({
    viewportWidth,
    containerWidth,
    leftMinWidth,
    gapWidth,
    sideAreaWidth,
    minWidth: CHAT_WIDTH_MIN,
    maxWidth: CHAT_WIDTH_MAX,
  });
}

function formatDragTip(width, clamped) {
  if (clamped === "min") return `${width}px · 最小`;
  if (clamped === "max") return `${width}px · 最大`;
  return `${width}px`;
}

/**
 * 挂载右侧聊天栏左边缘连续拖拽调宽手柄。
 * 若运行环境缺少完整 DOM/Shadow DOM（如轻量单测夹具），静默返回空控制器，保证零报错。
 */
export function mountChatResizer({
  doc = typeof document !== "undefined" ? document : null,
  win = null,
  styles = coreStyles,
  signal = null,
  onPreviewWidth = null,
  onCommitWidth = null,
  onCancelPreview = null,
  requestAnimationFrameFn = null,
  cancelAnimationFrameFn = null,
  setIntervalFn = null,
  clearIntervalFn = null,
  setTimeoutFn = null,
  clearTimeoutFn = null,
  ResizeObserverCtor = undefined,
  MutationObserverCtor = undefined,
} = {}) {
  const noopCtrl = { syncPosition() {}, isDragging: () => false, destroy() {} };
  if (!doc || typeof doc.createElement !== "function") return noopCtrl;

  const winObj = win || doc.defaultView || (typeof window !== "undefined" ? window : null);
  const rafFn =
    typeof requestAnimationFrameFn === "function"
      ? requestAnimationFrameFn
      : typeof winObj?.requestAnimationFrame === "function"
        ? (cb) => winObj.requestAnimationFrame(cb)
        : typeof requestAnimationFrame === "function"
          ? (cb) => requestAnimationFrame(cb)
          : null;
  const cancelRafFn =
    typeof cancelAnimationFrameFn === "function"
      ? cancelAnimationFrameFn
      : typeof winObj?.cancelAnimationFrame === "function"
        ? (id) => winObj.cancelAnimationFrame(id)
        : typeof cancelAnimationFrame === "function"
          ? (id) => cancelAnimationFrame(id)
          : null;
  const regInterval =
    typeof setIntervalFn === "function" ? setIntervalFn : (fn, ms) => setInterval(fn, ms);
  const clrInterval =
    typeof clearIntervalFn === "function" ? clearIntervalFn : (id) => clearInterval(id);
  const regTimeout =
    typeof setTimeoutFn === "function" ? setTimeoutFn : (fn, ms) => setTimeout(fn, ms);
  const clrTimeout =
    typeof clearTimeoutFn === "function" ? clearTimeoutFn : (id) => clearTimeout(id);
  const ROCtor =
    ResizeObserverCtor !== undefined
      ? ResizeObserverCtor
      : typeof winObj?.ResizeObserver === "function"
        ? winObj.ResizeObserver
        : typeof ResizeObserver === "function"
          ? ResizeObserver
          : null;
  const MOCtor =
    MutationObserverCtor !== undefined
      ? MutationObserverCtor
      : typeof winObj?.MutationObserver === "function"
        ? winObj.MutationObserver
        : typeof MutationObserver === "function"
          ? MutationObserver
          : null;

  // 创建单实例 Open Shadow DOM 宿主（先清理可能遗留的旧实例）
  doc.getElementById?.(RESIZER_HOST_ID)?.remove?.();
  const host = doc.createElement("div");
  if (!host || typeof host.attachShadow !== "function") return noopCtrl;
  host.id = RESIZER_HOST_ID;

  const shadowRoot = host.attachShadow({ mode: "open" });
  styles.applyStyle(shadowRoot, RESIZER_STYLE_ID, RESIZER_SHADOW_CSS);

  const root = doc.createElement("div");
  root.className = "dyex-resizer-root";

  const backdrop = doc.createElement("div");
  backdrop.className = "dyex-resizer-backdrop";
  backdrop.setAttribute("aria-hidden", "true");

  const hitEl = doc.createElement("div");
  hitEl.className = "dyex-resizer-hit is-hidden";
  hitEl.setAttribute("role", "separator");
  hitEl.setAttribute("aria-orientation", "vertical");
  hitEl.setAttribute("aria-label", "左右拖动调节聊天栏宽度");
  hitEl.title = "按住左右拖动调节聊天栏宽度";

  const lineEl = doc.createElement("div");
  lineEl.className = "dyex-resizer-line";
  lineEl.setAttribute("aria-hidden", "true");

  const gripEl = doc.createElement("div");
  gripEl.className = "dyex-resizer-grip";
  gripEl.setAttribute("aria-hidden", "true");

  const tipEl = doc.createElement("div");
  tipEl.className = "dyex-resizer-tip";
  tipEl.setAttribute("aria-hidden", "true");

  hitEl.append(lineEl, gripEl, tipEl);
  root.append(backdrop, hitEl);
  shadowRoot.appendChild(root);

  let disposed = false;
  const isAborted = () => disposed || !!signal?.aborted;

  function syncHostParent() {
    if (isAborted()) return;
    const target = getTargetMountParent(doc);
    if (!target || host.parentNode === target) return;
    try {
      target.appendChild(host);
    } catch {}
  }
  syncHostParent();

  let boundChatroom = null;
  let boundRightBg = null;
  let boundContainer = null;
  let resizeObserver = null;
  let attrObserver = null;
  let anchorPollTimer = null;
  let syncRafId = null;

  let currentHandleRect = { visible: false, left: 0, top: 0, width: CHAT_RESIZER_HANDLE_WIDTH, height: 0 };

  // 拖拽状态
  let dragging = false;
  let dragPointerId = null;
  let dragStartClientX = 0;
  let dragLastClientX = 0;
  let dragStartWidth = 0;
  let dragBounds = { min: CHAT_WIDTH_MIN, max: CHAT_WIDTH_MAX };
  let dragHasMoved = false;
  let dragPendingWidth = null;
  let dragPendingClamped = null;
  let dragRafId = null;
  let clickSuppressTimer = null;

  function cancelSyncRaf() {
    if (syncRafId !== null && cancelRafFn) {
      try {
        cancelRafFn(syncRafId);
      } catch {}
    }
    syncRafId = null;
  }

  function cancelDragRaf() {
    if (dragRafId !== null && cancelRafFn) {
      try {
        cancelRafFn(dragRafId);
      } catch {}
    }
    dragRafId = null;
  }

  function clearClickSuppressor() {
    if (clickSuppressTimer !== null) {
      clrTimeout(clickSuppressTimer);
      clickSuppressTimer = null;
    }
    winObj?.removeEventListener?.("click", swallowPostDragClick, true);
  }

  function swallowPostDragClick(e) {
    e.preventDefault?.();
    e.stopPropagation?.();
    e.stopImmediatePropagation?.();
    clearClickSuppressor();
  }

  function armPostDragClickSuppressor() {
    clearClickSuppressor();
    if (!winObj || typeof winObj.addEventListener !== "function") return;
    winObj.addEventListener("click", swallowPostDragClick, true);
    clickSuppressTimer = regTimeout(() => {
      clickSuppressTimer = null;
      winObj?.removeEventListener?.("click", swallowPostDragClick, true);
    }, CLICK_SUPPRESS_MS);
  }

  function updateGripVerticalPos(clientY) {
    if (!currentHandleRect.visible || !Number.isFinite(Number(clientY))) return;
    const h = currentHandleRect.height;
    if (h <= 0) return;
    const margin = Math.min(34, Math.floor(h / 2));
    const localY = Math.round(
      Math.min(h - margin, Math.max(margin, Number(clientY) - currentHandleRect.top))
    );
    gripEl.style.top = `${localY}px`;
    tipEl.style.top = `${localY}px`;
  }

  function resolveAnchorElement() {
    const chatroom = doc.getElementById?.("chatroom") || null;
    if (isElement(chatroom)) return chatroom;
    const rightBg = doc.getElementById?.("RightBackgroundLayout") || null;
    if (isElement(rightBg)) return rightBg;
    return null;
  }

  function applyHandleRect(rect) {
    currentHandleRect = rect;
    if (!rect.visible) {
      hitEl.classList.add("is-hidden");
      hitEl.classList.remove("is-hover");
      return;
    }
    hitEl.classList.remove("is-hidden");
    hitEl.style.left = `${rect.left}px`;
    hitEl.style.top = `${rect.top}px`;
    hitEl.style.width = `${rect.width}px`;
    hitEl.style.height = `${rect.height}px`;
  }

  function syncPosition() {
    if (isAborted()) return;
    syncHostParent();
    rebindObserversIfNeeded();

    const anchor = resolveAnchorElement();
    if (!anchor || isNodeFolded(doc, anchor)) {
      if (dragging) {
        finishDrag({ commit: false });
      }
      applyHandleRect({ visible: false, left: 0, top: 0, width: CHAT_RESIZER_HANDLE_WIDTH, height: 0 });
      return;
    }

    const chatRect = typeof anchor.getBoundingClientRect === "function" ? anchor.getBoundingClientRect() : null;
    const viewport = {
      width: winObj?.innerWidth || doc.documentElement?.clientWidth || 1920,
      height: winObj?.innerHeight || doc.documentElement?.clientHeight || 1080,
    };
    const nextRect = computeResizerHandleRect({
      chatRect,
      viewport,
      handleWidth: CHAT_RESIZER_HANDLE_WIDTH,
    });
    applyHandleRect(nextRect);
  }

  function scheduleSyncPosition() {
    if (isAborted()) return;
    if (!rafFn) {
      syncPosition();
      return;
    }
    if (syncRafId !== null) return;
    syncRafId = rafFn(() => {
      syncRafId = null;
      syncPosition();
    });
  }

  function disconnectObservers() {
    try {
      resizeObserver?.disconnect?.();
    } catch {}
    resizeObserver = null;
    try {
      attrObserver?.disconnect?.();
    } catch {}
    attrObserver = null;
    boundChatroom = null;
    boundRightBg = null;
    boundContainer = null;
  }

  function rebindObserversIfNeeded() {
    const chatroom = doc.getElementById?.("chatroom") || null;
    const rightBg = doc.getElementById?.("RightBackgroundLayout") || null;
    const container = doc.getElementById?.("ContainerBackgroundLayout") || null;

    if (chatroom === boundChatroom && rightBg === boundRightBg && container === boundContainer) {
      return;
    }

    disconnectObservers();
    boundChatroom = isElement(chatroom) ? chatroom : null;
    boundRightBg = isElement(rightBg) ? rightBg : null;
    boundContainer = isElement(container) ? container : null;

    if (!boundChatroom && !boundRightBg) return;

    if (ROCtor) {
      try {
        resizeObserver = new ROCtor(() => scheduleSyncPosition());
        if (boundChatroom) resizeObserver.observe(boundChatroom);
        if (boundRightBg && boundRightBg !== boundChatroom) resizeObserver.observe(boundRightBg);
        if (boundContainer) resizeObserver.observe(boundContainer);
      } catch {
        resizeObserver = null;
      }
    }

    if (MOCtor) {
      try {
        attrObserver = new MOCtor(() => scheduleSyncPosition());
        if (boundChatroom) {
          attrObserver.observe(boundChatroom, {
            attributes: true,
            attributeFilter: ["style", "class"],
          });
        }
        if (boundRightBg && boundRightBg !== boundChatroom) {
          attrObserver.observe(boundRightBg, {
            childList: true,
            attributes: true,
            attributeFilter: ["style", "class"],
          });
        }
      } catch {
        attrObserver = null;
      }
    }
  }

  function flushDragPreviewFrame() {
    dragRafId = null;
    if (!dragging || isAborted()) return;
    if (dragPendingWidth === null) return;
    const widthToApply = dragPendingWidth;
    const clamped = dragPendingClamped;
    dragPendingWidth = null;
    onPreviewWidth?.(widthToApply);
    tipEl.textContent = formatDragTip(widthToApply, clamped);
    syncPosition();
  }

  function onDragPointerMove(e) {
    if (!dragging || isAborted()) return;
    if (dragPointerId !== null && e.pointerId !== undefined && e.pointerId !== dragPointerId) {
      return;
    }
    e.preventDefault?.();

    dragLastClientX = e.clientX;
    updateGripVerticalPos(e.clientY);

    if (!dragHasMoved) {
      if (Math.abs(e.clientX - dragStartClientX) < DRAG_THRESHOLD_PX) return;
      dragHasMoved = true;
    }

    const res = computeDraggedChatWidth({
      startWidth: dragStartWidth,
      startClientX: dragStartClientX,
      currentClientX: e.clientX,
      bounds: dragBounds,
    });
    dragPendingWidth = res.width;
    dragPendingClamped = res.clamped;

    if (!rafFn) {
      flushDragPreviewFrame();
      return;
    }
    if (dragRafId === null) {
      dragRafId = rafFn(flushDragPreviewFrame);
    }
  }

  function onDragPointerUp(e) {
    if (!dragging) return;
    if (dragPointerId !== null && e.pointerId !== undefined && e.pointerId !== dragPointerId) {
      return;
    }
    if (typeof e.clientX === "number" && Number.isFinite(e.clientX)) {
      dragLastClientX = e.clientX;
      if (!dragHasMoved && Math.abs(dragLastClientX - dragStartClientX) >= DRAG_THRESHOLD_PX) {
        dragHasMoved = true;
      }
    }
    e.preventDefault?.();
    finishDrag({ commit: true });
  }

  function onDragPointerCancel(e) {
    if (!dragging) return;
    if (dragPointerId !== null && e?.pointerId !== undefined && e.pointerId !== dragPointerId) {
      return;
    }
    finishDrag({ commit: false });
  }

  function onDragKeyDown(e) {
    if (!dragging) return;
    if (e?.key === "Escape") {
      e.preventDefault?.();
      e.stopPropagation?.();
      e.stopImmediatePropagation?.();
      finishDrag({ commit: false });
    }
  }

  function onWindowBlur() {
    if (!dragging) return;
    finishDrag({ commit: false });
  }

  function onLostPointerCapture() {
    if (!dragging) return;
    finishDrag({ commit: false });
  }

  function detachDragListeners() {
    winObj?.removeEventListener?.("pointermove", onDragPointerMove, true);
    winObj?.removeEventListener?.("pointerup", onDragPointerUp, true);
    winObj?.removeEventListener?.("pointercancel", onDragPointerCancel, true);
    winObj?.removeEventListener?.("blur", onWindowBlur);
  }

  function finishDrag({ commit = false } = {}) {
    if (!dragging) return;
    const moved = dragHasMoved;
    const pid = dragPointerId;
    const startW = dragStartWidth;
    const startX = dragStartClientX;
    const lastX = dragLastClientX;
    const bounds = dragBounds;

    dragging = false;
    dragPointerId = null;
    dragHasMoved = false;
    dragPendingWidth = null;
    dragPendingClamped = null;
    cancelDragRaf();
    detachDragListeners();

    if (pid !== null && typeof hitEl.releasePointerCapture === "function") {
      try {
        if (typeof hitEl.hasPointerCapture !== "function" || hitEl.hasPointerCapture(pid)) {
          hitEl.releasePointerCapture(pid);
        }
      } catch {}
    }

    root.classList.remove("is-dragging");
    hitEl.classList.remove("is-hover");
    if (doc.head) {
      styles.removeStyle(doc.head, DRAG_GUARD_STYLE_ID);
    }

    if (moved) {
      if (commit) {
        const finalRes = computeDraggedChatWidth({
          startWidth: startW,
          startClientX: startX,
          currentClientX: lastX,
          bounds,
        });
        armPostDragClickSuppressor();
        onCommitWidth?.(finalRes.width);
      } else {
        onCancelPreview?.();
      }
      scheduleSyncPosition();
    } else {
      onCancelPreview?.();
    }
  }

  function onHandlePointerDown(e) {
    if (isAborted() || dragging) return;
    if (e.button !== undefined && e.button !== 0) return;
    if (e.isPrimary === false) return;

    const anchor = resolveAnchorElement();
    if (!anchor || isNodeFolded(doc, anchor)) return;

    const rect = typeof anchor.getBoundingClientRect === "function" ? anchor.getBoundingClientRect() : null;
    const startW = Math.round(rect?.width || 0);
    if (startW < 20) return;

    e.preventDefault?.();
    e.stopPropagation?.();

    try {
      winObj?.getSelection?.()?.removeAllRanges?.();
    } catch {}

    dragging = true;
    dragPointerId = e.pointerId ?? null;
    dragStartClientX = Number(e.clientX) || 0;
    dragLastClientX = dragStartClientX;
    dragStartWidth = startW;
    dragBounds = readLiveDragBounds(doc, winObj);
    dragHasMoved = false;
    dragPendingWidth = null;
    dragPendingClamped = null;

    updateGripVerticalPos(e.clientY);
    tipEl.textContent = `${startW}px`;
    root.classList.add("is-dragging");
    hitEl.classList.add("is-hover");

    if (doc.head) {
      styles.applyStyle(doc.head, DRAG_GUARD_STYLE_ID, DRAG_GUARD_CSS);
    }

    if (dragPointerId !== null && typeof hitEl.setPointerCapture === "function") {
      try {
        hitEl.setPointerCapture(dragPointerId);
      } catch {}
    }

    winObj?.addEventListener?.("pointermove", onDragPointerMove, { capture: true, passive: false });
    winObj?.addEventListener?.("pointerup", onDragPointerUp, { capture: true });
    winObj?.addEventListener?.("pointercancel", onDragPointerCancel, { capture: true });
    winObj?.addEventListener?.("blur", onWindowBlur);
  }

  function onHandlePointerEnter(e) {
    if (isAborted()) return;
    hitEl.classList.add("is-hover");
    updateGripVerticalPos(e.clientY);
  }

  function onHandlePointerMoveHover(e) {
    if (isAborted() || dragging) return;
    updateGripVerticalPos(e.clientY);
  }

  function onHandlePointerLeave() {
    if (dragging) return;
    hitEl.classList.remove("is-hover");
  }

  hitEl.addEventListener("pointerdown", onHandlePointerDown);
  hitEl.addEventListener("pointerenter", onHandlePointerEnter);
  hitEl.addEventListener("pointermove", onHandlePointerMoveHover);
  hitEl.addEventListener("pointerleave", onHandlePointerLeave);
  hitEl.addEventListener("lostpointercapture", onLostPointerCapture);

  const onViewportOrFsChange = () => scheduleSyncPosition();
  winObj?.addEventListener?.("keydown", onDragKeyDown, true);
  winObj?.addEventListener?.("resize", onViewportOrFsChange, { passive: true });
  doc.addEventListener?.("fullscreenchange", onViewportOrFsChange);
  doc.addEventListener?.("webkitfullscreenchange", onViewportOrFsChange);

  // 仅在尚未找到 `#chatroom` 或节点因 SPA 局部重渲染断开时兜底重探（稳态下不触发重排）
  anchorPollTimer = regInterval(() => {
    if (isAborted()) return;
    if (!boundChatroom || !boundChatroom.isConnected) {
      syncPosition();
    }
  }, ANCHOR_POLL_MS);

  syncPosition();

  function destroy() {
    if (disposed) return;
    disposed = true;
    finishDrag({ commit: false });
    cancelSyncRaf();
    clearClickSuppressor();
    if (anchorPollTimer !== null) {
      clrInterval(anchorPollTimer);
      anchorPollTimer = null;
    }
    disconnectObservers();
    hitEl.removeEventListener("pointerdown", onHandlePointerDown);
    hitEl.removeEventListener("pointerenter", onHandlePointerEnter);
    hitEl.removeEventListener("pointermove", onHandlePointerMoveHover);
    hitEl.removeEventListener("pointerleave", onHandlePointerLeave);
    hitEl.removeEventListener("lostpointercapture", onLostPointerCapture);
    winObj?.removeEventListener?.("keydown", onDragKeyDown, true);
    winObj?.removeEventListener?.("resize", onViewportOrFsChange);
    doc.removeEventListener?.("fullscreenchange", onViewportOrFsChange);
    doc.removeEventListener?.("webkitfullscreenchange", onViewportOrFsChange);
    if (doc.head) {
      styles.removeStyle(doc.head, DRAG_GUARD_STYLE_ID);
    }
    try {
      host.remove();
    } catch {}
  }

  return {
    host,
    shadowRoot,
    hitEl,
    syncPosition,
    isDragging: () => dragging,
    destroy,
  };
}
