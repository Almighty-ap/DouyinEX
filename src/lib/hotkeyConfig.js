/**
 * 纯逻辑工具库（零 DOM / GM / CSS / virtual:dyex-modules 依赖）：
 * - 全局快捷键规范化、默认安全 `Alt+*` 映射表、抖音原生单键冲突检测与用户改键冲突分析
 * - CleanPurify 分级净化 CSS 构造器（保留 BUG-1 `#ShortTouchLayout` 福袋保护与礼物特效 `visibility: hidden` 约束）
 * - F036 被动登录提示分类器与 `protectedRoomContent` 严格保护守卫
 * - F030 下播自动跳房倒计时浮层语义识别与取消按钮提取器
 */

const MOD_ORDER = ["Ctrl", "Alt", "Shift", "Meta"];
const MOD_ALIASES = {
  ctrl: "Ctrl",
  control: "Ctrl",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
  win: "Meta",
};

const KEY_ALIASES = {
  esc: "Escape",
  escape: "Escape",
  space: "Space",
  " ": "Space",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  left: "ArrowLeft",
  arrowleft: "ArrowLeft",
  right: "ArrowRight",
  arrowright: "ArrowRight",
  up: "ArrowUp",
  arrowup: "ArrowUp",
  down: "ArrowDown",
  arrowdown: "ArrowDown",
  plus: "Plus",
  "+": "Plus",
  add: "Plus",
  numpadadd: "Plus",
  minus: "-",
};

function tokenizeCombo(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed === "+") return ["Plus"];
  const normalizedRaw = /\+\s*\+$/.test(trimmed)
    ? trimmed.replace(/\+\s*\+$/, "+Plus")
    : trimmed;
  return normalizedRaw
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
}

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** 抖音直播间原生单键快捷键（默认快捷键严禁与之碰撞；含 C3 实测确认的 R/U/D/G） */
export const DOUYIN_NATIVE_HOTKEYS = Object.freeze([
  "Space",
  "H",
  "Y",
  "B",
  "M",
  "R",
  "U",
  "D",
  "G",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
]);

const DOUYIN_NATIVE_SET = new Set(DOUYIN_NATIVE_HOTKEYS);

const DOUYIN_NATIVE_LABELS = Object.freeze({
  Space: "播放/暂停",
  H: "切换全屏",
  Y: "切换网页全屏",
  B: "切换弹幕显示",
  M: "切换静音",
  R: "刷新直播流",
  U: "开启小窗模式",
  D: "屏幕旋转",
  G: "关注主播",
  ArrowUp: "切换上一直播间/调大音量",
  ArrowDown: "切换下一直播间/调小音量",
  ArrowLeft: "快退/原生方向键",
  ArrowRight: "快进/原生方向键",
});

/** DouyinEX 内置 7 组安全 `Alt+*` 默认快捷键 */
export const DEFAULT_HOTKEYS = Object.freeze([
  Object.freeze({
    id: "dyex:panel-toggle",
    defaultKey: "Alt+P",
    label: "打开 / 关闭设置面板",
    description: "在直播间或非房间页随时呼出/收起 DouyinEX 设置中心",
    scope: "global",
    order: 10,
  }),
  Object.freeze({
    id: "dyex:toggle-web-full",
    defaultKey: "Alt+W",
    label: "切换网页全屏",
    description: "在直播间进入或退出网页全屏模式",
    scope: "room",
    order: 20,
  }),
  Object.freeze({
    id: "dyex:toggle-fullscreen",
    defaultKey: "Alt+F",
    label: "切换完全全屏",
    description: "在直播间进入或退出浏览器全屏模式",
    scope: "room",
    order: 30,
  }),
  Object.freeze({
    id: "dyex:apply-quality",
    defaultKey: "Alt+Q",
    label: "立即切最高 / 偏好画质",
    description: "按偏好画质或当前最高免登录档位立即切换清晰度",
    scope: "room",
    order: 40,
  }),
  Object.freeze({
    id: "dyex:sync-live",
    defaultKey: "Alt+R",
    label: "同步直播流时间",
    description: "立即追平至直播最新缓冲画面",
    scope: "room",
    order: 50,
  }),
  Object.freeze({
    id: "dyex:toggle-mute",
    defaultKey: "Alt+M",
    label: "静音 / 取消静音",
    description: "切换当前直播间 <video> 静音状态",
    scope: "room",
    order: 60,
  }),
  Object.freeze({
    id: "dyex:toggle-simple-mode",
    defaultKey: "Alt+D",
    label: "切换简洁模式",
    description: "一键开启或关闭直播间简洁净化模式",
    scope: "room",
    order: 70,
  }),
]);

function normalizeKeyToken(raw) {
  const token = String(raw || "").trim();
  if (!token) return "";
  const lower = token.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  if (/^key([a-z])$/i.test(token)) return token.slice(3).toUpperCase();
  if (/^digit([0-9])$/i.test(token)) return token.slice(5);
  if (/^f([1-9]|1[0-2])$/i.test(token)) return token.toUpperCase();
  if (token.length === 1) return token.toUpperCase();
  return token;
}

/** 将快捷键组合字符串标准化为 `Ctrl+Alt+Shift+Meta+<Key>`；空或仅含修饰键时返回 `""` */
export function normalizeHotkeyCombo(combo) {
  if (!combo || typeof combo !== "string") return "";
  if (combo === " ") return "Space";
  const parts = tokenizeCombo(combo);
  if (!parts.length) return "";

  const mods = new Set();
  let mainKey = "";
  for (const part of parts) {
    const mod = MOD_ALIASES[part.toLowerCase()];
    if (mod) {
      mods.add(mod);
    } else {
      mainKey = normalizeKeyToken(part);
    }
  }
  if (!mainKey) return "";

  const orderedMods = MOD_ORDER.filter((m) => mods.has(m));
  return [...orderedMods, mainKey].join("+");
}

/** 解析组合键结构 */
export function parseHotkeyCombo(combo) {
  const normalized = normalizeHotkeyCombo(combo);
  if (!normalized) {
    return { valid: false, normalized: "", modifiers: [], key: "", hasModifier: false };
  }
  const tokens = normalized.split("+");
  const key = tokens[tokens.length - 1];
  const modifiers = tokens.slice(0, -1);
  return {
    valid: true,
    normalized,
    modifiers,
    key,
    hasModifier: modifiers.length > 0,
  };
}

/** 检测组合键是否与抖音原生直播间单键快捷键冲突 */
export function isDouyinNativeCollision(combo) {
  const parsed = parseHotkeyCombo(combo);
  if (!parsed.valid) {
    return { collides: false, nativeKey: null, reason: "" };
  }
  if (!parsed.hasModifier && DOUYIN_NATIVE_SET.has(parsed.key)) {
    return {
      collides: true,
      nativeKey: parsed.key,
      reason: `与抖音原生快捷键 ${parsed.key}（${DOUYIN_NATIVE_LABELS[parsed.key] || "原生功能"}）冲突`,
    };
  }
  return { collides: false, nativeKey: null, reason: "" };
}

