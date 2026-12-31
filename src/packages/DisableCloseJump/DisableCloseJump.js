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

const EXCLUDED_SUBTREE_IDS = new Set([
  "chatroom",
  "dyex-panel-host",
  "dyex-dm-layer",
  "DanmakuLayout",
  "GiftTrayLayout",
]);
const EXCLUDED_SUBTREE_SELECTOR =
  "#chatroom, #dyex-panel-host, .webcast-chatroom, #dyex-dm-layer, #DanmakuLayout, #GiftTrayLayout";

export function isExcludedSubtree(el) {
  if (!isElement(el)) return true;
  const tag = el.tagName;
  if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT") return true;
  if (el.id && EXCLUDED_SUBTREE_IDS.has(el.id)) return true;
  try {
    if (typeof el.closest === "function" && el.closest(EXCLUDED_SUBTREE_SELECTOR)) return true;
  } catch {}
  return false;
}

/**
 * 在限定子树集合内通过语义选择器与文本节点向上回溯识别下播自动跳房倒计时浮层（零哈希类名）。
 * - 常规 DOM 变动仅扫描 `m.addedNodes` 子树，严禁在高频变动下全量遍历 `document.body`；
 * - 初次挂载时传入 `[document.body]` 做一次基线扫描。
 */
export function findCloseJumpCandidatesInRoots(roots, doc) {
  const candidates = [];
  const seen = new Set();

  const addCandidate = (el) => {
    if (!isElement(el) || seen.has(el) || isExcludedSubtree(el) || !isNodeVisible(el)) return;
    seen.add(el);
    candidates.push(el);
  };

  const FILTER_ACCEPT = 1;
  const FILTER_REJECT = 2;
  const SHOW_TEXT = 4;

  for (const root of roots || []) {
    if (!isElement(root) || root.isConnected === false || isExcludedSubtree(root)) continue;

    // 1. 语义属性浮层快路径（限定当前新增子树）
    try {
      if (typeof root.matches === "function" && root.matches(SEMANTIC_OVERLAY_SELECTOR)) {
        addCandidate(root);
      }
      root.querySelectorAll?.(SEMANTIC_OVERLAY_SELECTOR).forEach(addCandidate);
    } catch {}

    // 2. 文本预筛：子树不含倒计时/跳房关键词直接 O(1) 跳过，避免无谓 TreeWalker
    const subtreeText = String(root.textContent || "");
    if (!subtreeText || !REDIRECT_TEXT_HINT_RE.test(subtreeText)) continue;

    // 若文本直接匹配在 root 本身上且无 TreeWalker（如精简 Mock DOM），仍将 root 及祖先纳入候选
    if (!doc || typeof doc.createTreeWalker !== "function") {
      let cur = root;
      for (let depth = 0; depth < 6 && isElement(cur); depth += 1) {
        if (
          cur === doc?.body ||
          cur === doc?.documentElement ||
          cur.id === "_douyin_live_scroll_container_" ||
          EXCLUDED_SUBTREE_IDS.has(cur.id)
        ) {
          break;
        }
        addCandidate(cur);
        cur = cur.parentElement;
      }
      continue;
    }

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
            EXCLUDED_SUBTREE_IDS.has(cur.id)
          ) {
            break;
          }
          addCandidate(cur);
          cur = cur.parentElement;
        }
      }
    } catch {}
  }

  return candidates;
}

function findCloseJumpCandidates(doc) {
  const root = doc?.body || doc?.documentElement;
  if (!isElement(root)) return [];
  return findCloseJumpCandidatesInRoots([root], doc);
}

/** 挂载 F030 下播自动跳房拦截器 */
export function mountDisableCloseJump(ctx) {
  const { signal } = ctx;
  const doc = ctx.doc || (typeof document !== "undefined" ? document : null);
  const MO = ctx.MutationObserverCtor || (typeof MutationObserver === "function" ? MutationObserver : null);
  const clickedCooldown = new WeakMap(); // buttonEl -> timestamp
  const pendingRoots = new Set();
  let observer = null;
  let scanTimer = null;
  let lastToastAt = 0;

  const dismissFromCandidates = (candidates) => {
    const now = Date.now();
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
        return true;
      }
    }
    return false;
  };

  const scanAndDismiss = (roots = null) => {
    if (signal?.aborted || !ctx.getSettings().disableCloseJump) return;
    if (!doc || !doc.body) return;

    const candidates = roots
      ? findCloseJumpCandidatesInRoots(roots, doc)
      : findCloseJumpCandidates(doc);
    dismissFromCandidates(candidates);
  };

  const scheduleScan = () => {
    if (signal?.aborted || scanTimer !== null) return;
    scanTimer = setTimeout(() => {
      scanTimer = null;
      if (pendingRoots.size === 0) return;
      const batch = Array.from(pendingRoots);
      pendingRoots.clear();
      scanAndDismiss(batch);
    }, 120);
  };

  const stopObserver = () => {
    observer?.disconnect();
    observer = null;
    pendingRoots.clear();
    if (scanTimer !== null) {
      clearTimeout(scanTimer);
      scanTimer = null;
    }
  };

  const startObserver = () => {
    if (signal?.aborted || !ctx.getSettings().disableCloseJump) return;
    scanAndDismiss();

    if (observer || typeof MO !== "function" || !doc?.body) return;
    observer = new MO((mutations) => {
      if (signal?.aborted) return;
      let added = false;
      for (const m of mutations) {
        if (m.type !== "childList" || !m.addedNodes || m.addedNodes.length === 0) continue;
        const target = m.target;
        const ownerEl = isElement(target) ? target : target?.parentElement;
        if (isElement(ownerEl) && isExcludedSubtree(ownerEl)) continue;
        for (const n of m.addedNodes) {
          const addedEl = isElement(n) ? n : n?.parentElement;
          if (!isElement(addedEl) || isExcludedSubtree(addedEl)) continue;
          pendingRoots.add(addedEl);
          added = true;
        }
      }
      if (added) scheduleScan();
    });
    observer.observe(doc.body, {
      childList: true,
      subtree: true,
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
