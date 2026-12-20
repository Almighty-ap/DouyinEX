import { waitFor, sleep } from "../../common/dom.js";
import { win } from "../../common/env.js";

/**
 * 简洁模式基础样式（不含 `#ShortTouchLayout`，FIX BUG-1）：
 * - 当 `autoLottery` 关闭时再追加 `SIMPLE_SHORT_TOUCH_CSS` 整块隐藏 `#ShortTouchLayout`；
 * - 当 `autoLottery` 开启时仅隐藏 `#ShortTouchLayout` 内的非福袋推广卡片，保留福袋入口可见可点击。
 */
export const SIMPLE_BASE_CSS = `
[data-e2e="exhibition-banner"],
[data-e2e="yellowCart-container"],
[data-e2e*="cart" i],
[data-e2e="hour-rank-entrance"],
#GiftTrayLayout,
#GiftEffectLayout,
.GiftTrayPlugin,
.GiftEffectPlugin,
/* 画面内的推广 / 活动卡片（部分由 iframe 容器渲染） */
#EcmoCardLayout,
#__living_right_panel_id,
iframe[data-container-id^="@annie/"],
.tab-microgame,
.douyin-player-controls > :not(.douyin-player-controls-inner) { display: none !important; }
`;

export const SIMPLE_SHORT_TOUCH_CSS = `
#ShortTouchLayout { display: none !important; }
`;

export const HIDE_GIFT_BAR_CSS = `
#BottomLayout,
[data-e2e="gifts-container"],
#giftPanelEntrance,
[data-e2e="recharge-btn"],
.douyin-player-controls > :not(.douyin-player-controls-inner) { display: none !important; }
`;

const SIMPLE_STYLE_ID = "dyex-simple-mode";
const HIDE_GIFT_STYLE_ID = "dyex-hide-gift-bar";

const LOTTERY_KEYWORD_RE = /福袋|lottery|lucky.?bag/i;
const NON_LOTTERY_PROMO_RE = /小黄车|全部商品|商品|团购|优惠券|小游戏|下载|广告|小时榜|充值|会员/;
const COUNTDOWN_RE = /\b(?:\d{1,2}:)?\d{1,2}:[0-5]\d\b/;
const LEGACY_LOTTERY_CLASSES = ["dVxrjT_h", "LMUtLyr9", "ycjwPFJI", "VWPnhGkt", "qR53KhLu"];

/** 根据当前设置生成简洁模式样式（纯函数，便于 BUG-1 单元测试） */
export function buildSimpleModeCss({ simpleMode = false, autoLottery = false } = {}) {
  if (!simpleMode) return "";
  return autoLottery ? SIMPLE_BASE_CSS : `${SIMPLE_BASE_CSS}\n${SIMPLE_SHORT_TOUCH_CSS}`;
}

function getAttr(el, name) {
  if (!el) return "";
  if (typeof el.getAttribute === "function") return String(el.getAttribute(name) || "");
  if (el.attributes && name in el.attributes) return String(el.attributes[name] || "");
  return String(el[name] || "");
}

function getClassString(el) {
  if (!el) return "";
  if (typeof el.className === "string") return el.className;
  return getAttr(el, "class");
}

function getTagUpper(el) {
  return String(el?.tagName || "").toUpperCase();
}

function getChildren(el) {
  return Array.isArray(el?.children) ? el.children : Array.from(el?.children || []);
}

function walkSubtree(root, visitor) {
  if (!root) return false;
  if (visitor(root)) return true;
  for (const child of getChildren(root)) {
    if (walkSubtree(child, visitor)) return true;
  }
  return false;
}

function nodeHasExplicitLotterySignal(el) {
  const attrs = [
    el.id || getAttr(el, "id"),
    getAttr(el, "aria-label"),
    getAttr(el, "title"),
    getAttr(el, "alt"),
    getAttr(el, "data-e2e"),
    getAttr(el, "data-short-touch-landing"),
  ].join(" ");
  if (LOTTERY_KEYWORD_RE.test(attrs)) return true;

  const cls = getClassString(el);
  if (cls) {
    if (LOTTERY_KEYWORD_RE.test(cls)) return true;
    for (const legacy of LEGACY_LOTTERY_CLASSES) {
      if (cls.includes(legacy)) return true;
    }
  }
  return false;
}

function hasIconNode(el) {
  return walkSubtree(el, (n) => {
    const tag = getTagUpper(n);
    return tag === "IMG" || tag === "SVG";
  });
}

function isPureIconPart(el) {
  const tag = getTagUpper(el);
  if (tag === "IMG" || tag === "SVG") return true;
  const text = String(el?.textContent || "").trim();
  return !text && hasIconNode(el);
}

function isPureCountdownPart(el) {
  if (hasIconNode(el)) return false;
  const text = String(el?.textContent || "").trim();
  return text.length > 0 && text.length <= 16 && COUNTDOWN_RE.test(text);
}