/** 校验默认快捷键表：无重复、均含修饰键、与抖音原生单键零冲突 */
export function validateDefaultHotkeys(specs = DEFAULT_HOTKEYS) {
  const list = Array.isArray(specs) ? specs : [];
  const errors = [];
  const seenCombos = new Map();

  for (const spec of list) {
    const id = spec?.id || "(unknown)";
    const parsed = parseHotkeyCombo(spec?.defaultKey || spec?.combo || "");
    if (!parsed.valid) {
      errors.push(`${id}: 无效快捷键`);
      continue;
    }
    if (!parsed.hasModifier) {
      errors.push(`${id}: 默认快捷键 ${parsed.normalized} 缺少修饰键`);
    }
    const native = isDouyinNativeCollision(parsed.normalized);
    if (native.collides) {
      errors.push(`${id}: ${native.reason}`);
    }
    if (seenCombos.has(parsed.normalized)) {
      errors.push(`${id}: 与 ${seenCombos.get(parsed.normalized)} 重复占用 ${parsed.normalized}`);
    } else {
      seenCombos.set(parsed.normalized, id);
    }
  }

  return { ok: errors.length === 0, errors };
}

/** 清洗持久化的快捷键覆盖表（防原型污染，保留空串表示用户显式清除/禁用） */
export function normalizeHotkeyOverrides(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const out = {};
  for (const [id, val] of Object.entries(raw)) {
    if (!id || typeof id !== "string" || FORBIDDEN_KEYS.has(id)) continue;
    const cleanId = id.trim();
    if (!cleanId || FORBIDDEN_KEYS.has(cleanId)) continue;
    if (val === "" || val === null) {
      out[cleanId] = "";
    } else if (typeof val === "string") {
      const norm = normalizeHotkeyCombo(val);
      if (norm) out[cleanId] = norm;
    }
  }
  return out;
}

/** 合并默认快捷键声明与用户覆盖项，输出有效绑定清单 */
export function resolveEffectiveBindings(specs = [], overrides = {}) {
  const cleanOverrides = normalizeHotkeyOverrides(overrides);
  const out = [];
  for (const spec of Array.isArray(specs) ? specs : []) {
    if (!spec || typeof spec !== "object" || !spec.id) continue;
    const defaultKey = normalizeHotkeyCombo(spec.defaultKey || spec.combo || "");
    const hasOverride = Object.prototype.hasOwnProperty.call(cleanOverrides, spec.id);
    const combo = hasOverride ? cleanOverrides[spec.id] : defaultKey;
    const enabled = spec.enabled !== false && Boolean(combo);
    const nativeCheck = combo ? isDouyinNativeCollision(combo) : { collides: false, nativeKey: null, reason: "" };
    out.push({
      id: spec.id,
      label: spec.label || spec.id,
      description: spec.description || "",
      moduleId: spec.moduleId || "",
      settingKey: spec.settingKey || "",
      defaultKey,
      combo,
      enabled,
      isOverridden: hasOverride && combo !== defaultKey,
      isDisabled: !combo,
      nativeCollision: nativeCheck,
    });
  }
  return out;
}

/** 检测活跃绑定之间的组合键冲突（忽略空/已禁用项） */
export function detectHotkeyConflicts(bindings = []) {
  const map = new Map(); // normalizedCombo -> id[]
  for (const b of Array.isArray(bindings) ? bindings : []) {
    if (!b || !b.id || b.enabled === false) continue;
    const norm = normalizeHotkeyCombo(b.combo);
    if (!norm) continue;
    if (!map.has(norm)) map.set(norm, []);
    map.get(norm).push(b.id);
  }

  const byCombo = {};
  const byId = {};
  for (const [combo, ids] of map.entries()) {
    if (ids.length <= 1) continue;
    byCombo[combo] = [...ids];
    for (const id of ids) {
      byId[id] = ids.filter((other) => other !== id);
    }
  }

  return {
    byCombo,
    byId,
    hasConflicts: Object.keys(byCombo).length > 0,
  };
}

// ==================== CleanPurify 分级净化 CSS 构造 & BUG-1 福袋保护 ====================

const CLEAN_GIFT_BAR_CSS = `
#BottomLayout,
[data-e2e="gifts-container"],
#giftPanelEntrance,
[data-e2e="recharge-btn"],
.douyin-player-controls > :not(.douyin-player-controls-inner):not([data-dyex-panel-trigger]):not(#dyex-toolbar-btn) {
  display: none !important;
}
`.trim();

/** 礼物特效与连击条必须使用 visibility:hidden + pointer-events:none，绝不用 display:none 破坏动画生命周期 */
const CLEAN_GIFT_EFFECTS_CSS = `
#GiftEffectLayout,
#GiftTrayLayout,
.GiftEffectPlugin,
.GiftTrayPlugin,
[data-e2e="gift-effect-container"],
[data-e2e="gift-tray-container"] {
  visibility: hidden !important;
  pointer-events: none !important;
}
`.trim();

const CLEAN_DYNAMIC_BG_CSS = `
#DynamicBackgroundLayout,
#BackgroundEffectLayout,
#AtmosphereLayout,
[data-e2e*="dynamic-bg" i],
[data-e2e*="ambient" i],
[data-e2e*="room-bg-effect" i],
.douyin-player-ambient,
#BackgroundLayout video,
#BackgroundLayout canvas {
  display: none !important;
}
`.trim();

const CLEAN_PK_AND_ACTIVITY_CSS = `
[data-e2e="yellowCart-container"],
[data-e2e*="cart" i],
#EcmoCardLayout,
#PKLayout,
#PkProgressLayout,
#__living_right_panel_id,
.tab-microgame {
  display: none !important;
}

/* 播放器右上角 #room_info_bar / #HeaderRightLayout 内的榜单、展馆、PK 与活动标识交由 hidePlayerTopRightBadges 独立控制 */
[data-e2e="exhibition-banner"]:not(#room_info_bar *, #HeaderRightLayout *),
[data-e2e="hour-rank-entrance"]:not(#room_info_bar *, #HeaderRightLayout *),
[data-e2e*="pk-bar" i]:not(#room_info_bar *, #HeaderRightLayout *),
[data-e2e*="pk-progress" i]:not(#room_info_bar *, #HeaderRightLayout *),
[data-e2e*="activity-banner" i]:not(#room_info_bar *, #HeaderRightLayout *),
iframe[data-container-id^="@annie/"]:not(#room_info_bar *, #HeaderRightLayout *) {
  display: none !important;
}
`.trim();

/**
 * 播放器右上角排行榜、礼物展馆、PK 与闪动活动标识隐藏样式（Issue #6）：
 * - 直接锚定 `#room_info_bar` 与 `#HeaderRightLayout`，兼容普通、剧场/网页全屏及原生全屏（全屏时 `#room_info_bar` 会移出 `#HeaderLayout`）
 * - 严禁对含分享/举报/在线人数/展开聊天/按钮/SVG 等常规控件的混合槽位使用父级 `:has()` 整槽隐藏；仅对纯 indicator `<iframe>` 包装槽收窄匹配
 * - 零随机 Webpack 哈希类名，开关关闭即时撤销恢复原生显示
 */
