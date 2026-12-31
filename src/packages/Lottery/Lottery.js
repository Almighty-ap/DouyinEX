import { sleep, toast } from "../../common/dom.js";
import { getSettings, onSettingChange } from "../../common/settings.js";
import { win } from "../../common/env.js";
import { chatSender } from "../../core/chatSender.js";
import {
  parseCountdownSeconds,
  parseConditionsFromText,
  evaluateLotteryEligibility,
  parseLotteryResultText,
  isCommentJoinButtonText,
  isDirectJoinButtonText,
  isFollowButtonText,
  isPaidButtonText,
} from "../../lib/lottery.js";

/**
 * 福袋 DOM 选择器分级表（决策 4A 去脆弱化）：
 * - `primary`：语义 / 结构 / ARIA / 稳定 ID 与 data-* 属性选择器（零随机哈希类名）
 * - `legacyFallback`：隔离存放的历史 Webpack 哈希类名兜底，仅在语义匹配未命中时使用
 */
export const SELECTORS = Object.freeze({
  primary: Object.freeze({
    shortTouch:
      '#ShortTouchLayout, .ShortTouchContainer, [data-e2e*="short-touch" i], [class*="ShortTouch"]',
    entryIcon:
      '[aria-label*="福袋"], [title*="福袋"], img[alt*="福袋"], [data-e2e*="lottery" i], [data-e2e*="lucky" i], [id*="lottery" i]',
    dialog:
      '#short_touch_land_lottery_land_userMain, [data-short-touch-landing="short_touch_land_lottery_land_userMain"], [data-short-touch-landing*="lottery"][data-short-touch-landing*="user"], #lottery_close_cotainer, [id*="lottery_close"]',
    semanticDialog: '[role="dialog"], [aria-modal="true"], [data-e2e*="lottery" i]',
    closeBtn:
      '[aria-label*="关闭"], [aria-label*="close" i], [title*="关闭"], [data-e2e*="close" i], button[class*="close" i], [role="button"][class*="close" i]',
    actionBtn: 'button, [role="button"], a',
    resultDialog:
      '#short_touch_land_lottery_land_result, [data-short-touch-landing="short_touch_land_lottery_land_result"], [data-short-touch-landing*="lottery"][data-short-touch-landing*="result"], [class*="lotteryDialog"], .lotteryDialog',
  }),
  legacyFallback: Object.freeze({
    // 以下 16 个随机哈希类名仅作最末级历史兼容兜底，严禁散落硬编码在业务逻辑中
    icon: ".dVxrjT_h, .LMUtLyr9",
    timer: ".ycjwPFJI, .VWPnhGkt, .qR53KhLu",
    closeBtn: '.hJ3SHYaQ, [id*="lottery_close"] .hJ3SHYaQ',
    alreadyJoined: ".UU67CvI1",
    actionBtn: '.QOARtY3v, [class*="QOARtY3v"]',
    reqItem: '.aMOCkQGL, [class*="aMOCkQGL"], .oojA302O',
    statusItem: '.q6Dj7eFU, [class*="q6Dj7eFU"]',
    resultDialog: ".HHKLyVbA.lotteryDialog, .HHkLyvba.lotteryDialog",
    resultText: '.EJpzW6yC, [class*="EJpzW6yC"]',
    resultBtn: '.QOARtY3v.VA93rNkB.U8EWGi24, [class*="lotteryDialog"] .QOARtY3v',
  }),
});

const POLL_MIN_MS = 2600;
const POLL_MAX_MS = 4800;
const DRAFT_RETRY_SEC = 10;
const ATTR_BACKOFF_STEPS_SEC = Object.freeze([15, 45, 120]);
const STRUCTURE_BACKOFF_MIN_SEC = 120;
const NON_LOTTERY_PROMO_RE =
  /小黄车|全部商品|商品|团购|优惠券|小游戏|下载|广告|小时榜|充值|会员|红包|PK|任务|宝箱|秒杀|拼团|投票|榜单|礼盒|心愿|赛事|竞猜|点歌|连麦|签到|特惠/i;
const PURE_COUNTDOWN_RE =
  /^(?:(?:倒计时|开奖)?\s*)?(?:\d{1,2}:)?\d{1,2}:[0-5]\d(?:\s*(?:后开奖)?)?$/;
const STATUS_BADGE_RE = /^(?:未达成|已达成|未完成|已完成)$/;
const JOINED_TEXT_RE = /^(?:已参与|等待开奖|已成功参与|参与成功|报名成功)$/;
const CLOSE_TEXT_RE = /^(?:关闭|×|✕|✖)$/;
const DISMISS_TEXT_RE = /^(?:知道了|我知道了|好的|确定)$/;

function showToast(ctx, msg, type = "info") {
  if (ctx?.eventBus?.listenerCount?.("ui:toast") > 0) {
    ctx.eventBus.emit("ui:toast", { message: msg, msg, text: msg, type });
    return;
  }
  toast(msg, type);
}

