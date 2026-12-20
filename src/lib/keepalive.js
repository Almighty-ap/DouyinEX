/**
 * 保活防暂停与画质偏好纯逻辑库（零 DOM / GM / CSS 依赖，支持毫秒级纯 Node 单测）。
 *
 * 包含：
 * 1. Keepalive Layer 3：抖音挂机弹窗（"继续观看 / 仍在观看吗"）语义匹配与安全按钮打分
 * 2. Keepalive Layer 4：用户主动暂停 vs 后台/空闲自动暂停判定、指数退避冷却与恢复状态机
 * 3. QualityPref (F029)：画质档位解析、"登录即享" 过滤、偏好档位排序与回退、Cookie 键值映射
 */

// ==================== Keepalive Layer 4 常量与分类器 ====================

export const USER_PAUSE_WINDOW_MS = 1800;
export const RESUME_MIN_COOLDOWN_MS = 1500;
export const RESUME_MAX_COOLDOWN_MS = 30000;
export const RESUME_BACKOFF_FACTOR = 2;
export const RESUME_MAX_CONSECUTIVE_FAILS = 5;
export const RESUME_STABILITY_RESET_MS = 15000;

const INTENTIONAL_PAUSE_KEYS = new Set([
  " ",
  "Spacebar",
  "Space",
  "k",
  "K",
  "MediaPlayPause",
  "MediaPause",
  "MediaStop",
]);

const INTENTIONAL_PAUSE_CODES = new Set([
  "Space",
  "KeyK",
  "MediaPlayPause",
  "MediaPause",
  "MediaStop",
]);

/** 判断按键是否属于播放/暂停控制快捷键 */
export function isIntentionalPauseKey(key = "", code = "") {
  return INTENTIONAL_PAUSE_KEYS.has(String(key)) || INTENTIONAL_PAUSE_CODES.has(String(code));
}

/**
 * 区分用户主动暂停与浏览器后台/平台空闲自动暂停。
 *
 * @param {object} params
 * @param {number} [params.now] 当前时间戳（ms）
 * @param {number} [params.lastUserActionAt] 最近一次播放器内可信用户交互时间戳（ms，0 表示无记录）
 * @param {string} [params.lastUserActionType] 交互事件类型（如 pointerdown / click / keydown）
 * @param {number} [params.userPauseWindowMs] 判定为用户主动暂停的时间窗口（默认 1800ms）
 * @param {boolean} [params.documentFocused] 页面真实焦点状态（来自 earlyHooks.isRealDocumentFocused()）
 * @param {boolean} [params.visibilityHidden] 页面是否处于后台/失焦状态
 * @param {boolean} [params.videoEnded] `<video>.ended`
 * @param {number} [params.readyState] `<video>.readyState`
 * @returns {{ isUserPause: boolean, shouldAutoResume: boolean, reason: string, elapsedMs: number }}
 */
export function classifyPauseCause({
  now = Date.now(),
  lastUserActionAt = 0,
  lastUserActionType = "",
  userPauseWindowMs = USER_PAUSE_WINDOW_MS,
  documentFocused = true,
  visibilityHidden = false,
  videoEnded = false,
  readyState = 4,
} = {}) {
  if (videoEnded) {
    return {
      isUserPause: false,
      shouldAutoResume: false,
      reason: "ended",
      elapsedMs: Infinity,
    };
  }

  if (Number.isFinite(readyState) && readyState <= 0) {
    return {
      isUserPause: false,
      shouldAutoResume: false,
      reason: "no-media",
      elapsedMs: Infinity,
    };
  }

  const windowMs = Math.max(0, Number(userPauseWindowMs) || 0);
  const hasAction = Number.isFinite(lastUserActionAt) && lastUserActionAt > 0;
  const rawElapsed = hasAction && Number.isFinite(now) ? now - lastUserActionAt : Infinity;

  // 允许轻微时钟回拨（-200ms 内），在窗口内一律视作用户主动暂停，绝不抢播
  if (hasAction && rawElapsed >= -200 && rawElapsed <= windowMs) {
    return {
      isUserPause: true,
      shouldAutoResume: false,
      reason: lastUserActionType ? `recent-user-action:${lastUserActionType}` : "recent-user-action",
      elapsedMs: Math.max(0, rawElapsed),
    };
  }

  const isBackground = visibilityHidden === true || documentFocused === false;
  return {
    isUserPause: false,
    shouldAutoResume: true,
    reason: isBackground ? "background-auto-pause" : "idle-auto-pause",
    elapsedMs: rawElapsed < 0 ? Infinity : rawElapsed,
  };
}

