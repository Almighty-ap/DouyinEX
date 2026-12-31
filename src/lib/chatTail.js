/**
 * F041 弹幕前缀/后缀小尾巴纯函数库（纯 Node 可测，零 DOM 依赖）：
 * - 按 UTF-16 码元上限（对齐抖音输入框 `str.length <= 50`）逐字形簇（`Intl.Segmenter`，回退 `Array.from`）安全截断，
 *   绝不劈开代理对 / ZWJ 家庭 / 肤色修饰符 / 国旗等复合 emoji；
 * - 前缀/后缀各自限制最多 15 个 UTF-16 码元，拼接时优先保留完整前后缀并安全裁剪正文；
 * - 严格幂等：空消息、空白消息及已包裹对应前后缀的消息绝不重复包裹；
 * - 豁免规则：`+1` 与福袋口令（`lottery`）永远豁免，默认仅作用于手动发送，可选作用于自动场控。
 */

export const DANMAKU_MAX_CHARS = 50;
export const TAIL_PART_MAX_CHARS = 15;

export const EXEMPT_SOURCES = Object.freeze(
  new Set(["plus1", "+1", "lottery", "auto-lottery", "autolottery", "lottery-comment"])
);

export const AUTOMATED_SOURCES = Object.freeze(
  new Set(["loop", "autoreply", "enterwelcome", "giftthanks", "auto"])
);

/** 返回字符串的 Unicode 码点数量（代理对 emoji 计 1） */
export function countCodepoints(str) {
  return Array.from(String(str ?? "")).length;
}

/** 返回字符串的 UTF-16 码元长度（对齐抖音 EditorKit `str.length <= 50` 限制，代理对 emoji 计 2） */
export function countUtf16Units(str) {
  return String(str ?? "").length;
}

let cachedSegmenter = null;
let segmenterResolved = false;

function getGraphemeSegmenter() {
  if (segmenterResolved) return cachedSegmenter;
  segmenterResolved = true;
  try {
    cachedSegmenter =
      typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
        ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
        : null;
  } catch {
    cachedSegmenter = null;
  }
  return cachedSegmenter;
}

function splitGraphemes(input) {
  const seg = getGraphemeSegmenter();
  if (!seg) return Array.from(input);
  const out = [];
  for (const part of seg.segment(input)) {
    out.push(part.segment);
  }
  return out;
}

/**
 * 按 UTF-16 码元上限（`result.length <= maxUnits`）安全截取前缀：
 * 优先按 `Intl.Segmenter({ granularity: "grapheme" })` 逐字形簇累加（不支持时回退 `Array.from` 码点），
 * 绝不劈开代理对 / ZWJ / 肤色修饰符 / 国旗等复合 emoji。
 */
export function truncateUtf16Safe(str, maxUnits = DANMAKU_MAX_CHARS) {
  const limit = Math.max(0, Math.floor(Number(maxUnits) || 0));
  if (limit <= 0) return "";
  const input = String(str ?? "");
  if (input.length <= limit) return input;
  let out = "";
  let used = 0;
  for (const grapheme of splitGraphemes(input)) {
    if (used + grapheme.length > limit) break;
    out += grapheme;
    used += grapheme.length;
  }
  return out;
}

/** 按 UTF-16 码元预算（对齐抖音 50 `.length` 上限）且按完整 Unicode 码点安全截断，绝不劈开代理对 emoji */
export function truncateCodepoints(str, maxChars = DANMAKU_MAX_CHARS) {
  return truncateUtf16Safe(str, maxChars);
}

/**
 * 清洗单侧前缀/后缀：
 * - 换行转空格；
 * - 纯空白视为空字符串；
 * - 按 `edge` 去除外侧边缘空格（`prefix` 去前导空格、`suffix` 去尾部空格），保留内侧刻意留出的分隔空格（如 `"【粉丝】 "` / `" ～"`），
 *   确保即便经过外层 `.trim()` 后幂等检测依然严格成立；按 UTF-16 码元安全截断至 maxLen（默认 15）。
 */
export function normalizeTailPart(raw, maxLen = TAIL_PART_MAX_CHARS, { edge = "none" } = {}) {
  if (raw === undefined || raw === null) return "";
  let cleaned = String(raw).replace(/[\r\n]+/g, " ");
  if (!cleaned.trim()) return "";
  if (edge === "prefix") cleaned = cleaned.trimStart();
  else if (edge === "suffix") cleaned = cleaned.trimEnd();
  return truncateUtf16Safe(cleaned, maxLen);
}