function getDefaultDoc() {
  return typeof document !== "undefined" ? document : null;
}

function safeQueryAll(root, selector) {
  if (!root || !selector || typeof root.querySelectorAll !== "function") return [];
  try {
    return Array.from(root.querySelectorAll(selector));
  } catch {
    return [];
  }
}

function getAttr(el, name) {
  if (!el) return "";
  if (typeof el.getAttribute === "function") return String(el.getAttribute(name) || "");
  if (el.attributes && name in el.attributes) return String(el.attributes[name] || "");
  return "";
}

function getText(el) {
  if (!el) return "";
  return String(el.innerText || el.textContent || "").trim();
}

function getChildren(el) {
  return Array.isArray(el?.children) ? el.children : Array.from(el?.children || []);
}

export function isVisibleElement(el) {
  if (!el || el.isConnected === false) return false;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    try {
      const s = window.getComputedStyle(el);
      if (s.display === "none" || s.visibility === "hidden" || Number(s.opacity) <= 0.05) {
        return false;
      }
    } catch {}
  } else {
    // 纯 Node Mock DOM 环境：逐级检查自身及祖先的 style.display/visibility
    let cur = el;
    while (cur) {
      if (cur.style) {
        if (cur.style.display === "none" || cur.style.visibility === "hidden") return false;
        if (cur.style.opacity !== undefined && cur.style.opacity !== "" && Number(cur.style.opacity) <= 0.05) {
          return false;
        }
      }
      cur = cur.parentElement || null;
    }
  }
  if (typeof el.getBoundingClientRect === "function") {
    const r = el.getBoundingClientRect();
    return r.width >= 8 && r.height >= 8;
  }
  return true;
}

function queryVisible(selector, root, isVisible = isVisibleElement) {
  for (const el of safeQueryAll(root, selector)) {
    if (isVisible(el)) return el;
  }
  return null;
}

/** 在元素包围盒 `[25%, 75%]` 安全内区随机化点击坐标，避免 100% 几何中心固定点 */
export function computeJitteredClickPoint(rect, rng = Math.random) {
  const left = Number(rect?.left) || 0;
  const top = Number(rect?.top) || 0;
  const width = Math.max(0, Number(rect?.width) || 0);
  const height = Math.max(0, Number(rect?.height) || 0);
  const rx = 0.25 + Math.min(1, Math.max(0, Number(rng()) || 0)) * 0.5;
  const ry = 0.25 + Math.min(1, Math.max(0, Number(rng()) || 0)) * 0.5;
  return {
    clientX: left + width * rx,
    clientY: top + height * ry,
  };
}

export function dispatchClick(el, { rng = Math.random } = {}) {
  if (!el) return false;
  const r = typeof el.getBoundingClientRect === "function"
    ? el.getBoundingClientRect()
    : { left: 0, top: 0, width: 0, height: 0 };
  const { clientX, clientY } = computeJitteredClickPoint(r, rng);
  const opts = {
    bubbles: true,
    cancelable: true,
    // 油猴沙箱里的 window 不是页面真实 Window，必须用 unsafeWindow（win）
    view: win,
    clientX,
    clientY,
  };
  const fire = (Ctor, type) => {
    try {
      el.dispatchEvent(new Ctor(type, opts));
    } catch {}
  };
  if (typeof PointerEvent === "function") fire(PointerEvent, "pointerdown");
  if (typeof MouseEvent === "function") {
    fire(MouseEvent, "mousedown");
    if (typeof PointerEvent === "function") fire(PointerEvent, "pointerup");
    fire(MouseEvent, "mouseup");
  }
  if (typeof el.click === "function") el.click();
  return true;
}

/** 从容器内提取倒计时秒数：优先语义叶节点，再走历史兜底与文本正则 */
export function getCountdownSec(root, { isVisible = isVisibleElement } = {}) {
  if (!root) return null;

  for (const el of safeQueryAll(root, 'span, div, p, time, [aria-label*="倒计时"]')) {
    if (!isVisible(el)) continue;
    const aria = getAttr(el, "aria-label");
    if (aria) {
      const fromAria = parseCountdownSeconds(aria);
      if (fromAria !== null) return fromAria;
    }
    if (getChildren(el).length === 0) {
      const sec = parseCountdownSeconds(el.textContent);
      if (sec !== null) return sec;
    }
  }

  for (const el of safeQueryAll(root, SELECTORS.legacyFallback.timer)) {
    if (!isVisible(el)) continue;
    const sec = parseCountdownSeconds(el.textContent);
    if (sec !== null) return sec;
  }

  const m = String(root.textContent || "").match(/\b(?:\d{1,2}:)?\d{1,2}:[0-5]\d\b/);
  return m ? parseCountdownSeconds(m[0]) : null;
}