/** 计算指数退避冷却时长（attempts=0 → 0ms；1 → baseMs；2 → baseMs*2 ... 上限 maxMs） */
export function computeResumeCooldownMs(
  consecutiveAttempts,
  {
    baseMs = RESUME_MIN_COOLDOWN_MS,
    maxMs = RESUME_MAX_COOLDOWN_MS,
    factor = RESUME_BACKOFF_FACTOR,
  } = {}
) {
  const attempts = Math.floor(Number(consecutiveAttempts) || 0);
  if (attempts <= 0) return 0;
  const base = Math.max(0, Number(baseMs) || 0);
  const cap = Math.max(base, Number(maxMs) || base);
  const mult = Math.max(1, Number(factor) || 1);
  const raw = base * Math.pow(mult, attempts - 1);
  return Math.min(cap, Math.round(raw));
}

/** 创建初始恢复追踪状态 */
export function createInitialResumeState() {
  return {
    consecutiveAttempts: 0,
    consecutiveFailures: 0,
    lastAttemptAt: 0,
    lastSuccessAt: 0,
    totalResumes: 0,
  };
}

function resolveEffectiveCounters(state, now, stabilityResetMs) {
  const s = state || createInitialResumeState();
  const lastAttemptAt = Number(s.lastAttemptAt) || 0;
  const lastSuccessAt = Number(s.lastSuccessAt) || 0;
  const resetWindow = Math.max(0, Number(stabilityResetMs) || RESUME_STABILITY_RESET_MS);

  // 若最近一次恢复已成功且持续稳定播放达到 stabilityResetMs，自动归零退避计数
  if (
    lastSuccessAt > 0 &&
    lastSuccessAt >= lastAttemptAt &&
    Number.isFinite(now) &&
    now - lastSuccessAt >= resetWindow
  ) {
    return { consecutiveAttempts: 0, consecutiveFailures: 0, stabilized: true };
  }

  return {
    consecutiveAttempts: Math.max(0, Math.floor(Number(s.consecutiveAttempts) || 0)),
    consecutiveFailures: Math.max(0, Math.floor(Number(s.consecutiveFailures) || 0)),
    stabilized: false,
  };
}

/**
 * 评估当前时刻是否允许执行自动恢复播放（含退避冷却与连续失败熔断）。
 */
export function evaluateResumeAttempt(state, now = Date.now(), opts = {}) {
  const s = state || createInitialResumeState();
  const maxFailures =
    opts.maxConsecutiveFailures !== undefined
      ? Math.max(1, Math.floor(Number(opts.maxConsecutiveFailures) || 1))
      : RESUME_MAX_CONSECUTIVE_FAILS;
  const stabilityResetMs =
    opts.stabilityResetMs !== undefined ? opts.stabilityResetMs : RESUME_STABILITY_RESET_MS;

  const { consecutiveAttempts, consecutiveFailures, stabilized } = resolveEffectiveCounters(
    s,
    now,
    stabilityResetMs
  );

  if (consecutiveFailures >= maxFailures) {
    return {
      allowed: false,
      waitMs: Infinity,
      reason: "max-failures-reached",
      consecutiveAttempts,
      consecutiveFailures,
    };
  }

  const lastAttemptAt = Number(s.lastAttemptAt) || 0;
  const requiredCooldown =
    !stabilized && lastAttemptAt > 0 && consecutiveAttempts > 0
      ? computeResumeCooldownMs(consecutiveAttempts, opts)
      : 0;

  const sinceLast = lastAttemptAt > 0 && Number.isFinite(now) ? Math.max(0, now - lastAttemptAt) : Infinity;

  if (sinceLast < requiredCooldown) {
    return {
      allowed: false,
      waitMs: requiredCooldown - sinceLast,
      reason: "cooldown",
      consecutiveAttempts,
      consecutiveFailures,
    };
  }

  return {
    allowed: true,
    waitMs: 0,
    reason: "ready",
    nextAttemptNumber: consecutiveAttempts + 1,
    consecutiveAttempts,
    consecutiveFailures,
  };
}