const CLEAN_PLAYER_TOP_RIGHT_BADGES_CSS = `
#room_info_bar [data-e2e="hour-rank-entrance"],
#room_info_bar [data-e2e="game-rank-entrance"],
#room_info_bar [data-e2e="exhibition-banner"],
#room_info_bar [data-e2e$="-rank-entrance" i],
#room_info_bar [data-e2e*="rank-entrance" i],
#room_info_bar [data-e2e*="rank-banner" i],
#room_info_bar [data-e2e*="activity-banner" i],
#room_info_bar [data-e2e*="pk-entrance" i],
#room_info_bar [data-e2e*="pk-icon" i],
#room_info_bar [data-e2e*="pk-banner" i],
#room_info_bar [data-e2e*="pk-activity" i],
#room_info_bar [data-e2e*="exhibition" i],
#room_info_bar iframe[src*="live_pc_indicator_container"],
#room_info_bar iframe[data-container-id^="@annie/"],
#room_info_bar > :not(:has([data-e2e="rooom-info-bar-anchor"], [data-e2e="live-avatar"], [data-e2e="live-room-nickname"], [data-e2e="live-followbutton"], [data-e2e="fullscreen-back"], .__leftContainer)) > div:has(> iframe[src*="live_pc_indicator_container"], > div > iframe[src*="live_pc_indicator_container"], > iframe[data-container-id^="@annie/"], > div > iframe[data-container-id^="@annie/"]):not(:has(button, a, [role="button"], svg, [data-e2e*="share" i], [data-e2e*="report" i], [data-e2e*="feedback" i], [data-e2e*="setting" i], [data-e2e*="audience" i], [data-e2e*="online" i], [data-e2e*="viewer" i], [data-e2e*="chat" i], [data-e2e*="fullscreen" i], [data-e2e*="follow" i], [data-e2e*="anchor" i], [data-e2e*="back" i], [aria-label*="分享"], [aria-label*="举报"], [aria-label*="在线"], [aria-label*="观众"], [aria-label*="聊天"], [aria-label*="评论"], [aria-label*="展开"], [aria-label*="收起"], [title*="分享"], [title*="举报"], [title*="聊天"], [title*="观众"])),
#HeaderRightLayout [data-e2e$="-rank-entrance" i],
#HeaderRightLayout [data-e2e="exhibition-banner"],
#HeaderRightLayout [data-e2e*="activity" i],
#HeaderRightLayout [data-e2e*="pk-" i],
#HeaderRightLayout iframe[src*="live_pc_indicator_container"],
#HeaderRightLayout iframe[data-container-id^="@annie/"],
[data-dyex-top-right-badge-hidden="1"] {
  display: none !important;
}
`.trim();

const CLEAN_SHORT_TOUCH_CSS = `
#ShortTouchLayout {
  display: none !important;
}
`.trim();

const CLEAN_TOP_NAV_NOTICE_CSS = `
header [data-e2e*="notice" i] [data-e2e*="badge" i],
header [data-e2e*="message" i] [data-e2e*="badge" i],
header [data-e2e*="red-dot" i],
header [data-e2e*="unread" i],
#douyin-header [data-e2e*="badge" i],
#douyin-header [data-e2e*="red-dot" i],
#douyin-header [class*="redDot" i],
#douyin-header [class*="red-dot" i],
#douyin-header [class*="unread" i],
#douyin-header [class*="noticeBadge" i],
#douyin-header [aria-label*="通知"] sup,
#douyin-header [aria-label*="私信"] sup,
[role="banner"] [data-e2e*="red-dot" i],
[role="banner"] [class*="unread" i] {
  display: none !important;
}
`.trim();

/**
 * 构造 CleanPurify 净化样式（纯函数）：
 * - `simpleMode` 总开关协同启用底部礼物栏隐藏（`#BottomLayout` / `[data-e2e="gifts-container"]`）、
 *   礼物特效屏蔽、非顶栏区域 PK/活动/小黄车屏蔽，以及（仅当 `autoLottery=false` 时）整块隐藏 `#ShortTouchLayout`（BUG-1 修复）
 * - `hidePlayerTopRightBadges` 严格独立控制播放器右上角榜单/PK/活动标识（不受 `simpleMode` / `hidePkAndActivity` 掩盖）
 * - 全部子开关（含 `hideGiftBar`）均支持在 `simpleMode=false` 下独立开启
 * - 礼物特效固定走 `visibility: hidden !important; pointer-events: none !important;`（绝不产生 `display: none`）
 */
export function buildCleanPurifyCss(settings = {}) {
  const {
    simpleMode = false,
    autoLottery = false,
    hideGiftBar = false,
    hideGiftEffects = false,
    hideDynamicBg = false,
    hidePkAndActivity = false,
    hidePlayerTopRightBadges = false,
    hideTopNavNotice = false,
  } = settings || {};

  const chunks = [];

  if (simpleMode || hideGiftBar) {
    chunks.push(CLEAN_GIFT_BAR_CSS);
  }
  if (simpleMode || hideGiftEffects) {
    chunks.push(CLEAN_GIFT_EFFECTS_CSS);
  }
  if (hideDynamicBg) {
    chunks.push(CLEAN_DYNAMIC_BG_CSS);
  }
  if (simpleMode || hidePkAndActivity) {
    chunks.push(CLEAN_PK_AND_ACTIVITY_CSS);
  }
  if (hidePlayerTopRightBadges) {
    chunks.push(CLEAN_PLAYER_TOP_RIGHT_BADGES_CSS);
  }
  // BUG-1 修复：开启 autoLottery 时绝不整块隐藏 #ShortTouchLayout，保留福袋入口可见可点击
  if (simpleMode && !autoLottery) {
    chunks.push(CLEAN_SHORT_TOUCH_CSS);
  }
  if (hideTopNavNotice) {
    chunks.push(CLEAN_TOP_NAV_NOTICE_CSS);
  }

  return chunks.join("\n\n");
}

// ==================== 纯 DOM 节点反射辅助（兼容真实 DOM 与纯 Node Mock 节点） ====================

function getAttr(el, name) {
  if (!el || typeof el !== "object") return "";
  if (typeof el.getAttribute === "function") {
    const v = el.getAttribute(name);
    if (v !== null && v !== undefined) return String(v);
  }
  if (el.attributes && typeof el.attributes === "object" && name in el.attributes) {
    const raw = el.attributes[name];
    if (raw && typeof raw === "object" && "value" in raw) return String(raw.value ?? "");
    return String(raw ?? "");
  }
  if (name === "id" && typeof el.id === "string") return el.id;
  if (name === "class" && typeof el.className === "string") return el.className;
  return "";
}

function getTagUpper(el) {
  return String(el?.tagName || "").toUpperCase();
}

function getClassString(el) {
  if (!el || typeof el !== "object") return "";
  if (typeof el.className === "string") return el.className;
  if (el.className && typeof el.className.baseVal === "string") return el.className.baseVal;
  return getAttr(el, "class");
}

function getChildren(el) {
  if (!el || !el.children) return [];
  return Array.isArray(el.children) ? el.children : Array.from(el.children);
}

function getText(el) {
  return String(el?.textContent || "").replace(/\s+/g, " ").trim();
}

function walkSubtree(root, visitor, maxNodes = 400) {
  if (!root || typeof root !== "object") return false;
  let visited = 0;
  const stack = [root];
  while (stack.length && visited < maxNodes) {
    const cur = stack.pop();
    visited += 1;
    if (visitor(cur)) return true;
    const kids = getChildren(cur);
    for (let i = kids.length - 1; i >= 0; i -= 1) {
      stack.push(kids[i]);
    }
  }
  return false;
}