/**
 * 判断 `#ShortTouchLayout` 内的某个节点（或其子树）是否为福袋入口（纯函数，兼容真实 DOM 与 Mock 节点）。
 */
export function isLotteryShortTouchNode(el) {
  if (!el) return false;
  if (walkSubtree(el, nodeHasExplicitLotterySignal)) return true;

  const text = String(el.textContent || "").trim();
  if (LOTTERY_KEYWORD_RE.test(text)) return true;

  // 结构启发式兜底：同时包含倒计时文本与图标（img/svg）且非明显推广/商品卡片
  if (COUNTDOWN_RE.test(text) && !NON_LOTTERY_PROMO_RE.test(text) && hasIconNode(el)) {
    return true;
  }
  return false;
}

/** 判断节点是「多个短触卡片的包装容器」而非「单张福袋卡片本身」 */
function isShortTouchListWrapper(el) {
  const kids = getChildren(el);
  if (kids.length === 0) return false;
  // 若直接子项包含纯图标或纯倒计时碎片，说明当前节点本身就是单张卡片，禁止拆散隐藏
  if (kids.some((c) => isPureIconPart(c) || isPureCountdownPart(c))) {
    return false;
  }
  if (kids.length === 1) return true;
  // 多子项时，仅当其中有作为完整卡片（自身含子节点）的福袋项时才视为容器继续细分
  return kids.some((c) => getChildren(c).length > 0 && isLotteryShortTouchNode(c));
}

function setHiddenByUs(el, hiddenSet) {
  if (!el || !el.style) return;
  if (el.style.display !== "none") {
    el.style.display = "none";
  }
  hiddenSet.add(el);
}

function unhideByUs(el, hiddenSet) {
  if (!el || !el.style) return;
  if (hiddenSet.has(el)) {
    el.style.display = "";
    hiddenSet.delete(el);
  }
}

/**
 * FIX BUG-1：`simpleMode && autoLottery` 同时开启时，保留 `#ShortTouchLayout` 及福袋入口可见可点击，
 * 仅精确隐藏同级非福袋短触推广卡片；任一开关关闭时自动还原全部被本模块隐藏的节点。
 */
export function syncShortTouchVisibility(
  root,
  { simpleMode = false, autoLottery = false, hiddenSet = new Set() } = {}
) {
  if (!simpleMode || !autoLottery) {
    hiddenSet.forEach((el) => {
      if (el?.style) el.style.display = "";
    });
    hiddenSet.clear();
    return hiddenSet;
  }

  if (!root) return hiddenSet;
  unhideByUs(root, hiddenSet);

  const filterContainer = (container) => {
    const kids = getChildren(container);
    if (!kids.length) return;

    if (kids.length === 1) {
      const only = kids[0];
      if (isLotteryShortTouchNode(only)) {
        unhideByUs(only, hiddenSet);
        if (isShortTouchListWrapper(only)) filterContainer(only);
      } else {
        setHiddenByUs(only, hiddenSet);
      }
      return;
    }

    for (const child of kids) {
      if (isLotteryShortTouchNode(child)) {
        unhideByUs(child, hiddenSet);
        if (isShortTouchListWrapper(child)) {
          filterContainer(child);
        }
      } else {
        setHiddenByUs(child, hiddenSet);
      }
    }
  };

  filterContainer(root);
  return hiddenSet;
}

/* ---------------- 简洁模式：双向同步抖音原生弹幕/礼物开关（保留 simpleRestore） ---------------- */
const DANMAKU_ICON = '[data-e2e="danmaku-setting-icon"]';
const GIFT_ICON = '[data-e2e="gift-setting"]';
const ON_COLOR = "rgb(254, 44, 85)";

function hover(el, type) {
  const isEnter = type === "mouseover";
  const fire = (Ctor, eventType, opts) => {
    try {
      el.dispatchEvent(new Ctor(eventType, opts));
    } catch {}
  };
  const base = { bubbles: true, cancelable: true, view: win };
  fire(PointerEvent, isEnter ? "pointerover" : "pointerout", base);
  fire(MouseEvent, type, base);
  fire(MouseEvent, isEnter ? "mouseenter" : "mouseleave", {
    bubbles: false,
    cancelable: false,
    view: win,
  });
}

async function withPopup(selector, fn, signal = null) {
  const icon = await waitFor(selector, 10000, 300, signal);
  if (!icon || signal?.aborted) return null;
  hover(icon, "mouseover");
  await sleep(450, signal);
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

const isOn = (sw) => !!sw && getComputedStyle(sw).backgroundColor === ON_COLOR;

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
    await sleep(100, signal);
  }
  return null;
}

async function setSwitch(sw, want, signal = null) {
  if (!sw || signal?.aborted) return null;
  const before = isOn(sw);
  if (before !== want) {
    sw.click();
    await sleep(400, signal);
  }
  return { before, after: isOn(sw) };
}