/** 记录一次自动恢复尝试的结果，返回新的不可变状态对象 */
export function recordResumeOutcome(state, { now = Date.now(), ok = false } = {}, opts = {}) {
  const s = state || createInitialResumeState();
  const stabilityResetMs =
    opts.stabilityResetMs !== undefined ? opts.stabilityResetMs : RESUME_STABILITY_RESET_MS;
  const { consecutiveAttempts, consecutiveFailures } = resolveEffectiveCounters(
    s,
    now,
    stabilityResetMs
  );

  if (ok) {
    return {
      consecutiveAttempts: consecutiveAttempts + 1,
      consecutiveFailures: 0,
      lastAttemptAt: now,
      lastSuccessAt: now,
      totalResumes: (Number(s.totalResumes) || 0) + 1,
    };
  }

  return {
    consecutiveAttempts: consecutiveAttempts + 1,
    consecutiveFailures: consecutiveFailures + 1,
    lastAttemptAt: now,
    lastSuccessAt: Number(s.lastSuccessAt) || 0,
    totalResumes: Number(s.totalResumes) || 0,
  };
}

/** 重置退避失败计数（例如用户手动操作恢复播放或切房后调用） */
export function resetResumeBackoff(state) {
  const s = state || createInitialResumeState();
  return {
    ...s,
    consecutiveAttempts: 0,
    consecutiveFailures: 0,
  };
}

// ==================== Keepalive Layer 3 挂机弹窗语义匹配 ====================

const CONTINUE_PROMPT_RE =
  /继续观看|仍在观看|还在观看|还在看吗|长时间未操作|已为您暂停|是否继续播放|恢复播放|暂停播放/;
const CONTINUE_STRONG_BTN_RE = /^(继续观看|继续播放|恢复播放|还在看|我还在看)$/;
const CONTINUE_WEAK_BTN_RE = /^(继续|确定|确认|我知道了)$/;
const CONTINUE_FORBIDDEN_BTN_RE =
  /登录|注册|下载|充值|开通|购买|付款|关注|离开|退出|取消|关闭|切换|拒绝|暂不|以后再说/;

/** 判断弹窗/容器文案是否属于抖音空闲挂机提示 */
export function matchesContinuePromptText(text) {
  if (typeof text !== "string") return false;
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized || normalized.length > 500) return false;
  return CONTINUE_PROMPT_RE.test(normalized);
}

/**
 * 为候选按钮打分（0 = 绝不点击，1 = 依赖上下文确认的通用确认按钮，2 = 高置信度继续观看按钮）。
 */
export function scoreContinueButton(buttonText, contextText = "", { inOverlay = false } = {}) {
  if (typeof buttonText !== "string") return 0;
  const label = buttonText.replace(/\s+/g, " ").trim();
  if (!label || label.length > 24) return 0;
  if (CONTINUE_FORBIDDEN_BTN_RE.test(label)) return 0;

  const hasPromptContext = matchesContinuePromptText(contextText);

  if (CONTINUE_STRONG_BTN_RE.test(label)) {
    if (hasPromptContext) return 3;
    if (inOverlay) return 2;
    return 0;
  }

  if (hasPromptContext && /继续观看|继续播放|恢复播放|还在看/.test(label)) {
    return 2;
  }

  if (hasPromptContext && CONTINUE_WEAK_BTN_RE.test(label)) {
    return 1;
  }

  return 0;
}

// ==================== QualityPref (F029) 画质分级与 Cookie 映射 ====================

/** 标准画质档位顺序（从高到低） */
export const QUALITY_TIERS = Object.freeze(["origin", "uhd", "hd", "sd", "ld"]);

/** 支持的偏好设置取值 */
export const PREFERRED_QUALITY_VALUES = Object.freeze([
  "highest",
  "origin",
  "uhd",
  "hd",
  "sd",
  "ld",
]);

/** 档位中文展示名称 */
export const QUALITY_TIER_LABEL = Object.freeze({
  highest: "最高可用",
  origin: "原画",
  uhd: "蓝光 / 超清",
  hd: "高清",
  sd: "标清",
  ld: "流畅",
});

/** Cookie 名称与取值映射（webcast_local_quality） */
export const QUALITY_COOKIE_NAME = "webcast_local_quality";