function hasIconInside(el) {
  const tag = String(el?.tagName || "").toUpperCase();
  if (tag === "IMG" || tag === "SVG") return true;
  return safeQueryAll(el, "img, svg").length > 0;
}

function promoteToClickableCard(hit, container, isVisible) {
  if (!hit) return null;
  let cur = hit;
  // 若命中节点是纯 img/svg 或不含倒计时，沿父级在容器内向上寻找可点击卡片锚点
  while (cur && cur !== container && cur.parentElement && cur.parentElement !== container) {
    const tag = String(cur.tagName || "").toUpperCase();
    const secHere = getCountdownSec(cur, { isVisible });
    if (tag !== "IMG" && tag !== "SVG" && secHere !== null) return cur;
    const parent = cur.parentElement;
    if (!isVisible(parent)) break;
    // 若父级已混入其他非福袋推广文案，停止上爬
    if (NON_LOTTERY_PROMO_RE.test(getText(parent)) && !/福袋/.test(getText(cur))) break;
    cur = parent;
  }
  return cur;
}

/**
 * 查找直播间内可见的福袋入口按钮：
 * 1. 优先在 `#ShortTouchLayout` 等语义短触容器内按 aria/alt/data-* 属性匹配；
 * 2. 其次按「含图标 + 含有效倒计时 + 非推广词 + (含"福袋"或纯倒计时文本)」结构启发式匹配；
 * 3. 最末回退至 `SELECTORS.legacyFallback.icon`。
 */
export function findLotteryEntry({
  doc = getDefaultDoc(),
  isVisible = isVisibleElement,
  skipEntry = null,
} = {}) {
  if (!doc) return null;
  const shouldSkip = (el, strategy) =>
    typeof skipEntry === "function" ? !!skipEntry(el, strategy) : false;
  const containers = safeQueryAll(doc, SELECTORS.primary.shortTouch).filter(isVisible);

  // 策略 1：短触容器内语义属性匹配（aria-label / alt / title / data-e2e / id）
  for (const container of containers) {
    for (const rawHit of safeQueryAll(container, SELECTORS.primary.entryIcon)) {
      if (!isVisible(rawHit)) continue;
      const card = promoteToClickableCard(rawHit, container, isVisible);
      if (!card || !isVisible(card) || shouldSkip(card, "semantic-attr")) continue;
      const sec =
        getCountdownSec(card, { isVisible }) ?? getCountdownSec(container, { isVisible });
      if (sec !== null) return { el: card, remainingSeconds: sec, strategy: "semantic-attr" };
    }
  }

  // 策略 2：短触容器内结构启发式（可见卡片含图标 + 有效倒计时 + 非推广词，且文本必须含"福袋"或为纯倒计时）
  for (const container of containers) {
    const candidates = safeQueryAll(container, '[role="button"], button, a, div').filter(isVisible);
    let best = null;
    for (const el of candidates) {
      if (shouldSkip(el, "semantic-structure")) continue;
      if (!hasIconInside(el)) continue;
      const txt = getText(el);
      if (!txt || txt.length > 48 || NON_LOTTERY_PROMO_RE.test(txt)) continue;
      const hasLotteryWord = /福袋/.test(txt);
      if (!hasLotteryWord && !PURE_COUNTDOWN_RE.test(txt)) continue;
      const sec = getCountdownSec(el, { isVisible });
      if (sec === null) continue;
      const score =
        (hasLotteryWord ? 100 : 0) +
        (getAttr(el, "role") === "button" || String(el.tagName || "").toUpperCase() === "BUTTON" ? 20 : 0) -
        safeQueryAll(el, "*").length;
      if (!best || score > best.score) {
        best = { el, remainingSeconds: sec, score };
      }
    }
    if (best) {
      return {
        el: best.el,
        remainingSeconds: best.remainingSeconds,
        strategy: "semantic-structure",
      };
    }
  }

  // 策略 3：历史哈希类名兜底
  const scopes = containers.length > 0 ? [...containers, doc] : [doc];
  for (const scope of scopes) {
    for (const rawEl of safeQueryAll(scope, SELECTORS.legacyFallback.icon)) {
      if (!isVisible(rawEl)) continue;
      const inner = queryVisible(".dVxrjT_h", rawEl, isVisible) || rawEl;
      if (shouldSkip(inner, "legacy-fallback")) continue;
      const sec =
        getCountdownSec(inner, { isVisible }) ??
        (scope !== doc ? getCountdownSec(scope, { isVisible }) : null);
      if (sec !== null) return { el: inner, remainingSeconds: sec, strategy: "legacy-fallback" };
    }
  }

  return null;
}

