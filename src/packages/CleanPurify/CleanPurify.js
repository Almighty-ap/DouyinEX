import { win } from "../../common/env.js";
import { isElement } from "../../core/player.js";
import {
  buildCleanPurifyCss,
  syncShortTouchVisibility,
  syncPlayerTopRightBadges,
  classifyPassiveLoginPrompt,
} from "../../lib/hotkeyConfig.js";

const STYLE_ID = "dyex-clean-purify";
const DANMAKU_ICON = '[data-e2e="danmaku-setting-icon"]';
const GIFT_ICON = '[data-e2e="gift-setting"]';
const ON_COLOR = "rgb(254, 44, 85)";

const LOGIN_TRIGGER_TEXT_RE = /^(?:登录|立即登录|注册|登录\/注册|马上登录|账号登录)$/;
const LOGIN_CANDIDATE_SELECTOR = [
  '[role="dialog"]',
  '[aria-modal="true"]',
  '[data-e2e*="login" i]',
  '[id*="login" i]',
  '[class*="login-guide" i]',
  '[class*="login_guide" i]',
  '[class*="loginGuide" i]',
  '[class*="login-nudge" i]',
  '[class*="login-banner" i]',
  '[class*="login-tip" i]',
  '[class*="login-popup" i]',
  '[class*="loginPopup" i]',
  '[class*="loginModal" i]',
].join(", ");

const CSS_RELEVANT_KEYS = new Set([
  "simpleMode",
  "autoLottery",
  "hideGiftBar",
  "hideGiftEffects",
  "hideDynamicBg",
  "hidePkAndActivity",
  "hidePlayerTopRightBadges",
  "hideTopNavNotice",
]);

function abortableSleep(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener?.("abort", finish, { once: true });
  });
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

/* ---------------- 简洁模式：双向同步抖音原生弹幕/礼物开关（保留 simpleRestore） ---------------- */

function hover(el, type) {
  if (!isElement(el)) return;
  const isEnter = type === "mouseover";
  const fire = (Ctor, eventType, opts) => {
    try {
      el.dispatchEvent(new Ctor(eventType, opts));
    } catch {}
  };
  const base = { bubbles: true, cancelable: true, view: win };
  if (typeof PointerEvent === "function") {
    fire(PointerEvent, isEnter ? "pointerover" : "pointerout", base);
  }
  fire(MouseEvent, type, base);
  fire(MouseEvent, isEnter ? "mouseenter" : "mouseleave", {
    bubbles: false,
    cancelable: false,
    view: win,
  });
}

async function withPopup(ctx, selector, fn) {
  const { signal } = ctx;
  const icon = await ctx.waitFor(selector, 10000, 300);
  if (!icon || signal?.aborted) return null;
  hover(icon, "mouseover");
  await abortableSleep(450, signal);
  if (signal?.aborted) {
    hover(icon, "mouseout");
    return null;
  }
  try {
    return await fn();
  } catch {
    return null;
  } finally {
    hover(icon, "mouseout");
  }
}

const isOn = (sw) => {
  if (!isElement(sw) || typeof getComputedStyle !== "function") return false;
  try {
    return getComputedStyle(sw).backgroundColor === ON_COLOR;
  } catch {
    return false;
  }
};

function danmakuRow(text) {
  const label = Array.from(document.querySelectorAll("span")).find(
    (e) => e.children.length === 0 && e.textContent.trim() === text
  );
  return label ? label.parentElement : null;
}

function danmakuSwitch(text) {
  const row = danmakuRow(text);
  return row && row.children[1] ? row.children[1].firstElementChild : null;
}

async function waitForDanmakuSwitch(text, timeout = 2000, signal = null) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (signal?.aborted) return null;
    const sw = danmakuSwitch(text);
    if (sw) return sw;
    await abortableSleep(100, signal);
  }
  return null;
}

async function setSwitch(sw, want, signal = null) {
  if (!sw || signal?.aborted) return null;
  const before = isOn(sw);
  if (before !== want) {
    sw.click();
    await abortableSleep(400, signal);
  }
  return { before, after: isOn(sw) };
}

async function applyDanmakuSwitches(ctx, wantGift, wantLucky) {
  const { signal } = ctx;
  const only = async (text, want) =>
    want === null || want === undefined
      ? null
      : setSwitch(await waitForDanmakuSwitch(text, 2000, signal), want, signal);
  return withPopup(ctx, DANMAKU_ICON, async () => ({
    gift: await only("送礼信息", wantGift),
    lucky: await only("福袋口令", wantLucky),
  }));
}

async function applyEffectSwitch(ctx, want) {
  const { signal } = ctx;
  return withPopup(ctx, GIFT_ICON, async () =>
    setSwitch(await ctx.waitFor('[data-e2e="effect-switch"] > div', 2000, 100), want, signal)
  );
}