function walkAncestors(node, visitor, maxDepth = 30) {
  let cur = node;
  let depth = 0;
  while (cur && typeof cur === "object" && depth < maxDepth) {
    if (visitor(cur)) return true;
    cur = cur.parentElement || null;
    depth += 1;
  }
  return false;
}

// ==================== BUG-1 #ShortTouchLayout 精准子项过滤（零哈希类名） ====================

const LOTTERY_KEYWORD_RE = /福袋|lottery|lucky.?bag/i;
const NON_LOTTERY_PROMO_RE = /小黄车|全部商品|商品|团购|优惠券|小游戏|下载|广告|小时榜|充值|会员/;
const COUNTDOWN_RE = /\b(?:\d{1,2}:)?\d{1,2}:[0-5]\d\b/;

function nodeHasSemanticLotterySignal(el) {
  const attrs = [
    el.id || getAttr(el, "id"),
    getAttr(el, "aria-label"),
    getAttr(el, "title"),
    getAttr(el, "alt"),
    getAttr(el, "data-e2e"),
    getAttr(el, "data-short-touch-landing"),
    getClassString(el),
  ].join(" ");
  return LOTTERY_KEYWORD_RE.test(attrs);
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
  return !getText(el) && hasIconNode(el);
}

function isPureCountdownPart(el) {
  if (hasIconNode(el)) return false;
  const text = getText(el);
  return text.length > 0 && text.length <= 16 && COUNTDOWN_RE.test(text);
}

/** 判断 `#ShortTouchLayout` 内节点（或其子树）是否为福袋卡片（纯语义匹配，零随机哈希类名） */
export function isLotteryShortTouchNode(el) {
  if (!el) return false;
  if (walkSubtree(el, nodeHasSemanticLotterySignal)) return true;

  const text = getText(el);
  if (LOTTERY_KEYWORD_RE.test(text)) return true;

  if (COUNTDOWN_RE.test(text) && !NON_LOTTERY_PROMO_RE.test(text) && hasIconNode(el)) {
    return true;
  }
  return false;
}

function isShortTouchListWrapper(el) {
  const kids = getChildren(el);
  if (!kids.length) return false;
  if (kids.some((c) => isPureIconPart(c) || isPureCountdownPart(c))) return false;
  if (kids.length === 1) return true;
  return kids.some((c) => getChildren(c).length > 0 && isLotteryShortTouchNode(c));
}