function isResultDialogNode(el) {
  if (!el) return false;
  if (
    el.id === "short_touch_land_lottery_land_result" ||
    getAttr(el, "data-short-touch-landing") === "short_touch_land_lottery_land_result"
  ) {
    return true;
  }
  if (typeof el.closest === "function" && el.closest("#short_touch_land_lottery_land_result")) {
    return true;
  }
  if (
    safeQueryAll(
      el,
      '#short_touch_land_lottery_land_result, [data-short-touch-landing*="lottery_land_result"], .lotteryDialog, [class*="lotteryDialog"]'
    ).length > 0
  ) {
    return true;
  }
  const txt = getText(el);
  if (txt && !/参与条件|未达成|已达成/.test(txt)) {
    const parsed = parseLotteryResultText(txt);
    if (parsed && (parsed.status === "won" || parsed.status === "lost") && /福袋|抽中|中奖|开奖/.test(txt)) {
      return true;
    }
  }
  return false;
}

/** 查找可见的福袋参与弹窗：先匹配稳定 ID/data-*，再匹配语义 `[role="dialog"]` */
export function findParticipationDialog({ doc = getDefaultDoc(), isVisible = isVisibleElement } = {}) {
  if (!doc) return null;

  for (const el of safeQueryAll(doc, SELECTORS.primary.dialog)) {
    if (!isVisible(el) || isResultDialogNode(el)) continue;
    return el;
  }

  for (const el of safeQueryAll(doc, SELECTORS.primary.semanticDialog)) {
    if (!isVisible(el) || isResultDialogNode(el)) continue;
    const txt = getText(el);
    if (/参与条件/.test(txt) || (/福袋/.test(txt) && (/倒计时|开奖|参与|评论|未达成|已达成|已参与/.test(txt)))) {
      return el;
    }
  }

  return null;
}

/** 判定弹窗是否已显示「已参与 / 等待开奖」状态 */
export function isAlreadyJoinedModal(dialog, { isVisible = isVisibleElement } = {}) {
  if (!dialog) return false;

  for (const el of safeQueryAll(dialog, 'div, span, p, button, [role="button"]')) {
    if (!isVisible(el)) continue;
    const t = getText(el);
    if (JOINED_TEXT_RE.test(t) || /已参与/.test(getAttr(el, "aria-label"))) {
      return true;
    }
  }

  const legacyJoined = queryVisible(SELECTORS.legacyFallback.alreadyJoined, dialog, isVisible);
  if (legacyJoined && /已参与|等待开奖|参与成功/.test(getText(legacyJoined))) return true;
  return false;
}

/**
 * 提取参与条件列表：
 * 1. 优先沿语义状态角标（`未达成`/`已达成`/`未完成`/`已完成`）向上 1–2 层定位条件行；
 * 2. 未命中时回退至历史类名选择器；
 * 3. 最终回退至弹窗纯文本正则解析。
 */
export function extractModalConditions(dialog, { isVisible = isVisibleElement } = {}) {
  if (!dialog) return [];
  const list = [];
  const seen = new Set();

  // 策略 1：语义状态叶节点结构提取（零哈希类名）
  for (const statusEl of safeQueryAll(dialog, "span, div, p, strong, em")) {
    if (!isVisible(statusEl) || getChildren(statusEl).length > 0) continue;
    const status = getText(statusEl);
    if (!STATUS_BADGE_RE.test(status)) continue;

    let row = statusEl.parentElement;
    if (row && row !== dialog && getText(row) === status && row.parentElement && row.parentElement !== dialog) {
      row = row.parentElement;
    }
    if (!row || row === dialog) continue;

    const rawRowText = getText(row);
    const requirement = rawRowText.replace(status, "").replace(/\s+/g, " ").trim();
    if (!requirement || requirement === "参与条件" || requirement.length > 120) continue;
    const key = `${requirement}|${status}`;
    if (!seen.has(key)) {
      seen.add(key);
      list.push({ requirement, status });
    }
  }
  if (list.length > 0) return list;

  // 策略 2：历史类名兜底
  for (const reqEl of safeQueryAll(dialog, SELECTORS.legacyFallback.reqItem)) {
    if (!isVisible(reqEl)) continue;
    const statusEl =
      queryVisible(SELECTORS.legacyFallback.statusItem, reqEl, isVisible) ||
      (reqEl.parentElement
        ? queryVisible(SELECTORS.legacyFallback.statusItem, reqEl.parentElement, isVisible)
        : null);
    if (statusEl) {
      const status = getText(statusEl);
      const requirement = getText(reqEl).replace(status, "").trim();
      const key = `${requirement}|${status}`;
      if (requirement && !seen.has(key)) {
        seen.add(key);
        list.push({ requirement, status });
      }
    }
  }
  if (list.length > 0) return list;

  // 策略 3：纯文本兜底
  return parseConditionsFromText(getText(dialog));
}

function isFreeActionText(t) {
  return isCommentJoinButtonText(t) || isDirectJoinButtonText(t) || isFollowButtonText(t);
}