export const QUALITY_COOKIE_MAP = Object.freeze({
  highest: "origin",
  origin: "origin",
  uhd: "uhd",
  hd: "hd",
  sd: "sd",
  ld: "ld",
});

const TIER_RANK_INDEX = Object.freeze({
  origin: 0,
  uhd: 1,
  hd: 2,
  sd: 3,
  ld: 4,
});

const LOGIN_GATED_RE = /登录即享|登录后|请登录|登录观看|登录解锁/;

/** 规范化 `preferredQuality` 配置值 */
export function normalizePreferredQuality(value) {
  const s = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (PREFERRED_QUALITY_VALUES.includes(s)) return s;
  const parsed = parseQualityTier(value);
  return parsed || "highest";
}

/** 判断文案或角标是否属于「登录即享」受限档位（严禁绕过登录） */
export function isLoginGatedText(text) {
  if (typeof text !== "string" || !text) return false;
  return LOGIN_GATED_RE.test(text);
}

/**
 * 将中文画质文案、分辨率标识或 SDK 键名归一化为标准画质档位（origin / uhd / hd / sd / ld）。
 * 无法识别（如 "自动" / "纯音频" / 空串）返回 null。
 */
export function parseQualityTier(input) {
  if (typeof input !== "string") return null;
  const raw = input.replace(/\s+/g, " ").trim();
  if (!raw) return null;

  const lower = raw.toLowerCase();
  if (lower === "自动" || lower === "智能" || lower === "auto" || lower === "ao" || lower === "纯音频") {
    return null;
  }

  // 1. 精确键名匹配
  if (lower === "origin" || lower === "full_hd1" || lower === "full_hd") return "origin";
  if (lower === "uhd" || lower === "hd1") return "uhd";
  if (lower === "hd" || lower === "sd2") return "hd";
  if (lower === "sd" || lower === "sd1") return "sd";
  if (lower === "ld") return "ld";

  // 2. 中文及分辨率标签匹配（由高到低，防子串误判）
  if (/原画|4k|2160p/i.test(raw)) return "origin";
  if (/蓝光|超清|1080p|\buhd\b/i.test(raw)) return "uhd";
  if (/高清|720p|\bhd\b/i.test(raw)) return "hd";
  if (/标清|540p|480p|\bsd\b/i.test(raw)) return "sd";
  if (/流畅|省流|极速|360p|\bld\b/i.test(raw)) return "ld";

  return null;
}

/** 同档位内的细粒度优先级加分（如 蓝光 > 超清、60帧/PRO/HDR > 普通） */
function computeSubTierBonus(label = "") {
  let bonus = 0;
  if (/4k|2160/i.test(label)) bonus += 30;
  if (/蓝光/.test(label)) bonus += 20;
  if (/pro|hdr|臻彩|真彩/i.test(label)) bonus += 15;
  if (/60\s*帧|60fps/i.test(label)) bonus += 10;
  return bonus;
}

/**
 * 计算某候选档位在指定偏好下的排序优先级键值（数值越小越优先）：
 * - `preferred === "highest"`: 严格按 origin(0) < uhd(1) < hd(2) < sd(3) < ld(4)
 * - 具体偏好档位（如 "uhd" / "hd"）：
 *   1. 精确命中（priorityGroup = 0）
 *   2. 更低档位按从近到远降级（priorityGroup = 1，不突破用户带宽/性能预期；origin 缺席时自然降级到 uhd→hd→sd→ld）
 *   3. 若无更低档位，再按从近到远向上回退（priorityGroup = 2）
 */
function getTierPreferenceTuple(tier, preferred) {
  const rank = TIER_RANK_INDEX[tier];
  if (rank === undefined) return [9, 99];

  if (preferred === "highest") {
    return [0, rank];
  }

  const prefRank = TIER_RANK_INDEX[preferred];
  if (prefRank === undefined) return [0, rank];

  if (rank === prefRank) return [0, 0];
  if (rank > prefRank) return [1, rank - prefRank];
  return [2, prefRank - rank];
}

/**
 * 过滤掉「登录即享」与不可识别项，并按目标偏好画质生成从最优到兜底的完整候选顺序。
 *
 * @param {Array<{ label?: string, text?: string, tier?: string, locked?: boolean, loginGated?: boolean, disabled?: boolean, badgeText?: string, fullText?: string, index?: number }>} options
 * @param {string} [preferredQuality="highest"]
 * @returns {Array<{ label: string, tier: string, index: number, subBonus: number, raw: object }>}
 */