function setHiddenByUs(el, hiddenSet) {
  if (!el || !el.style) return;
  if (el.style.display !== "none") el.style.display = "none";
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
 * BUG-1：`simpleMode && autoLottery` 同开时保留 `#ShortTouchLayout` 及福袋入口可见可点击，
 * 仅精确隐藏同级非福袋短触推广卡片；任一开关关闭时还原全部节点。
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

// ==================== Issue #6 播放器右上角榜单/PK/活动标识精准分类与可逆标记 ====================

export const PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR = "data-dyex-top-right-badge-hidden";

const ROOM_INFO_ANCHOR_E2E_SET = new Set([
  "rooom-info-bar-anchor",
  "room-info-bar-anchor",
  "live-avatar",
  "live-room-nickname",
  "live-followbutton",
  "fullscreen-back",
]);

const TOP_RIGHT_PROTECTED_CONTROL_TEXT_RE =
  /^(?:关注(?:\s*G)?|已关注|取消关注|粉丝团|加入粉丝团|返回|退出直播间|退出全屏|退出网页全屏|网页全屏|全屏|分享|分享直播间|举报|举报直播间|反馈|设置|房间设置|更多|登录|立即登录|手机看|客户端|下载客户端|在线观众|在线人数|本场点赞|直播中|连麦中|静音|取消静音|清晰度|原画|蓝光|超清|高清|标清|流畅|展开聊天|收起聊天|展开评论|收起评论|打开聊天|关闭聊天|聊天室|展开公屏|收起公屏|展开弹幕|收起弹幕)$/;

const TOP_RIGHT_VIEWER_COUNT_PILL_RE = /^(?:在线观众\s*[·:：]?\s*)?\d+(?:\.\d+)?\s*[万wW]\+?$/;

const TOP_RIGHT_PROTECTED_E2E_RE =
  /(?:^|[-_])(?:share|report|feedback|setting|audience|online|viewer|chat|comment|fullscreen|close|exit|login|more|follow|anchor|back)(?:$|[-_])/i;

const TOP_RIGHT_PROTECTED_ARIA_RE =
  /分享|举报|反馈|设置|更多|展开|收起|聊天|评论|公屏|在线|观众|全屏|退出|返回|登录|关注|静音|清晰度/;

const TOP_RIGHT_BADGE_E2E_RE =
  /(?:^|[-_])(?:hour-rank-entrance|game-rank-entrance|rank-entrance|rank-banner|exhibition-banner|exhibition|activity-banner|pk-entrance|pk-icon|pk-banner|pk-activity)(?:$|[-_])/i;

const TOP_RIGHT_BADGE_IFRAME_SRC_RE =
  /live_pc_indicator_container|(?:webcast|live)[^?#]*(?:indicator|exhibition|activity|rank|pk[-_]?banner|pk[-_]?icon)/i;

const TOP_RIGHT_BADGE_TEXT_RE =
  /小时榜|人气榜|热度榜|品类榜|分区榜|周星榜|百强榜|总榜|主播榜|新星榜|巅峰榜|荣耀榜|地区榜|同城榜|直播榜|段位榜|活动榜|游戏主播|第\s*\d+\s*名|礼物展馆|展馆|点亮进行中|解锁[^\s]{1,8}|小心心\s*\d|争分夺秒|花火大会|嘉年华|盛典|冲榜|PK\s*(?:赛|榜|排位|排行|活动|连胜|季|值|冲刺|热身|荣耀|挑战|进行中|倒计时)/i;

const TOP_RIGHT_BADGE_ATTR_LABEL_RE =
  /小时榜|人气榜|热度榜|排行榜|榜单|礼物展馆|活动入口|活动横幅|PK\s*(?:赛|榜|排位|排行|活动|连胜|挑战)/i;

function setElementAttr(el, name, val) {
  if (!el || typeof el !== "object") return;
  if (typeof el.setAttribute === "function") {
    el.setAttribute(name, val);
  } else {
    if (!el.attributes || typeof el.attributes !== "object") el.attributes = {};
    el.attributes[name] = val;
  }
}

function removeElementAttr(el, name) {
  if (!el || typeof el !== "object") return;
  if (typeof el.removeAttribute === "function") {
    el.removeAttribute(name);
  } else if (el.attributes && typeof el.attributes === "object") {
    delete el.attributes[name];
  }
}

function isHardProtectedAnchorOrShell(el) {
  if (!el || typeof el !== "object") return true;
  let hit = false;
  walkSubtree(el, (n) => {
    const tag = getTagUpper(n);
    if (tag === "VIDEO" || tag === "AUDIO") {
      hit = true;
      return true;
    }
    const id = n.id || getAttr(n, "id");
    if (
      id === "PlayerControlLayout" ||
      id === "chatroom" ||
      id === "RightBackgroundLayout" ||
      id === "dyex-panel-host" ||
      id === "dyex-dm-layer"
    ) {
      hit = true;
      return true;
    }
    const e2e = getAttr(n, "data-e2e");
    if (e2e && ROOM_INFO_ANCHOR_E2E_SET.has(e2e)) {
      hit = true;
      return true;
    }
    const cls = getClassString(n);
    if (/\b(?:__leftContainer|douyin-player-controls|xgplayer-controls|webcast-chatroom)\b/i.test(cls)) {
      hit = true;
      return true;
    }
    return false;
  });
  return hit;
}

function isExplicitBadgeSignalNode(n) {
  const e2e = getAttr(n, "data-e2e");
  if (e2e && TOP_RIGHT_BADGE_E2E_RE.test(e2e)) return true;
  if (getTagUpper(n) === "IFRAME") {
    const src = getAttr(n, "src");
    const cid = getAttr(n, "data-container-id");
    if (cid.startsWith("@annie/") || TOP_RIGHT_BADGE_IFRAME_SRC_RE.test(src)) return true;
  }
  return false;
}

function isInteractiveControlNode(n) {
  const tag = getTagUpper(n);
  if (tag === "BUTTON" || tag === "A") return true;
  return getAttr(n, "role").toLowerCase() === "button";
}

function isSingleProtectedControlNode(n) {
  if (!n || typeof n !== "object") return false;
  const e2e = getAttr(n, "data-e2e");
  if (e2e && !TOP_RIGHT_BADGE_E2E_RE.test(e2e) && TOP_RIGHT_PROTECTED_E2E_RE.test(e2e)) {
    return true;
  }
  const aria = `${getAttr(n, "aria-label")} ${getAttr(n, "title")}`.trim();
  if (aria && !TOP_RIGHT_BADGE_ATTR_LABEL_RE.test(aria) && TOP_RIGHT_PROTECTED_ARIA_RE.test(aria)) {
    return true;
  }

  const kids = getChildren(n);
  const text = getText(n);
  if (!text) return false;

  // 紧凑按钮/叶子文案直接命中受保护常规控件（如 分享 / 举报 / 展开聊天 / 在线观众）
  if ((kids.length === 0 || isInteractiveControlNode(n) || text.length <= 16) && TOP_RIGHT_PROTECTED_CONTROL_TEXT_RE.test(text)) {
    return true;
  }

  // 全屏模式右上角独立观众数/展开聊天胶囊（如「6万」「在线观众 · 7万」），需排除榜单卡片内的纯数字子 span
  if (TOP_RIGHT_VIEWER_COUNT_PILL_RE.test(text)) {
    const parent = n.parentElement;
    const parentText = parent ? getText(parent) : "";
    const parentE2e = parent ? getAttr(parent, "data-e2e") : "";
    const insideBadge =
      (parentE2e && TOP_RIGHT_BADGE_E2E_RE.test(parentE2e)) ||
      (parentText && parentText !== text && TOP_RIGHT_BADGE_TEXT_RE.test(parentText));
    if (!insideBadge) {
      return true;
    }
  }

  return false;
}

/**
 * 判定节点或其子树是否属于/包含 `#room_info_bar` 主播信息、核心播放器容器或常规交互控件
 * （分享/举报/在线观众/展开聊天等）；含受保护子控件的混合父槽同样返回 true，绝不整槽隐藏。
 */
export function isProtectedRoomInfoBarSlot(el) {
  if (!el || typeof el !== "object") return true;
  if (isHardProtectedAnchorOrShell(el)) return true;

  let protectedHit = false;
  walkSubtree(el, (n) => {
    if (isSingleProtectedControlNode(n)) {
      protectedHit = true;
      return true;
    }
    return false;
  });
  return protectedHit;
}

function hasDirectBadgeSignal(el) {
  const e2e = getAttr(el, "data-e2e");
  if (e2e && TOP_RIGHT_BADGE_E2E_RE.test(e2e)) return `e2e:${e2e}`;
  if (getTagUpper(el) === "IFRAME") {
    const src = getAttr(el, "src");
    const cid = getAttr(el, "data-container-id");
    if (cid.startsWith("@annie/") || TOP_RIGHT_BADGE_IFRAME_SRC_RE.test(src)) {
      return cid.startsWith("@annie/") ? "iframe:annie" : "iframe:indicator";
    }
  }
  const labelMeta = [getAttr(el, "aria-label"), getAttr(el, "title"), getAttr(el, "alt")].join(" ").trim();
  if (labelMeta && TOP_RIGHT_BADGE_ATTR_LABEL_RE.test(labelMeta)) {
    return "attr:badge-label";
  }
  return "";
}

function subtreeHasBadgeSignal(el) {
  let matchedReason = "";
  walkSubtree(el, (n) => {
    const direct = hasDirectBadgeSignal(n);
    if (direct) {
      matchedReason = direct;
      return true;
    }
    return false;
  });
  if (matchedReason) return matchedReason;

  const text = getText(el);
  if (text && text.length <= 80 && TOP_RIGHT_BADGE_TEXT_RE.test(text)) {
    return "text:badge";
  }
  return "";
}

/**
 * 精准识别 `#room_info_bar` 右侧或 `#HeaderRightLayout` 内的纯排行榜/PK/活动闪动标识节点：
 * - 绝不命中主播信息、关注、返回、分享/举报/在线人数/展开聊天等常规控件，也绝不命中包含它们的混合父槽
 * - 若多子节点容器无直接徽章 `data-e2e` 且混有非徽章交互控件（如未知 `<button>`/`<a>`），返回未命中交由同步器下钻处理
 * - 零随机 Webpack 哈希类名依赖，仅依赖语义 `data-e2e`、活动 indicator iframe 与紧凑文案特征
 */
export function isPlayerTopRightActivityBadge(el) {
  if (!el || typeof el !== "object") {
    return { matched: false, reason: "invalid-node" };
  }
  if (isProtectedRoomInfoBarSlot(el)) {
    return { matched: false, reason: "protected-slot" };
  }

  const directE2e = getAttr(el, "data-e2e");
  const isDirectBadgeContainer = !!(directE2e && TOP_RIGHT_BADGE_E2E_RE.test(directE2e));
  const kids = getChildren(el);

  // 多子项包装器（无直接徽章 data-e2e）：若混有非徽章交互控件，视为混合容器，绝不整槽隐藏
  if (!isDirectBadgeContainer && kids.length > 1) {
    const hasUnrelatedInteractive = kids.some((child) => {
      let hasInteractive = false;
      walkSubtree(child, (n) => {
        if (isInteractiveControlNode(n)) {
          hasInteractive = true;
          return true;
        }
        return false;
      });
      return hasInteractive && !subtreeHasBadgeSignal(child);
    });
    if (hasUnrelatedInteractive) {
      return { matched: false, reason: "mixed-container" };
    }
  }

  const reason = subtreeHasBadgeSignal(el);
  if (reason) {
    return { matched: true, reason };
  }

  return { matched: false, reason: "unmatched" };
}

/**
 * 同步 `#room_info_bar`（及可选 `#HeaderRightLayout`）内播放器右上角活动/榜单/PK 标识的隐藏属性：
 * - 使用 `data-dyex-top-right-badge-hidden="1"` 属性门控，绝不覆写节点行内 `style.display`；
 * - 遇包含受保护/常规控件的混合槽位时递归下钻（最大深度 4），仅隐藏内部纯活动徽章子节点，不误伤同槽控件；
 * - 关闭或清理时即时移除属性并恢复原生显示；支持 React 动态增删/复用节点时增量更新。
 */
export function syncPlayerTopRightBadges(
  roomInfoBar,
  { enabled = false, hiddenSet = new Set(), headerRightLayout = null } = {}
) {
  const unmarkNode = (el) => {
    removeElementAttr(el, PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR);
    hiddenSet.delete(el);
  };

  if (!enabled) {
    for (const el of Array.from(hiddenSet)) {
      unmarkNode(el);
    }
    for (const container of [roomInfoBar, headerRightLayout]) {
      if (!container) continue;
      walkSubtree(container, (n) => {
        if (getAttr(n, PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR) === "1") {
          removeElementAttr(n, PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR);
        }
        return false;
      });
    }
    hiddenSet.clear();
    return hiddenSet;
  }

  const nextHidden = new Set();

  const collectBadgeTargets = (node, depth = 0) => {
    if (!node || depth > 4) return;
    // 主播头像/昵称/关注/返回及播放器/聊天/媒体核心外壳绝对豁免，不进入子树
    if (isHardProtectedAnchorOrShell(node)) return;

    const kids = getChildren(node);

    // 若节点自身是纯受保护常规控件（且子树不含任何活动/榜单/PK 徽章信号），直接跳过；
    // 若含无文本 iframe 等徽章信号与受保护文案并存（如 iframe + 「展开聊天」），不得早退，必须下钻处理内部徽章
    if (isSingleProtectedControlNode(node) && !subtreeHasBadgeSignal(node)) return;

    // 若节点子树含受保护控件（混合槽位），绝不标记外层，继续向子节点精确下钻
    if (isProtectedRoomInfoBarSlot(node)) {
      if (kids.length > 0 && depth < 4) {
        for (const child of kids) {
          collectBadgeTargets(child, depth + 1);
        }
      }
      return;
    }

    // 纯活动/榜单/PK 徽章：直接标记整张徽章卡（非混合父槽）
    if (isPlayerTopRightActivityBadge(node).matched) {
      nextHidden.add(node);
      return;
    }

    // 非徽章普通容器或混合交互容器：向下探测内部徽章子节点
    if (kids.length > 0 && depth < 4) {
      for (const child of kids) {
        collectBadgeTargets(child, depth + 1);
      }
    }
  };

  if (roomInfoBar) {
    const topChildren = getChildren(roomInfoBar);
    for (const group of topChildren) {
      if (isHardProtectedAnchorOrShell(group)) continue;
      const kids = getChildren(group);
      const groupDirectE2e = getAttr(group, "data-e2e");
      if (groupDirectE2e && TOP_RIGHT_BADGE_E2E_RE.test(groupDirectE2e) && !isProtectedRoomInfoBarSlot(group)) {
        nextHidden.add(group);
      } else if (kids.length > 0) {
        for (const slot of kids) {
          collectBadgeTargets(slot, 1);
        }
      } else {
        collectBadgeTargets(group, 1);
      }
    }
  }

  if (headerRightLayout && !isHardProtectedAnchorOrShell(headerRightLayout)) {
    const kids = getChildren(headerRightLayout);
    if (kids.length > 0) {
      for (const slot of kids) {
        collectBadgeTargets(slot, 1);
      }
    } else {
      collectBadgeTargets(headerRightLayout, 1);
    }
  }

  // 移除不再匹配的旧标记（处理 React 节点复用）
  for (const prev of Array.from(hiddenSet)) {
    if (!nextHidden.has(prev)) {
      unmarkNode(prev);
    }
  }
  for (const el of nextHidden) {
    setElementAttr(el, PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR, "1");
    hiddenSet.add(el);
  }

  return hiddenSet;
}

// ==================== F036 protectedRoomContent 守卫与被动登录提示分类器 ====================

const PROTECTED_IDS = new Set([
  "PlayerControlLayout",
  "chatroom",
  "RightBackgroundLayout",
  "DanmakuLayout",
  "ShortTouchLayout",
  "dyex-panel-host",
  "_douyin_live_scroll_container_",
]);

const PROTECTED_TAGS = new Set(["VIDEO", "AUDIO", "CANVAS", "BODY", "HTML", "MAIN"]);

const PROTECTED_CLASS_OR_E2E_RE =
  /\b(?:douyin-player|douyin-player-controls|webcast-chatroom|xgplayer)\b|living-container/i;

const CAPTCHA_ATTR_RE = /captcha|secsdk|verify[-_]?box|verify[-_]?modal|vc[-_]?captcha|baxia/i;
const CAPTCHA_TEXT_RE =
  /人机验证|安全验证|滑动验证|拖动滑块|拼图验证|请完成(?:安全|人机|拼图|下方)?验证|图形验证|身份验证|实名认证|点击图中|向右滑动|验证中|captcha/i;

const PASSIVE_LOGIN_TEXT_RE =
  /登录后(?:可|享|观看|畅享|解锁|发弹幕|发送|体验|获取|查看更多|继续)|登录抖音.*(?:更精彩|高清|蓝光|弹幕|关注|权益)|立即登录.*(?:解锁|高清|蓝光|体验|看播|领取|享)|游客模式.*登录|暂未登录|登录享受高清画质|登录即可|免费看高清/i;
const PASSIVE_LOGIN_NUDGE_ACTION_RE =
  /暂不登录|下次再说|稍后再说|以后再说|先逛逛|先看看|继续游客|继续看播|继续观看/;
const PASSIVE_LOGIN_ATTR_RE =
  /login[-_]?guide|login[-_]?nudge|login[-_]?tip|login[-_]?banner|login[-_]?popup|login[-_]?toast|guest[-_]?login/i;

const LOGIN_CTA_RE = /立即登录|一键登录|去登录|登录\/注册|马上登录|扫码登录|验证码登录|密码登录|手机登录/;
const SAFE_DISMISS_TEXT_RE =
  /^(?:暂不登录|下次再说|稍后再说|以后再说|先逛逛|先看看|继续观看|继续看播|暂不|取消|关闭|×|✕|✖|x)$/i;
const SAFE_DISMISS_ATTR_RE = /关闭|close|dismiss|cancel|暂不|skip/i;

function isProtectedSingleNode(el) {
  if (!el || typeof el !== "object") return false;
  const tag = getTagUpper(el);
  if (PROTECTED_TAGS.has(tag)) return true;
  const id = el.id || getAttr(el, "id");
  if (id && PROTECTED_IDS.has(id)) return true;
  const e2e = getAttr(el, "data-e2e");
  const cls = getClassString(el);
  if (e2e === "living-container") return true;
  if (PROTECTED_CLASS_OR_E2E_RE.test(`${cls} ${e2e}`)) return true;
  return false;
}

function isCaptchaNode(el) {
  if (!el || typeof el !== "object") return false;
  const meta = [
    el.id || getAttr(el, "id"),
    getClassString(el),
    getAttr(el, "data-e2e"),
    getAttr(el, "aria-label"),
    getAttr(el, "title"),
    getAttr(el, "src"),
  ].join(" ");
  if (CAPTCHA_ATTR_RE.test(meta)) return true;
  const tag = getTagUpper(el);
  if (tag === "IFRAME" && /verify|captcha|secsdk|baxia/i.test(getAttr(el, "src"))) {
    return true;
  }
  return false;
}

function hasActiveInputState(root) {
  return walkSubtree(root, (n) => {
    const tag = getTagUpper(n);
    if (tag !== "INPUT" && tag !== "TEXTAREA") return false;
    const type = getAttr(n, "type").toLowerCase();
    if (type === "hidden" || type === "checkbox" || type === "radio") return false;
    if (typeof n.value === "string" && n.value.trim().length > 0) return true;
    return false;
  });
}

function hasFullAuthForm(root) {
  let hasAuthInput = false;
  let hasAuthTabs = false;
  walkSubtree(root, (n) => {
    const tag = getTagUpper(n);
    if (tag === "INPUT") {
      const type = getAttr(n, "type").toLowerCase();
      const ph = getAttr(n, "placeholder");
      if (
        type === "password" ||
        type === "tel" ||
        /手机号|验证码|密码|账号/.test(ph)
      ) {
        hasAuthInput = true;
      }
    }
    const text = getText(n);
    if (text.length <= 40 && /验证码登录|密码登录|扫码登录|账号密码/.test(text)) {
      hasAuthTabs = true;
    }
    return hasAuthInput && hasAuthTabs;
  });
  return hasAuthInput || hasAuthTabs;
}

/**
 * 严格受保护内容守卫（F036）：
 * 绝不允许触碰或隐藏 `<video>`、`#PlayerControlLayout`、`#chatroom`、本插件面板、
 * 用户主动触发的登录弹窗、已输入内容的表单，或任何 CAPTCHA / 安全验证弹窗。
 */
export function isProtectedRoomContent(node, context = {}) {
  if (!node || typeof node !== "object") {
    return { protected: true, reason: "invalid-node" };
  }

  // 1. 节点自身或其祖先属于核心播放/聊天/插件容器
  if (isProtectedSingleNode(node)) {
    return { protected: true, reason: "protected-room-element" };
  }
  if (
    walkAncestors(node.parentElement, (anc) => {
      const id = anc.id || getAttr(anc, "id");
      if (id === "PlayerControlLayout" || id === "chatroom" || id === "dyex-panel-host") {
        return true;
      }
      const cls = getClassString(anc);
      if (/\b(?:douyin-player-controls|webcast-chatroom)\b/i.test(cls)) return true;
      return false;
    })
  ) {
    return { protected: true, reason: "inside-protected-container" };
  }

  // 2. 子树内包含核心播放/聊天/插件元素（禁止隐藏外层包装容器）
  let protectedDescendantReason = null;
  walkSubtree(node, (n) => {
    const tag = getTagUpper(n);
    if (tag === "VIDEO" || tag === "AUDIO") {
      protectedDescendantReason = "contains-media";
      return true;
    }
    const id = n.id || getAttr(n, "id");
    if (id && PROTECTED_IDS.has(id)) {
      protectedDescendantReason = `contains-${id}`;
      return true;
    }
    const e2e = getAttr(n, "data-e2e");
    const cls = getClassString(n);
    if (e2e === "living-container" || /\b(?:douyin-player-controls|webcast-chatroom)\b/i.test(cls)) {
      protectedDescendantReason = "contains-room-ui";
      return true;
    }
    return false;
  });
  if (protectedDescendantReason) {
    return { protected: true, reason: protectedDescendantReason };
  }

  // 3. CAPTCHA / 人机验证 / 安全验证弹窗绝对豁免
  if (walkSubtree(node, isCaptchaNode)) {
    return { protected: true, reason: "captcha-or-verification" };
  }
  const text = getText(node);
  if (CAPTCHA_TEXT_RE.test(text)) {
    return { protected: true, reason: "captcha-or-verification" };
  }

  // 4. 用户主动触发的登录弹窗（显式标记、近期点击登录按钮窗口内、或用户已开始输入）
  const now = typeof context.now === "number" ? context.now : Date.now();
  const activeWindowMs =
    typeof context.activeLoginWindowMs === "number" ? context.activeLoginWindowMs : 30000;
  if (
    context.userTriggeredLogin === true ||
    context.isUserInitiatedModal === true ||
    getAttr(node, "data-login-source") === "user"
  ) {
    return { protected: true, reason: "user-triggered-login" };
  }
  if (
    typeof context.lastLoginClickAt === "number" &&
    context.lastLoginClickAt > 0 &&
    now - context.lastLoginClickAt >= 0 &&
    now - context.lastLoginClickAt <= activeWindowMs
  ) {
    return { protected: true, reason: "user-triggered-login" };
  }
  if (context.hasFocusedInput === true || hasActiveInputState(node)) {
    return { protected: true, reason: "active-user-input" };
  }

  return { protected: false, reason: null };
}

function isClickableCandidate(el) {
  const tag = getTagUpper(el);
  if (tag === "BUTTON" || tag === "A") return true;
  const role = getAttr(el, "role").toLowerCase();
  if (role === "button") return true;
  const cls = getClassString(el);
  const e2e = getAttr(el, "data-e2e");
  if (/close|dismiss|cancel/i.test(`${cls} ${e2e}`)) return true;
  const aria = getAttr(el, "aria-label") || getAttr(el, "title");
  if (SAFE_DISMISS_ATTR_RE.test(aria)) return true;
  return false;
}

function findPassiveLoginDismissButton(root) {
  let byText = null;
  let byAttr = null;

  walkSubtree(root, (n) => {
    if (n === root) return false;
    const text = getText(n);
    if (text && LOGIN_CTA_RE.test(text)) return false;

    if (text && SAFE_DISMISS_TEXT_RE.test(text)) {
      if (isClickableCandidate(n) || getChildren(n).length === 0) {
        byText = byText || n;
      }
    }

    const attrMeta = [
      getAttr(n, "aria-label"),
      getAttr(n, "title"),
      getAttr(n, "data-e2e"),
      getClassString(n),
    ].join(" ");
    if (!byAttr && SAFE_DISMISS_ATTR_RE.test(attrMeta) && isClickableCandidate(n)) {
      byAttr = n;
    }
    return false;
  });

  return byText || byAttr || null;
}

/**
 * 判断候选节点是否为「可安全关闭的被动登录引导弹窗/横幅」（F036）。
 */
export function classifyPassiveLoginPrompt(node, context = {}) {
  const guard = isProtectedRoomContent(node, context);
  if (guard.protected) {
    return {
      action: "ignore",
      isPassiveLoginPrompt: false,
      protected: true,
      closeButton: null,
      reason: guard.reason,
    };
  }

  const text = getText(node);
  if (!text || text.length > 800) {
    return {
      action: "ignore",
      isPassiveLoginPrompt: false,
      protected: false,
      closeButton: null,
      reason: "text-out-of-range",
    };
  }

  const meta = [
    node.id || getAttr(node, "id"),
    getClassString(node),
    getAttr(node, "data-e2e"),
    getAttr(node, "aria-label"),
  ].join(" ");

  const hasLoginWord = /登录/.test(text);
  const hasNudgeText =
    PASSIVE_LOGIN_TEXT_RE.test(text) ||
    (hasLoginWord && PASSIVE_LOGIN_NUDGE_ACTION_RE.test(text));
  const hasNudgeAttr = PASSIVE_LOGIN_ATTR_RE.test(meta) && hasLoginWord;

  if (!hasNudgeText && !hasNudgeAttr) {
    return {
      action: "ignore",
      isPassiveLoginPrompt: false,
      protected: false,
      closeButton: null,
      reason: "not-passive-nudge",
    };
  }

  // 若包含完整账号/密码/手机验证码登录表单且无被动引导标识/「暂不登录」入口，按主动登录模态框严格豁免
  const fullForm = hasFullAuthForm(node);
  const hasExplicitPassiveDismiss = PASSIVE_LOGIN_NUDGE_ACTION_RE.test(text);
  if (fullForm && !hasNudgeAttr && !hasExplicitPassiveDismiss) {
    return {
      action: "ignore",
      isPassiveLoginPrompt: false,
      protected: true,
      closeButton: null,
      reason: "interactive-login-modal",
    };
  }

  const closeButton = findPassiveLoginDismissButton(node);

  if (closeButton) {
    return {
      action: "click-close",
      isPassiveLoginPrompt: true,
      protected: false,
      closeButton,
      reason: "passive-login-nudge",
    };
  }

  if (!fullForm && (hasNudgeAttr || hasNudgeText)) {
    return {
      action: "hide-banner",
      isPassiveLoginPrompt: true,
      protected: false,
      closeButton: null,
      reason: "passive-login-banner",
    };
  }

  return {
    action: "ignore",
    isPassiveLoginPrompt: false,
    protected: true,
    closeButton: null,
    reason: "interactive-login-modal",
  };
}

// ==================== F030 下播自动跳房倒计时浮层语义分类器 ====================

const CLOSE_JUMP_PRIMARY_RE =
  /即将跳转|\d+\s*秒后(?:进入|跳转|切换|为你切换|播放|看下一个)|自动切换(?:至|到)?(?:下一个|其他)?直播间?|即将为你切换|即将进入下一个直播间/;
const CLOSE_JUMP_ENDED_RE = /直播已结束|主播已下播|本场直播已结束|该直播已结束/;
const CLOSE_JUMP_SECONDARY_RE = /(?:\d+\s*[秒sS]|下一个直播间|其他直播间|即将跳转|自动切换|继续看)/;

const CLOSE_JUMP_FORBIDDEN_BTN_RE = /立即进入|马上进入|进入直播间|下一个|切换直播间|去看看|立即观看|继续看其他/;
const CLOSE_JUMP_CANCEL_STRONG_RE =
  /取消跳转|暂不跳转|留在当前|留在这里|不跳转|停止跳转|取消自动|停止自动/;
const CLOSE_JUMP_CANCEL_TEXT_RE = /^(?:取消|关闭|暂不|不看了|知道了|×|✕|✖)$/i;
const CLOSE_JUMP_CANCEL_ATTR_RE = /cancel|close|取消|关闭/i;

/** 从下播跳转浮层内提取安全的「取消 / 关闭」按钮（绝不点「立即进入」等正向跳转按钮） */
export function findCloseJumpCancelButton(root) {
  if (!root || typeof root !== "object") return null;
  let strongBtn = null;
  let plainCancelBtn = null;
  let attrCloseBtn = null;

  walkSubtree(root, (n) => {
    if (n === root) return false;
    const text = getText(n);
    if (text && CLOSE_JUMP_FORBIDDEN_BTN_RE.test(text)) return false;

    const tag = getTagUpper(n);
    const role = getAttr(n, "role").toLowerCase();
    const clickable =
      tag === "BUTTON" ||
      tag === "A" ||
      role === "button" ||
      getChildren(n).length === 0 ||
      Boolean(getAttr(n, "aria-label"));

    if (text && CLOSE_JUMP_CANCEL_STRONG_RE.test(text) && text.length <= 20) {
      if (!strongBtn || tag === "BUTTON" || role === "button") {
        strongBtn = n;
      }
      return false;
    }

    if (text && CLOSE_JUMP_CANCEL_TEXT_RE.test(text) && clickable) {
      if (!plainCancelBtn || tag === "BUTTON" || role === "button") {
        plainCancelBtn = n;
      }
      return false;
    }

    const attrMeta = [
      getAttr(n, "aria-label"),
      getAttr(n, "title"),
      getAttr(n, "data-e2e"),
    ].join(" ");
    if (!attrCloseBtn && attrMeta && CLOSE_JUMP_CANCEL_ATTR_RE.test(attrMeta) && clickable) {
      attrCloseBtn = n;
    }
    return false;
  });

  return strongBtn || plainCancelBtn || attrCloseBtn || null;
}

/**
 * 语义识别抖音主播下播后的「自动跳转下一直播间」倒计时浮层（零随机哈希类名）。
 */
export function classifyCloseJumpOverlay(node) {
  if (!node || typeof node !== "object") {
    return { matched: false, cancelButton: null, countdownSeconds: null, reason: "invalid-node" };
  }

  const tag = getTagUpper(node);
  if (tag === "BODY" || tag === "HTML" || tag === "VIDEO") {
    return { matched: false, cancelButton: null, countdownSeconds: null, reason: "root-or-media" };
  }

  // 严格排除公屏聊天区、本插件面板与控制栏内部节点（防止弹幕里有人打“即将跳转”误触）
  const id = node.id || getAttr(node, "id");
  if (id === "chatroom" || id === "dyex-panel-host" || id === "PlayerControlLayout") {
    return { matched: false, cancelButton: null, countdownSeconds: null, reason: "excluded-zone" };
  }
  if (
    walkAncestors(node, (anc) => {
      const aid = anc.id || getAttr(anc, "id");
      if (aid === "chatroom" || aid === "dyex-panel-host") return true;
      return /\bwebcast-chatroom\b/i.test(getClassString(anc));
    })
  ) {
    return { matched: false, cancelButton: null, countdownSeconds: null, reason: "inside-chat-or-panel" };
  }

  // 排除包含公屏容器或整页根节点的大容器
  let wrapsWholePage = false;
  walkSubtree(node, (n) => {
    const nid = n.id || getAttr(n, "id");
    if (nid === "chatroom" || nid === "dyex-panel-host" || nid === "_douyin_live_scroll_container_") {
      wrapsWholePage = true;
      return true;
    }
    return false;
  });
  if (wrapsWholePage) {
    return { matched: false, cancelButton: null, countdownSeconds: null, reason: "wraps-page-shell" };
  }

  const text = getText(node);
  if (!text || text.length > 600) {
    return { matched: false, cancelButton: null, countdownSeconds: null, reason: "text-out-of-range" };
  }

  // 排除福袋弹窗与安全验证弹窗
  if (/参与条件|福袋口令|中奖/.test(text) || CAPTCHA_TEXT_RE.test(text)) {
    return { matched: false, cancelButton: null, countdownSeconds: null, reason: "other-dialog" };
  }

  const isPrimaryMatch = CLOSE_JUMP_PRIMARY_RE.test(text);
  const isSecondaryMatch = CLOSE_JUMP_ENDED_RE.test(text) && CLOSE_JUMP_SECONDARY_RE.test(text);
  if (!isPrimaryMatch && !isSecondaryMatch) {
    return { matched: false, cancelButton: null, countdownSeconds: null, reason: "no-redirect-text" };
  }

  const secMatch = text.match(/(\d{1,2})\s*(?:秒|s\b)/i);
  const countdownSeconds = secMatch ? Number(secMatch[1]) : null;
  const cancelButton = findCloseJumpCancelButton(node);

  return {
    matched: true,
    cancelButton,
    countdownSeconds,
    reason: isPrimaryMatch ? "redirect-countdown-text" : "stream-ended-countdown",
  };
}