/**
 * 查找弹窗主操作按钮（语义优先；同时保留对付费按钮的识别以便上层付费闸门严格拦截）。
 */
export function findModalActionButton(dialog, { isVisible = isVisibleElement } = {}) {
  if (!dialog) return null;

  // 策略 1：语义 button / [role="button"] / a
  const semanticBtns = safeQueryAll(dialog, SELECTORS.primary.actionBtn).filter(isVisible);
  for (const btn of semanticBtns) {
    if (isFreeActionText(getText(btn))) return btn;
  }
  for (const btn of semanticBtns) {
    if (isPaidButtonText(getText(btn))) return btn;
  }

  // 策略 2：自定义可点击 div/span（最深匹配优先，避免命中整块弹窗容器）
  const leafCandidates = safeQueryAll(dialog, "div, span")
    .filter(isVisible)
    .filter((el) => {
      const t = getText(el);
      return t.length > 0 && t.length <= 30 && safeQueryAll(el, 'button, [role="button"]').length === 0;
    });

  let freeLeaf = null;
  let paidLeaf = null;
  for (const el of leafCandidates) {
    const t = getText(el);
    const childCount = safeQueryAll(el, "*").length;
    if (isFreeActionText(t)) {
      if (!freeLeaf || childCount < freeLeaf.childCount) freeLeaf = { el, childCount };
    } else if (isPaidButtonText(t)) {
      if (!paidLeaf || childCount < paidLeaf.childCount) paidLeaf = { el, childCount };
    }
  }
  if (freeLeaf) return freeLeaf.el;
  if (paidLeaf) return paidLeaf.el;

  // 策略 3：历史类名兜底
  const legacyBtn = queryVisible(SELECTORS.legacyFallback.actionBtn, dialog, isVisible);
  if (legacyBtn && !queryVisible('button, [role="button"]', legacyBtn, isVisible)) {
    return legacyBtn;
  }
  return null;
}

/** 查找弹窗关闭按钮（语义 aria/title/文案优先，最末走历史哈希类兜底） */
export function findDialogCloseButton(
  dialog,
  { doc = getDefaultDoc(), isVisible = isVisibleElement } = {}
) {
  const scopes = dialog ? [dialog, doc].filter(Boolean) : [doc].filter(Boolean);

  for (const scope of scopes) {
    const semantic = queryVisible(SELECTORS.primary.closeBtn, scope, isVisible);
    if (semantic) return semantic;

    for (const el of safeQueryAll(scope, 'button, [role="button"], div, span')) {
      if (!isVisible(el) || getChildren(el).length > 1) continue;
      const label = (getAttr(el, "aria-label") || getText(el)).trim();
      if (CLOSE_TEXT_RE.test(label)) return el;
    }
  }

  for (const scope of scopes) {
    const legacy = queryVisible(SELECTORS.legacyFallback.closeBtn, scope, isVisible);
    if (legacy) return legacy;
  }
  return null;
}

function closeLotteryDialog(dialog, { doc = getDefaultDoc(), rng = Math.random } = {}) {
  const closeBtn = findDialogCloseButton(dialog, { doc });
  if (closeBtn) {
    dispatchClick(closeBtn, { rng });
    return true;
  }
  return false;
}

/** 查找开奖结果弹窗（语义 ID / [role="dialog"] 优先，历史哈希类兜底） */
export function findResultDialog({ doc = getDefaultDoc(), isVisible = isVisibleElement } = {}) {
  if (!doc) return null;

  const direct = queryVisible(SELECTORS.primary.resultDialog, doc, isVisible);
  if (direct) return direct;

  for (const el of safeQueryAll(doc, SELECTORS.primary.semanticDialog)) {
    if (!isVisible(el)) continue;
    const txt = getText(el);
    if (!txt || /参与条件/.test(txt)) continue;
    const parsed = parseLotteryResultText(txt);
    if (parsed && (parsed.status === "won" || parsed.status === "lost") && /福袋|抽中|中奖|开奖/.test(txt)) {
      return el;
    }
  }

  return queryVisible(SELECTORS.legacyFallback.resultDialog, doc, isVisible);
}

/** 查找开奖未中奖弹窗的「知道了」关闭按钮 */
export function findResultDismissButton(resultDialog, { isVisible = isVisibleElement } = {}) {
  if (!resultDialog) return null;

  for (const el of safeQueryAll(resultDialog, 'button, [role="button"]')) {
    if (isVisible(el) && DISMISS_TEXT_RE.test(getText(el))) return el;
  }
  for (const el of safeQueryAll(resultDialog, "div, span")) {
    if (isVisible(el) && getChildren(el).length === 0 && DISMISS_TEXT_RE.test(getText(el))) {
      return el;
    }
  }
  return queryVisible(SELECTORS.legacyFallback.resultBtn, resultDialog, isVisible);
}