async function applyDanmakuSwitches(wantGift, wantLucky, signal = null) {
  const only = async (text, want) =>
    want === null || want === undefined
      ? null
      : setSwitch(await waitForDanmakuSwitch(text, 2000, signal), want, signal);
  return withPopup(
    DANMAKU_ICON,
    async () => ({
      gift: await only("送礼信息", wantGift),
      lucky: await only("福袋口令", wantLucky),
    }),
    signal
  );
}

async function applyEffectSwitch(want, signal = null) {
  return withPopup(
    GIFT_ICON,
    async () => setSwitch(await waitFor('[data-e2e="effect-switch"] > div', 2000, 100, signal), want, signal),
    signal
  );
}

export function mountCleanMode(ctx) {
  const { signal } = ctx;
  const hiddenCart = new Set();
  const hiddenShortTouch = new Set();
  let simpleBusy = false;
  let shortTouchObserver = null;
  let observedShortTouchEl = null;

  const hideCartNodes = () => {
    if (!ctx.getSettings().simpleMode) return;
    document.querySelectorAll('[data-e2e="yellowCart-container"], [data-e2e*="cart" i]').forEach((el) => {
      if (el.style.display !== "none") el.style.display = "none";
      hiddenCart.add(el);
    });
    document.querySelectorAll('.douyin-player [class*="ToolbarPlugin"] > div').forEach((item) => {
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

    if (s.simpleMode && s.autoLottery && root && typeof MutationObserver === "function") {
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

  const syncSimpleSwitches = async () => {
    if (simpleBusy || signal.aborted || !ctx.getSettings().simpleMode) return;
    if (!(await waitFor(DANMAKU_ICON, 15000, 300, signal)) || signal.aborted) return;
    simpleBusy = true;
    try {
      const dm = await applyDanmakuSwitches(false, false, signal);
      if (signal.aborted) return;
      const fx = await applyEffectSwitch(true, signal);
      if (signal.aborted) return;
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
    if (!prev || signal.aborted) return;
    if (!(await waitFor(DANMAKU_ICON, 15000, 300, signal)) || signal.aborted) return;
    await applyDanmakuSwitches(prev.gift, prev.lucky, signal);
    if (signal.aborted) return;
    if (prev.effect !== null && prev.effect !== undefined) {
      await applyEffectSwitch(!!prev.effect, signal);
    }
    if (!signal.aborted) ctx.setSetting("simpleRestore", null);
  };

  const applyHideGiftBar = () => {
    const on = !!ctx.getSettings().hideGiftBar;
    if (on) ctx.styles?.applyStyle?.(document.head, HIDE_GIFT_STYLE_ID, HIDE_GIFT_BAR_CSS);
    else ctx.styles?.removeStyle?.(document.head, HIDE_GIFT_STYLE_ID);
  };

  const applySimpleMode = ({ syncNative = true } = {}) => {
    const s = ctx.getSettings();
    const css = buildSimpleModeCss({
      simpleMode: !!s.simpleMode,
      autoLottery: !!s.autoLottery,
    });
    if (css) ctx.styles?.applyStyle?.(document.head, SIMPLE_STYLE_ID, css);
    else ctx.styles?.removeStyle?.(document.head, SIMPLE_STYLE_ID);

    if (s.simpleMode) {
      hideCartNodes();
    } else {
      unhideCartNodes();
    }
    refreshShortTouch();

    if (syncNative) {
      if (s.simpleMode) syncSimpleSwitches();
      else restoreSimpleSwitches();
    }
  };

  applyHideGiftBar();
  applySimpleMode({ syncNative: true });

  ctx.setInterval(() => {
    if (ctx.getSettings().simpleMode) {
      hideCartNodes();
      refreshShortTouch();
    }
  }, 1200);

  ctx.onSettingChange((key) => {
    if (signal.aborted) return;
    if (key === "hideGiftBar") {
      applyHideGiftBar();
    } else if (key === "simpleMode") {
      applySimpleMode({ syncNative: true });
    } else if (key === "autoLottery") {
      // 联动修复 BUG-1：开启/关闭自动抢福袋时立即切换 #ShortTouchLayout 隐藏策略，不重复触发原生浮层点击
      if (ctx.getSettings().simpleMode) {
        applySimpleMode({ syncNative: false });
      }
    }
  });

  ctx.onCleanup(() => {
    disconnectShortTouchObserver();
    unhideCartNodes();
    syncShortTouchVisibility(null, {
      simpleMode: false,
      autoLottery: false,
      hiddenSet: hiddenShortTouch,
    });
    ctx.styles?.removeStyle?.(document.head, SIMPLE_STYLE_ID);
    ctx.styles?.removeStyle?.(document.head, HIDE_GIFT_STYLE_ID);
  });
}