export function rankQualityOptions(options, preferredQuality = "highest") {
  if (!Array.isArray(options) || options.length === 0) return [];
  const pref = normalizePreferredQuality(preferredQuality);

  const candidates = [];
  for (let i = 0; i < options.length; i++) {
    const item = options[i];
    if (!item || typeof item !== "object") continue;
    if (item.locked || item.loginGated || item.disabled) continue;

    const label = String(item.label ?? item.text ?? "").replace(/\s+/g, " ").trim();
    if (
      isLoginGatedText(label) ||
      isLoginGatedText(item.badgeText || "") ||
      isLoginGatedText(item.fullText || "")
    ) {
      continue;
    }

    const tier =
      typeof item.tier === "string" && TIER_RANK_INDEX[item.tier.toLowerCase()] !== undefined
        ? item.tier.toLowerCase()
        : parseQualityTier(label);
    if (!tier) continue;

    const origIndex = Number.isFinite(Number(item.index)) ? Number(item.index) : i;
    candidates.push({
      label: label || QUALITY_TIER_LABEL[tier],
      tier,
      index: origIndex,
      subBonus: computeSubTierBonus(label),
      raw: item,
    });
  }

  candidates.sort((a, b) => {
    const [ga, da] = getTierPreferenceTuple(a.tier, pref);
    const [gb, db] = getTierPreferenceTuple(b.tier, pref);
    if (ga !== gb) return ga - gb;
    if (da !== db) return da - db;
    if (a.subBonus !== b.subBonus) return b.subBonus - a.subBonus;
    return a.index - b.index;
  });

  return candidates;
}

/** 选出最佳可用画质选项，无可用项返回 null */
export function pickBestQualityOption(options, preferredQuality = "highest") {
  const ranked = rankQualityOptions(options, preferredQuality);
  return ranked.length > 0 ? ranked[0] : null;
}

/** 将偏好设置或画质文案映射为 `webcast_local_quality` Cookie 值（origin/uhd/hd/sd/ld） */
export function qualityToCookieValue(quality) {
  if (typeof quality !== "string") return null;
  const s = quality.trim().toLowerCase();
  if (!s) return null;
  if (Object.prototype.hasOwnProperty.call(QUALITY_COOKIE_MAP, s)) {
    return QUALITY_COOKIE_MAP[s];
  }
  const tier = parseQualityTier(quality);
  return tier ? QUALITY_COOKIE_MAP[tier] || null : null;
}

/** 将 `webcast_local_quality` Cookie 值解析回标准画质档位 */
export function cookieValueToQuality(cookieVal) {
  if (typeof cookieVal !== "string") return null;
  let decoded = cookieVal.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {}
  const lower = decoded.trim().toLowerCase();
  return QUALITY_TIERS.includes(lower) ? lower : parseQualityTier(decoded);
}

/** 从 `document.cookie` 字符串中读取当前 `webcast_local_quality` 档位 */
export function readQualityFromCookieHeader(cookieHeader) {
  if (typeof cookieHeader !== "string" || !cookieHeader) return null;
  const pairs = cookieHeader.split(";");
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    const name = pair.slice(0, eq).trim();
    if (name === QUALITY_COOKIE_NAME) {
      return cookieValueToQuality(pair.slice(eq + 1));
    }
  }
  return null;
}

/** 构造用于写入 `document.cookie` 的 `webcast_local_quality` 赋值字符串 */
export function buildQualityCookieString(
  quality,
  { maxAge = 30 * 24 * 3600, path = "/", domain = "", sameSite = "Lax" } = {}
) {
  const val = qualityToCookieValue(quality);
  if (!val) return "";
  const parts = [`${QUALITY_COOKIE_NAME}=${encodeURIComponent(val)}`];
  if (path) parts.push(`path=${path}`);
  if (domain) parts.push(`domain=${domain}`);
  if (Number.isFinite(Number(maxAge)) && Number(maxAge) >= 0) {
    parts.push(`max-age=${Math.floor(Number(maxAge))}`);
  }
  if (sameSite) parts.push(`SameSite=${sameSite}`);
  return parts.join("; ");
}
