import { win } from "../../common/env.js";
import { toast } from "../../common/dom.js";
import { isElement } from "../../core/player.js";
import { classifyCloseJumpOverlay } from "../../lib/hotkeyConfig.js";

const REDIRECT_TEXT_HINT_RE =
  /即将跳转|\d+\s*秒后(?:进入|跳转|切换|为你切换|播放|看下一个)|自动切换|直播已结束|主播已下播/;

const SEMANTIC_OVERLAY_SELECTOR = [
  '[role="dialog"]',
  '[aria-modal="true"]',
  '[data-e2e*="end" i]',
  '[data-e2e*="finish" i]',
  '[data-e2e*="jump" i]',
  '[data-e2e*="countdown" i]',
].join(", ");

function showSubtleToast(ctx, message, type = "info") {
  if (ctx?.eventBus?.listenerCount?.("ui:toast") > 0) {
    ctx.eventBus.emit("ui:toast", { message, msg: message, text: message, type, duration: 2200 });
    return;
  }
  toast(message, type);
}

function triggerClick(el) {
  if (!isElement(el)) return false;
  try {
    el.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        view: win,
      })
    );
    return true;
  } catch {
    if (typeof el.click === "function") {
      try {
        el.click();
        return true;
      } catch {}
    }
  }
  return false;
}

function isNodeVisible(el) {
  if (!isElement(el) || !el.isConnected) return false;
  if (el.style?.display === "none" || el.style?.visibility === "hidden") return false;
  try {
    const cs = getComputedStyle(el);
    if (cs.display === "none" || cs.visibility === "hidden" || cs.opacity === "0") return false;
  } catch {}
  return true;
}

function isExcludedSubtree(el) {
  if (!isElement(el)) return true;
  const tag = el.tagName;
  if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") return true;
  if (el.id === "chatroom" || el.id === "dyex-panel-host") return true;
  try {
    if (el.closest("#chatroom, #dyex-panel-host, .webcast-chatroom")) return true;
  } catch {}
  return false;
}

/**
 * 通过文本节点向上回溯至最小封闭浮层容器，零哈希类名识别下播自动跳房倒计时浮层。
 */
function findCloseJumpCandidates(doc) {
  const candidates = [];
  const seen = new Set();

  const addCandidate = (el) => {
    if (!isElement(el) || seen.has(el) || isExcludedSubtree(el) || !isNodeVisible(el)) return;
    seen.add(el);
    candidates.push(el);
  };

  // 1. 语义属性浮层快路径
  try {
    doc.querySelectorAll(SEMANTIC_OVERLAY_SELECTOR).forEach(addCandidate);
  } catch {}

  // 2. 零类名文本节点回溯（兼容随机 Webpack 哈希类名）
  const root = doc.body || doc.documentElement;
  if (!root || typeof doc.createTreeWalker !== "function") return candidates;

  const FILTER_ACCEPT = 1;
  const FILTER_REJECT = 2;
  const SHOW_TEXT = 4;

  try {
    const walker = doc.createTreeWalker(root, SHOW_TEXT, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!isElement(parent) || isExcludedSubtree(parent)) return FILTER_REJECT;
        const val = node.nodeValue;
        if (!val || val.length > 200 || !REDIRECT_TEXT_HINT_RE.test(val)) return FILTER_REJECT;
        return FILTER_ACCEPT;
      },
    });

    let scanned = 0;
    let textNode;
    while ((textNode = walker.nextNode()) && scanned < 20) {
      scanned += 1;
      let cur = textNode.parentElement;
      for (let depth = 0; depth < 6 && isElement(cur); depth += 1) {
        if (
          cur === doc.body ||
          cur === doc.documentElement ||
          cur.id === "_douyin_live_scroll_container_" ||
          cur.id === "chatroom" ||
          cur.id === "dyex-panel-host"
        ) {
          break;
        }
        addCandidate(cur);
        cur = cur.parentElement;
      }
    }
  } catch {}

  return candidates;
}

/** 挂载 F030 下播自动跳房拦截器 */
export function mountDisableCloseJump(ctx) {
  const { signal } = ctx;
  const clickedCooldown = new WeakMap(); // buttonEl -> timestamp
  let observer = null;
  let scanTimer = null;
  let lastToastAt = 0;

  const scanAndDismiss = () => {
    if (signal.aborted || !ctx.getSettings().disableCloseJump) return;
    if (typeof document === "undefined" || !document.body) return;

    const now = Date.now();
    const candidates = findCloseJumpCandidates(document);
    for (const el of candidates) {
      const result = classifyCloseJumpOverlay(el);
      if (!result.matched || !isElement(result.cancelButton)) continue;

      const btn = result.cancelButton;
      const prevAt = clickedCooldown.get(btn) || 0;
      if (now - prevAt < 3000) continue;

      clickedCooldown.set(btn, now);
      if (triggerClick(btn)) {
        if (now - lastToastAt >= 4000) {
          lastToastAt = now;
          showSubtleToast(ctx, "已阻止下播自动跳房", "info");
        }
        return;
      }
    }
  };

  const scheduleScan = () => {
    if (signal.aborted || scanTimer !== null) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      scanAndDismiss();
    }, 120);
  };

  const stopObserver = () => {
    observer?.disconnect();
    observer = null;
    if (scanTimer !== null) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
  };

  const startObserver = () => {
    if (signal.aborted || !ctx.getSettings().disableCloseJump) return;
    scanAndDismiss();

    if (observer || typeof MutationObserver !== "function" || !document.body) return;
    observer = new MutationObserver((mutations) => {
      if (signal.aborted) return;
      for (const m of mutations) {
        if (m.type === "childList" && m.addedNodes.length === 0) continue;
        const target = m.target;
        const ownerEl = isElement(target) ? target : target?.parentElement;
        if (isElement(ownerEl) && isExcludedSubtree(ownerEl)) continue;
        if (m.type === "characterData" && !REDIRECT_TEXT_HINT_RE.test(target?.nodeValue || "")) {
          continue;
        }
        scheduleScan();
        break;
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  };

  const syncWatcher = () => {
    if (ctx.getSettings().disableCloseJump) startObserver();
    else stopObserver();
  };

  syncWatcher();

  ctx.onSettingChange((key) => {
    if (signal.aborted) return;
    if (key === "disableCloseJump") syncWatcher();
  });

  ctx.onCleanup(() => {
    stopObserver();
  });
}