/** 判定来源是否为永久豁免源（+1 / 福袋口令） */
export function isExemptTailSource(source) {
  if (!source) return false;
  return EXEMPT_SOURCES.has(String(source).trim().toLowerCase());
}

/** 判定来源是否为自动化场控发送 */
export function isAutomatedTailSource(hookCtx = {}) {
  if (hookCtx?.automated === true) return true;
  const src = String(hookCtx?.source || "").trim().toLowerCase();
  if (!src) return false;
  return AUTOMATED_SOURCES.has(src);
}

/**
 * 判定当前设置与发送上下文下是否应对消息应用小尾巴。
 */
export function shouldApplyTail(settings = {}, hookCtx = {}) {
  if (!settings || !settings.tailEnabled) return false;
  if (hookCtx?.skipTail === true || hookCtx?.meta?.skipTail === true) return false;

  const prefix = normalizeTailPart(settings.tailPrefix, TAIL_PART_MAX_CHARS, { edge: "prefix" });
  const suffix = normalizeTailPart(settings.tailSuffix, TAIL_PART_MAX_CHARS, { edge: "suffix" });
  if (!prefix && !suffix) return false;

  // +1 跟发与福袋口令必须原样发送，无论 tailApplyToAuto 是否开启都永久豁免
  if (isExemptTailSource(hookCtx?.source)) return false;

  // 自动发送（循环/欢迎/谢礼/自动回复）默认豁免，仅在 tailApplyToAuto=true 时应用
  if (isAutomatedTailSource(hookCtx) && !settings.tailApplyToAuto) {
    return false;
  }

  return true;
}

/**
 * 为弹幕正文拼接前缀与后缀，并保证：
 * 1. 空/纯空白正文直接返回 `""`；
 * 2. 豁免或未开启时原样返回 trim 后正文；
 * 3. 幂等：已含相同前缀或后缀时不重复拼接；
 * 4. 总 UTF-16 长度严格 `result.length <= maxChars`（默认 50 UTF-16 码元，对齐抖音输入框硬限），
 *    同时逐 Unicode 码点裁剪正文，绝不截断代理对 emoji 且完整保留前后缀。
 */
export function applyDanmakuTail(rawText, settings = {}, hookCtx = {}) {
  const body = String(rawText ?? "").trim();
  if (!body) return "";
  if (!shouldApplyTail(settings, hookCtx)) return body;

  const maxChars = Math.max(
    1,
    Math.floor(Number(settings.maxChars ?? DANMAKU_MAX_CHARS) || DANMAKU_MAX_CHARS)
  );
  const prefix = normalizeTailPart(settings.tailPrefix, TAIL_PART_MAX_CHARS, { edge: "prefix" });
  const suffix = normalizeTailPart(settings.tailSuffix, TAIL_PART_MAX_CHARS, { edge: "suffix" });

  // 幂等检测：判断正文是否已带相同前缀/后缀（避免重叠误判）
  const hasPrefix = prefix.length > 0 && body.startsWith(prefix);
  const afterPrefixStr = hasPrefix ? body.slice(prefix.length) : body;
  const hasSuffix = suffix.length > 0 && afterPrefixStr.endsWith(suffix);
  const innerStr = hasSuffix
    ? afterPrefixStr.slice(0, Math.max(0, afterPrefixStr.length - suffix.length))
    : afterPrefixStr;

  // 如果已完整包裹且 UTF-16 长度合法，原样返回（保证幂等与零额外改动）
  if ((prefix.length === 0 || hasPrefix) && (suffix.length === 0 || hasSuffix)) {
    if (body.length <= maxChars) return body;
  }

  const fixedLen = prefix.length + suffix.length;
  if (fixedLen >= maxChars) {
    // 极端自定义 maxChars 过小场景：优先保底按 UTF-16 安全截断，绝不拆开代理对
    return truncateUtf16Safe(`${prefix}${innerStr}${suffix}`, maxChars);
  }

  const bodyBudget = maxChars - fixedLen;
  const clippedInner = truncateUtf16Safe(innerStr, bodyBudget);

  return `${prefix}${clippedInner}${suffix}`;
}

/** 生成面板预览文本与 UTF-16 / 码点计数 */
export function buildTailPreview(sampleText = "主播666", settings = {}) {
  const effective = { ...settings, tailEnabled: true };
  const text = applyDanmakuTail(sampleText, effective, { source: "manual", automated: false });
  return {
    text,
    length: countUtf16Units(text),
    codepoints: countCodepoints(text),
    maxChars: DANMAKU_MAX_CHARS,
  };
}