/**
 * 挂载自动抢免费福袋模块（所有轮询与延时均严格绑定 ctx.signal / ctx.setTimeout，零 SPA 泄漏）：
 * - 使用 2600–4800ms 抖动递归 `setTimeout` 替代固定 3000ms `setInterval`；
 * - 弹窗未出现时立即对目标元素（`WeakMap`）与文本签名施加退避冷却，彻底杜绝误点死循环；
 * - 若因用户草稿活跃（`draft_active`）导致口令发送跳过，按 ~10s 短重试而非整轮锁定。
 */
export function mountLottery(ctx) {
  const signal = ctx?.signal || null;
  const doc = ctx?.doc || getDefaultDoc();
  const readSettings = ctx?.getSettings || getSettings;
  const sender = ctx?.chatSender || chatSender;
  const rng = typeof ctx?.rng === "function" ? ctx.rng : Math.random;
  const nowFn = typeof ctx?.now === "function" ? ctx.now : () => Date.now();
  const sleepFn = typeof ctx?.sleepFn === "function" ? ctx.sleepFn : sleep;
  const setTimer = typeof ctx?.setTimeout === "function" ? ctx.setTimeout : (fn, ms) => setTimeout(fn, ms);
  const clearTimer =
    typeof ctx?.clearTimeout === "function" ? ctx.clearTimeout : (id) => clearTimeout(id);
  const pollMinMs = Number.isFinite(Number(ctx?.pollMinMs)) ? Number(ctx.pollMinMs) : POLL_MIN_MS;
  const pollMaxMs = Number.isFinite(Number(ctx?.pollMaxMs)) ? Number(ctx.pollMaxMs) : POLL_MAX_MS;
  const dialogTimeoutMs = Number.isFinite(Number(ctx?.dialogTimeoutMs))
    ? Number(ctx.dialogTimeoutMs)
    : 3500;

  let nextTimer = null;
  let pollingActive = false;
  let processing = false;
  let cooldownUntil = 0;
  let lastResultSig = "";

  // 入口点击失败退避表（元素 WeakMap + 文本签名 Map，应对 React 重建节点）
  const failedByElement = new WeakMap(); // el -> { misses, blockedUntil }
  const failedBySignature = new Map(); // sig -> { misses, blockedUntil }

  const computeEntrySignature = (el, strategy) => {
    const normalizedText = getText(el).replace(/\d/g, "#").slice(0, 48);
    const cls = getAttr(el, "class").slice(0, 48);
    const aria = getAttr(el, "aria-label").slice(0, 32);
    return `${strategy}|${normalizedText}|${aria}|${cls}`;
  };

  const isEntryBackedOff = (el, strategy) => {
    const ts = nowFn();
    const elState = el ? failedByElement.get(el) : null;
    if (elState && ts < elState.blockedUntil) return true;
    const sig = computeEntrySignature(el, strategy);
    const sigState = failedBySignature.get(sig);
    if (sigState) {
      if (ts < sigState.blockedUntil) return true;
      failedBySignature.delete(sig);
    }
    return false;
  };

  const recordEntryMiss = (entry) => {
    const ts = nowFn();
    const el = entry?.el;
    const strategy = entry?.strategy || "semantic-structure";
    const sig = computeEntrySignature(el, strategy);
    const prevMisses = Math.max(
      el ? failedByElement.get(el)?.misses || 0 : 0,
      failedBySignature.get(sig)?.misses || 0
    );
    const misses = prevMisses + 1;

    let backoffSec;
    if (strategy === "semantic-structure") {
      // 启发式策略未弹出福袋弹窗时，至少压制 120s 或整轮剩余倒计时
      const rem = Number(entry?.remainingSeconds) || 0;
      backoffSec = Math.max(STRUCTURE_BACKOFF_MIN_SEC, rem + 5);
    } else {
      const idx = Math.min(ATTR_BACKOFF_STEPS_SEC.length - 1, misses - 1);
      backoffSec = ATTR_BACKOFF_STEPS_SEC[idx];
    }

    const state = { misses, blockedUntil: ts + backoffSec * 1000 };
    if (el) failedByElement.set(el, state);
    failedBySignature.set(sig, state);
    while (failedBySignature.size > 64) {
      failedBySignature.delete(failedBySignature.keys().next().value);
    }
    // 同步施加短暂全局冷却，防止无其他入口时高频空转
    cooldownUntil = Math.max(cooldownUntil, ts + Math.min(backoffSec, 15) * 1000);
  };

  const clearEntryMiss = (entry) => {
    if (!entry?.el) return;
    failedByElement.delete(entry.el);
    failedBySignature.delete(computeEntrySignature(entry.el, entry.strategy || ""));
  };

  const nextPollDelay = () => {
    const span = Math.max(0, pollMaxMs - pollMinMs);
    return Math.round(pollMinMs + Math.min(1, Math.max(0, Number(rng()) || 0)) * span);
  };

  const jitterSleep = (baseMs) => {
    const factor = 0.85 + Math.min(1, Math.max(0, Number(rng()) || 0)) * 0.3;
    return sleepFn(Math.max(20, Math.round(baseMs * factor)), signal);
  };

  const clearTimers = () => {
    if (nextTimer !== null && nextTimer !== undefined) {
      clearTimer(nextTimer);
      nextTimer = null;
    }
  };

  const scheduleNextTick = (delayMs = nextPollDelay()) => {
    if (!pollingActive || signal?.aborted || nextTimer !== null) return;
    nextTimer = setTimer(() => {
      nextTimer = null;
      runTick();
    }, delayMs);
  };

  const sendLotteryComment = async (phrase) => {
    if (!phrase || signal?.aborted) return { ok: false, reason: "empty" };
    const opts = {
      record: false,
      source: "lottery",
      allowExpand: false,
      respectDraft: true,
    };
    if (typeof sender?.sendChatDetailed === "function") {
      const res = await sender.sendChatDetailed(phrase, opts);
      return { ok: !!res?.ok, reason: res?.reason || null };
    }
    const ok = await sender.sendChat(phrase, opts);
    return { ok: !!ok, reason: ok ? null : "send_failed" };
  };

  const waitForDialog = async (timeout = dialogTimeoutMs) => {
    const end = nowFn() + timeout;
    while (nowFn() < end) {
      if (signal?.aborted) return null;
      const d = findParticipationDialog({ doc });
      if (d) {
        await jitterSleep(350);
        return signal?.aborted ? null : d;
      }
      await jitterSleep(200);
    }
    return null;
  };

  const handleResultModal = async () => {
    const resultDialog = findResultDialog({ doc });
    if (!resultDialog) return false;

    const textEl =
      queryVisible(SELECTORS.legacyFallback.resultText, resultDialog) || resultDialog;
    const parsed = parseLotteryResultText(getText(textEl));
    if (!parsed) return false;

    const sig = `${parsed.status}:${parsed.text.slice(0, 30)}`;
    if (sig !== lastResultSig) {
      lastResultSig = sig;
      if (parsed.status === "won") {
        showToast(ctx, "🎉 恭喜抽中福袋！请留意直播间领奖提示", "success");
      }
    }

    cooldownUntil = 0;

    // 未中奖时自动点掉【知道了】或关闭按钮；中奖时保留弹窗以免错过领奖/地址填写入口
    if (parsed.status === "lost") {
      const knowBtn = findResultDismissButton(resultDialog);
      if (knowBtn) dispatchClick(knowBtn, { rng });
      else closeLotteryDialog(resultDialog, { doc, rng });
      await jitterSleep(200);
    }
    return true;
  };

  const executeJoin = async (dialog, decision) => {
    const actionBtn = findModalActionButton(dialog);
    const btnText = actionBtn ? getText(actionBtn) : "";

    // 二次付费硬闸门
    if (isPaidButtonText(btnText)) return { ok: false, reason: "paid_blocked" };

    if (decision.action === "follow_then_join") {
      if (!actionBtn) return { ok: false, reason: "no_button" };
      dispatchClick(actionBtn, { rng });
      await jitterSleep(700);
      if (signal?.aborted) return { ok: false, reason: "aborted" };
      const refreshedDialog = findParticipationDialog({ doc }) || dialog;
      if (isAlreadyJoinedModal(refreshedDialog)) return { ok: true, reason: null };
      const nextBtn = findModalActionButton(refreshedDialog);
      const nextText = nextBtn ? getText(nextBtn) : "";
      if (nextBtn && !isPaidButtonText(nextText)) {
        dispatchClick(nextBtn, { rng });
        await jitterSleep(500);
      }
      if (signal?.aborted) return { ok: false, reason: "aborted" };
      if (isAlreadyJoinedModal(refreshedDialog)) return { ok: true, reason: null };
      if (decision.command) {
        return await sendLotteryComment(decision.command);
      }
      return { ok: false, reason: "join_unconfirmed" };
    }

    // join_comment 或 join_direct：优先点击弹窗内一键评论/参与按钮
    if (actionBtn) {
      dispatchClick(actionBtn, { rng });
      await jitterSleep(550);
      if (signal?.aborted) return { ok: false, reason: "aborted" };
      const currentDialog = findParticipationDialog({ doc });
      if (!currentDialog || isAlreadyJoinedModal(currentDialog)) {
        return { ok: true, reason: null };
      }
    }

    // 兜底：若存在明确口令且弹窗按钮未能完成参与，经 ctx.chatSender（record:false + 草稿礼让）发送
    if (decision.action === "join_comment" && decision.command) {
      const sendRes = await sendLotteryComment(decision.command);
      if (!sendRes.ok || signal?.aborted) return sendRes;
      await jitterSleep(450);
      if (signal?.aborted) return { ok: false, reason: "aborted" };
      const currentDialog = findParticipationDialog({ doc });
      if (currentDialog && !isAlreadyJoinedModal(currentDialog)) {
        const retryBtn = findModalActionButton(currentDialog);
        if (retryBtn && !isPaidButtonText(getText(retryBtn))) {
          dispatchClick(retryBtn, { rng });
          await jitterSleep(400);
        }
      }
      return { ok: true, reason: null };
    }

    return { ok: false, reason: "join_failed" };
  };

  const runTick = async () => {
    const s = readSettings();
    if (signal?.aborted || !s.autoLottery || processing) {
      if (pollingActive && !signal?.aborted && s.autoLottery) scheduleNextTick();
      return;
    }

    processing = true;
    try {
      if (await handleResultModal()) return;
      if (signal?.aborted || nowFn() < cooldownUntil) return;

      let dialog = findParticipationDialog({ doc });
      let entrySec = null;

      if (!dialog) {
        const entry = findLotteryEntry({
          doc,
          skipEntry: isEntryBackedOff,
        });
        if (!entry) return;
        entrySec = entry.remainingSeconds;
        dispatchClick(entry.el, { rng });
        dialog = await waitForDialog();
        if (signal?.aborted) return;
        if (!dialog) {
          recordEntryMiss(entry);
          return;
        }
        clearEntryMiss(entry);
      }

      const modalSec = getCountdownSec(dialog) ?? entrySec;
      const alreadyJoined = isAlreadyJoinedModal(dialog);
      const conditions = extractModalConditions(dialog);
      const actionBtn = findModalActionButton(dialog);
      const buttonText = actionBtn ? getText(actionBtn) : "";

      const decision = evaluateLotteryEligibility({
        conditions,
        alreadyJoined,
        buttonText,
        allowFollow: !!s.autoLotteryFollow,
        remainingSeconds: modalSec,
      });

      const lockRound = (sec) => {
        const waitSec = sec && sec > 0 ? sec + 2 : 45;
        cooldownUntil = nowFn() + waitSec * 1000;
      };

      if (decision.action === "already_joined" || decision.action === "skip") {
        closeLotteryDialog(dialog, { doc, rng });
        lockRound(modalSec);
        return;
      }

      if (decision.action === "wait_watch") {
        closeLotteryDialog(dialog, { doc, rng });
        cooldownUntil = nowFn() + (decision.retryDelaySec || 30) * 1000;
        return;
      }

      if (
        decision.action === "join_comment" ||
        decision.action === "join_direct" ||
        decision.action === "follow_then_join"
      ) {
        const joinRes = await executeJoin(dialog, decision);
        if (signal?.aborted) return;
        const afterDialog = findParticipationDialog({ doc });
        if (afterDialog) closeLotteryDialog(afterDialog, { doc, rng });

        if (!joinRes.ok && joinRes.reason === "draft_active") {
          // 用户正在输入草稿导致发送礼让：10s 后重试，不锁整轮倒计时
          cooldownUntil = nowFn() + DRAFT_RETRY_SEC * 1000;
          return;
        }

        lockRound(modalSec);
        if (joinRes.ok) {
          showToast(
            ctx,
            decision.command
              ? `已自动参与福袋（口令：${decision.command}）`
              : "已自动参与免费福袋",
            "success"
          );
        }
      }
    } catch {
      // 忽略单次 DOM 异常，等待下一轮抖动轮询
    } finally {
      processing = false;
      if (pollingActive && !signal?.aborted && readSettings().autoLottery) {
        scheduleNextTick();
      }
    }
  };

  const startPolling = () => {
    if (signal?.aborted || pollingActive) return;
    pollingActive = true;
    scheduleNextTick(nextPollDelay());
  };

  const stopPolling = () => {
    pollingActive = false;
    clearTimers();
    cooldownUntil = 0;
  };

  if (readSettings().autoLottery) startPolling();

  const onSetting = (key, val) => {
    if (signal?.aborted) return;
    if (key === "autoLottery") {
      if (val) startPolling();
      else stopPolling();
    } else if (key === "autoLotteryFollow" && val) {
      cooldownUntil = 0;
    }
  };

  if (ctx?.onSettingChange) {
    ctx.onSettingChange(onSetting);
  } else {
    const unsub = onSettingChange(onSetting);
    signal?.addEventListener?.("abort", unsub, { once: true });
  }

  ctx?.onCleanup?.(() => {
    stopPolling();
  });

  if (ctx?._exposeTestApi) {
    ctx._exposeTestApi({
      runTick,
      getCooldownUntil: () => cooldownUntil,
      isEntryBackedOff,
    });
  }

  return stopPolling;
}

/** 向后兼容旧启动入口 */
export function initLottery() {
  return mountLottery(null);
}