/* ---------------- 主动登录点击探测（F036 保护用户主动登录弹窗） ---------------- */

function isUserLoginTriggerTarget(node) {
  if (!isElement(node)) return false;
  const btn = node.closest('button, a, [role="button"], [data-e2e*="login" i]');
  const target = isElement(btn) ? btn : node;
  if (target.closest("#dyex-panel-host")) return false;

  const text = String(target.textContent || "").replace(/\s+/g, " ").trim();
  if (LOGIN_TRIGGER_TEXT_RE.test(text)) return true;

  const e2e = String(target.getAttribute("data-e2e") || "");
  if (/login[-_]?btn|login[-_]?button|user[-_]?login/i.test(e2e)) return true;

  if (target.closest("header, #douyin-header, [role='banner']") && /登录/.test(text) && text.length <= 10) {
    return true;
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

/** 挂载 CleanPurify 分级净化套件 */
export function mountCleanPurify(ctx) {
  const { signal } = ctx;
  const hiddenCart = new Set();
  const hiddenShortTouch = new Set();
  const hiddenTopRightBadges = new Set();
  const hiddenLoginBanners = new Set();
  const dismissedCooldown = new WeakMap(); // el -> timestamp

  let simpleBusy = false;
  let shortTouchObserver = null;
  let observedShortTouchEl = null;
  let topRightObserver = null;
  let observedRoomInfoBarEl = null;
  let loginObserver = null;
  let loginScanTimer = null;
  let lastLoginClickAt = 0;

  /* ---------- 1. 统一样式注入 ---------- */
  const applyPurifyStyles = () => {
    if (signal.aborted) return;
    const s = ctx.getSettings();
    const css = buildCleanPurifyCss(s);
    if (css) ctx.styles?.applyStyle?.(document.head, STYLE_ID, css);
    else ctx.styles?.removeStyle?.(document.head, STYLE_ID);
  };

  /* ---------- 2. 购物车 / 全部商品动态节点隐藏 ---------- */
  const hideCartNodes = () => {
    const s = ctx.getSettings();
    if (!s.simpleMode && !s.hidePkAndActivity) return;
    document.querySelectorAll('[data-e2e="yellowCart-container"], [data-e2e*="cart" i]').forEach((el) => {
      if (!isElement(el)) return;
      if (el.style.display !== "none") el.style.display = "none";
      hiddenCart.add(el);
    });
    document.querySelectorAll('.douyin-player [class*="ToolbarPlugin"] > div').forEach((item) => {
      if (!isElement(item)) return;
      if (item.textContent.includes("全部商品") && item.style.display !== "none") {
        item.style.display = "none";
        hiddenCart.add(item);
      }
    });
  };

  const unhideCartNodes = () => {
    hiddenCart.forEach((el) => {
      if (el?.style) el.style.display = "";
    });
    hiddenCart.clear();
  };

  /* ---------- 3. BUG-1 #ShortTouchLayout 精准过滤 ---------- */
  const disconnectShortTouchObserver = () => {
    shortTouchObserver?.disconnect();
    shortTouchObserver = null;
    observedShortTouchEl = null;
  };

  const refreshShortTouch = () => {
    const s = ctx.getSettings();
    const root = document.getElementById("ShortTouchLayout");
    syncShortTouchVisibility(root, {
      simpleMode: !!s.simpleMode,
      autoLottery: !!s.autoLottery,
      hiddenSet: hiddenShortTouch,
    });

    if (s.simpleMode && s.autoLottery && isElement(root) && typeof MutationObserver === "function") {
      if (observedShortTouchEl !== root) {
        disconnectShortTouchObserver();
        observedShortTouchEl = root;
        shortTouchObserver = new MutationObserver(() => {
          if (signal.aborted) return;
          const cur = ctx.getSettings();
          syncShortTouchVisibility(root, {
            simpleMode: !!cur.simpleMode,
            autoLottery: !!cur.autoLottery,
            hiddenSet: hiddenShortTouch,
          });
        });
        shortTouchObserver.observe(root, { childList: true, subtree: true });
      }
    } else {
      disconnectShortTouchObserver();
    }
  };

  /* ---------- 3b. Issue #6 播放器右上角榜单/PK/活动标识动态同步与可逆还原 ---------- */
  const disconnectTopRightObserver = () => {
    topRightObserver?.disconnect();
    topRightObserver = null;
    observedRoomInfoBarEl = null;
  };

  const shouldHideTopRightBadges = (s) =>
    !!(s.simpleMode || s.hidePkAndActivity || s.hidePlayerTopRightBadges);

  const refreshPlayerTopRightBadges = () => {
    const s = ctx.getSettings();
    const enabled = shouldHideTopRightBadges(s);
    const roomInfoBar =
      typeof document !== "undefined" ? document.getElementById("room_info_bar") : null;
    const headerRightLayout =
      typeof document !== "undefined" ? document.getElementById("HeaderRightLayout") : null;

    syncPlayerTopRightBadges(roomInfoBar, {
      enabled,
      hiddenSet: hiddenTopRightBadges,
      headerRightLayout,
    });

    if (enabled && isElement(roomInfoBar) && typeof MutationObserver === "function") {
      if (observedRoomInfoBarEl !== roomInfoBar) {
        disconnectTopRightObserver();
        observedRoomInfoBarEl = roomInfoBar;
        topRightObserver = new MutationObserver(() => {
          if (signal.aborted) return;
          const cur = ctx.getSettings();
          const curBar = document.getElementById("room_info_bar");
          const curHeaderRight = document.getElementById("HeaderRightLayout");
          syncPlayerTopRightBadges(curBar, {
            enabled: shouldHideTopRightBadges(cur),
            hiddenSet: hiddenTopRightBadges,
            headerRightLayout: curHeaderRight,
          });
        });
        topRightObserver.observe(roomInfoBar, { childList: true, subtree: true });
      }
    } else {
      disconnectTopRightObserver();
    }
  };

  /* ---------- 4. 简洁模式双向原生开关同步（保留 simpleRestore） ---------- */
  const syncSimpleSwitches = async () => {
    if (simpleBusy || signal.aborted || !ctx.getSettings().simpleMode) return;
    if (!(await ctx.waitFor(DANMAKU_ICON, 15000, 300)) || signal.aborted) return;
    simpleBusy = true;
    try {
      const dm = await applyDanmakuSwitches(ctx, false, false);
      if (signal.aborted || !ctx.getSettings().simpleMode) return;
      const fx = await applyEffectSwitch(ctx, true);
      if (signal.aborted || !ctx.getSettings().simpleMode) return;
      const changed =
        (dm &&
          ((dm.gift && dm.gift.before !== dm.gift.after) ||
            (dm.lucky && dm.lucky.before !== dm.lucky.after))) ||
        (fx && fx.before !== fx.after);
      if (changed && !ctx.getSettings().simpleRestore) {
        ctx.setSetting("simpleRestore", {
          gift: dm && dm.gift ? dm.gift.before : null,
          lucky: dm && dm.lucky ? dm.lucky.before : null,
          effect: fx ? fx.before : null,
        });
      }
    } finally {
      simpleBusy = false;
    }
  };

  const restoreSimpleSwitches = async () => {
    const prev = ctx.getSettings().simpleRestore;
    if (!prev || signal.aborted || ctx.getSettings().simpleMode) return;
    if (!(await ctx.waitFor(DANMAKU_ICON, 15000, 300)) || signal.aborted || ctx.getSettings().simpleMode) return;
    await applyDanmakuSwitches(ctx, prev.gift, prev.lucky);
    if (signal.aborted || ctx.getSettings().simpleMode) return;
    if (prev.effect !== null && prev.effect !== undefined) {
      await applyEffectSwitch(ctx, !!prev.effect);
    }
    if (!signal.aborted && !ctx.getSettings().simpleMode) ctx.setSetting("simpleRestore", null);
  };

  /* ---------- 5. F036 被动登录提示温和关闭（严格 protectedRoomContent 守卫） ---------- */
  const restoreHiddenLoginBanners = () => {
    hiddenLoginBanners.forEach((el) => {
      if (el?.style) el.style.display = "";
    });
    hiddenLoginBanners.clear();
  };

  const scanPassiveLoginPrompts = () => {
    if (signal.aborted || !ctx.getSettings().dismissPassiveLoginPrompt) return;
    if (typeof document === "undefined" || !document.body) return;

    let candidates;
    try {
      candidates = Array.from(document.querySelectorAll(LOGIN_CANDIDATE_SELECTOR));
    } catch {
      return;
    }

    const now = Date.now();
    const activeEl = document.activeElement;

    for (const el of candidates) {
      if (!isNodeVisible(el)) continue;
      if (el.closest("#chatroom, #PlayerControlLayout, #dyex-panel-host, #dyex-dm-layer, #DanmakuLayout, #GiftTrayLayout")) continue;

      const lastHandled = dismissedCooldown.get(el) || 0;
      if (now - lastHandled < 3000) continue;

      const hasFocusedInput =
        isElement(activeEl) &&
        (activeEl.tagName === "INPUT" || activeEl.tagName === "TEXTAREA") &&
        el.contains(activeEl);

      const decision = classifyPassiveLoginPrompt(el, {
        lastLoginClickAt,
        now,
        hasFocusedInput,
      });

      if (decision.protected || decision.action === "ignore") continue;

      if (decision.action === "click-close" && isElement(decision.closeButton)) {
        dismissedCooldown.set(el, now);
        triggerClick(decision.closeButton);
      } else if (decision.action === "hide-banner") {
        dismissedCooldown.set(el, now);
        if (el.style.display !== "none") {
          el.style.display = "none";
          hiddenLoginBanners.add(el);
        }
      }
    }
  };

  const scheduleLoginScan = () => {
    if (signal.aborted || loginScanTimer !== null) return;
    loginScanTimer = setTimeout(() => {
      loginScanTimer = null;
      scanPassiveLoginPrompts();
    }, 220);
  };

  const stopLoginObserver = () => {
    loginObserver?.disconnect();
    loginObserver = null;
    if (loginScanTimer !== null) {
      clearTimeout(loginScanTimer);
      loginScanTimer = null;
    }
  };

  const syncLoginPromptWatcher = () => {
    const enabled = !!ctx.getSettings().dismissPassiveLoginPrompt;
    if (!enabled) {
      stopLoginObserver();
      restoreHiddenLoginBanners();
      return;
    }

    scanPassiveLoginPrompts();
    if (!loginObserver && typeof MutationObserver === "function" && document.body) {
      loginObserver = new MutationObserver((mutations) => {
        if (signal.aborted) return;
        for (const m of mutations) {
          if (m.addedNodes.length === 0) continue;
          const t = m.target;
          if (isElement(t) && t.closest("#chatroom, #dyex-panel-host, #dyex-dm-layer, #DanmakuLayout, #GiftTrayLayout")) continue;
          scheduleLoginScan();
          break;
        }
      });
      loginObserver.observe(document.body, { childList: true, subtree: true });
    }
  };

  // 监听用户主动点击登录入口（30 秒内严格豁免所有登录弹窗）
  document.addEventListener(
    "click",
    (e) => {
      const path = typeof e.composedPath === "function" ? e.composedPath() : [e.target];
      const origin = path[0] || e.target;
      if (isElement(origin) && isUserLoginTriggerTarget(origin)) {
        lastLoginClickAt = Date.now();
      }
    },
    { capture: true, signal }
  );

  /* ---------- 6. 统一刷新入口 ---------- */
  const syncAll = ({ syncNative = false } = {}) => {
    const s = ctx.getSettings();
    applyPurifyStyles();

    if (s.simpleMode || s.hidePkAndActivity) {
      hideCartNodes();
    } else {
      unhideCartNodes();
    }

    refreshShortTouch();
    refreshPlayerTopRightBadges();
    syncLoginPromptWatcher();

    if (syncNative) {
      if (s.simpleMode) syncSimpleSwitches();
      else restoreSimpleSwitches();
    }
  };

  syncAll({ syncNative: true });

  const unsubFs =
    ctx.player?.onFullscreenChange?.(
      () => {
        if (signal.aborted) return;
        if (shouldHideTopRightBadges(ctx.getSettings())) {
          refreshPlayerTopRightBadges();
        }
      },
      { signal }
    ) || (() => {});

  ctx.setInterval(() => {
    const s = ctx.getSettings();
    if (s.simpleMode || s.hidePkAndActivity) hideCartNodes();
    if (s.simpleMode && s.autoLottery) refreshShortTouch();
    if (shouldHideTopRightBadges(s)) refreshPlayerTopRightBadges();
  }, 1200);

  ctx.onSettingChange((key) => {
    if (signal.aborted) return;
    if (key === "simpleMode") {
      syncAll({ syncNative: true });
    } else if (key === "dismissPassiveLoginPrompt") {
      syncLoginPromptWatcher();
    } else if (CSS_RELEVANT_KEYS.has(key)) {
      syncAll({ syncNative: false });
    }
  });

  ctx.onCleanup(() => {
    unsubFs();
    disconnectShortTouchObserver();
    disconnectTopRightObserver();
    stopLoginObserver();
    unhideCartNodes();
    restoreHiddenLoginBanners();
    syncPlayerTopRightBadges(
      typeof document !== "undefined" ? document.getElementById("room_info_bar") : null,
      {
        enabled: false,
        hiddenSet: hiddenTopRightBadges,
        headerRightLayout:
          typeof document !== "undefined" ? document.getElementById("HeaderRightLayout") : null,
      }
    );
    syncShortTouchVisibility(null, {
      simpleMode: false,
      autoLottery: false,
      hiddenSet: hiddenShortTouch,
    });
    ctx.styles?.removeStyle?.(document.head, STYLE_ID);
  });
}
