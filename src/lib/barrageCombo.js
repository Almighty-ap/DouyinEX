/**
 * 悬浮弹幕重复聚合（F049）与自定义样式覆写（F050 / F052）纯函数库。
 * 零 DOM / GM / 浏览器全局依赖，可直接供纯 Node 单元测试与模块运行时复用。
 */

export const COMBO_WINDOW_MIN_SEC = 3;
export const COMBO_WINDOW_MAX_SEC = 30;
export const COMBO_WINDOW_DEFAULT_SEC = 10;

export const COMBO_MAX_FONT_MIN = 24;
export const COMBO_MAX_FONT_MAX = 40;
export const COMBO_MAX_FONT_DEFAULT = 40;
export const COMBO_FONT_HARD_CAP = 40;

export const COMBO_DEFAULT_MAX_BUCKETS = 300;

export const STYLE_FONT_MIN = 14;
export const STYLE_FONT_MAX = 40;
export const STYLE_FONT_DEFAULT = 22;

export const STYLE_OPACITY_MIN = 20;
export const STYLE_OPACITY_MAX = 100;
export const STYLE_OPACITY_DEFAULT = 90;

export const STYLE_STROKES = Object.freeze(["default", "strong", "none"]);
export const STYLE_AREAS = Object.freeze(["", "top25", "top50", "top75", "full"]);

/** 将 F052 面板区域枚举映射至 `src/lib/barrage.js` `DM_AREAS` 预设键 */
export const CUSTOM_AREA_TO_PRESET = Object.freeze({
  top25: "top",
  top50: "half",
  top75: "upper75",
  full: "full",
});

export const STRONG_TEXT_SHADOW =
  "-2px -2px 0 rgba(0, 0, 0, .95), 2px -2px 0 rgba(0, 0, 0, .95), -2px 2px 0 rgba(0, 0, 0, .95), 2px 2px 0 rgba(0, 0, 0, .95), 0 0 6px rgba(0, 0, 0, .95)";

function clampFinite(value, min, max, fallback) {
  const n = value === undefined || value === null || value === "" ? NaN : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * 归一化弹幕聚合匹配键：
 * - `fuzzy = true`：NFKC 全半角统一 + 小写 + 去除空白/零宽字符/中英文标点（纯标点回退去空白原串，保留表情符号）；
 * - `fuzzy = false`：仅做首尾去空白精确匹配。
 */
export function normalizeComboKey(text, fuzzy = true) {
  if (text === undefined || text === null) return "";
  const raw = String(text).replace(/[\u200B-\u200D\uFEFF]/g, "").trim();
  if (!raw) return "";
  if (!fuzzy) return raw;

  const folded = raw.normalize("NFKC").toLowerCase();
  const stripped = folded.replace(/[\s\p{P}]+/gu, "");
  if (stripped) return stripped;
  return folded.replace(/\s+/g, "");
}

/**
 * 根据基础字号与连击次数计算平滑对数热度字号，硬性封顶 `<= 40px`（且不超过用户 `maxFontSize`）。
 */
export function calcComboFontSize(
  baseFontSize = 20,
  count = 1,
  maxFontSize = COMBO_MAX_FONT_DEFAULT
) {
  const cap = Math.min(
    COMBO_FONT_HARD_CAP,
    Math.round(
      clampFinite(maxFontSize, COMBO_MAX_FONT_MIN, COMBO_MAX_FONT_MAX, COMBO_MAX_FONT_DEFAULT)
    )
  );
  const base = Math.min(
    COMBO_FONT_HARD_CAP,
    Math.round(clampFinite(baseFontSize, 10, COMBO_FONT_HARD_CAP, 20))
  );
  const n = Math.max(1, Math.floor(Number(count) || 1));
  if (n <= 1) return base;
  if (base >= cap) return Math.min(COMBO_FONT_HARD_CAP, base);

  // 对数平滑曲线：count=2 起显著抬升，count=64 达到上限并平稳封顶
  const progress = Math.min(1, Math.log2(n) / Math.log2(64));
  return Math.min(cap, Math.round(base + (cap - base) * progress));
}

/** 根据连击数划分视觉热度档位（0=未聚合, 1=升温 ×2~×4, 2=热门 ×5~×14, 3=刷屏 ×15+） */
export function getComboHeatLevel(count = 1) {
  const n = Math.floor(Number(count) || 1);
  if (n < 2) return 0;
  if (n < 5) return 1;
  if (n < 15) return 2;
  return 3;
}

/** 格式化连击角标文案 */
export function formatComboBadge(count = 1) {
  const n = Math.floor(Number(count) || 1);
  return n >= 2 ? `\u00d7${n}` : "";
}

/**
 * 滑动时间窗弹幕聚合状态机（LRU 有界桶 + 惰性/主动过期淘汰，防止高速房内存泄漏）。
 */
export function createComboTracker({
  windowSec = COMBO_WINDOW_DEFAULT_SEC,
  maxScaleFont = COMBO_MAX_FONT_DEFAULT,
  normalize = true,
  maxBuckets = COMBO_DEFAULT_MAX_BUCKETS,
  now = () => Date.now(),
  isAlive = () => true,
  onEvict = null,
} = {}) {
  const buckets = new Map(); // key -> { key, target, count, baseFontSize, createdAt, lastSeenAt }

  const cfg = {
    windowMs:
      clampFinite(windowSec, COMBO_WINDOW_MIN_SEC, COMBO_WINDOW_MAX_SEC, COMBO_WINDOW_DEFAULT_SEC) *
      1000,
    maxScaleFont: Math.min(
      COMBO_FONT_HARD_CAP,
      Math.round(
        clampFinite(maxScaleFont, COMBO_MAX_FONT_MIN, COMBO_MAX_FONT_MAX, COMBO_MAX_FONT_DEFAULT)
      )
    ),
    normalize: !!normalize,
    maxBuckets: Math.max(1, Math.floor(clampFinite(maxBuckets, 1, 5000, COMBO_DEFAULT_MAX_BUCKETS))),
  };

  function emitEvict(bucket, reason) {
    if (typeof onEvict === "function") {
      try {
        onEvict(bucket, reason);
      } catch {}
    }
  }

  function isBucketAlive(bucket, currentTime) {
    if (currentTime - bucket.lastSeenAt > cfg.windowMs) return false;
    try {
      return !!isAlive(bucket.target, bucket);
    } catch {
      return false;
    }
  }

  function configure(next = {}) {
    if (!next || typeof next !== "object") return;
    if (next.windowSec !== undefined) {
      cfg.windowMs =
        clampFinite(
          next.windowSec,
          COMBO_WINDOW_MIN_SEC,
          COMBO_WINDOW_MAX_SEC,
          COMBO_WINDOW_DEFAULT_SEC
        ) * 1000;
    }
    if (next.maxScaleFont !== undefined) {
      cfg.maxScaleFont = Math.min(
        COMBO_FONT_HARD_CAP,
        Math.round(
          clampFinite(
            next.maxScaleFont,
            COMBO_MAX_FONT_MIN,
            COMBO_MAX_FONT_MAX,
            COMBO_MAX_FONT_DEFAULT
          )
        )
      );
    }
    if (next.normalize !== undefined) {
      const nextNorm = !!next.normalize;
      if (nextNorm !== cfg.normalize) {
        cfg.normalize = nextNorm;
        clear("reconfigure");
      }
    }
    if (next.maxBuckets !== undefined) {
      cfg.maxBuckets = Math.max(
        1,
        Math.floor(clampFinite(next.maxBuckets, 1, 5000, COMBO_DEFAULT_MAX_BUCKETS))
      );
      enforceCap(now());
    }
  }

  function getKey(text) {
    return normalizeComboKey(text, cfg.normalize);
  }

  /** 清理全部超时或节点已销毁的桶，返回淘汰数量 */
  function purge(at = now()) {
    let removed = 0;
    for (const [k, bucket] of buckets) {
      if (!isBucketAlive(bucket, at)) {
        buckets.delete(k);
        emitEvict(bucket, "expired");
        removed += 1;
      }
    }
    return removed;
  }

  function enforceCap(at) {
    if (buckets.size < cfg.maxBuckets) return;
    purge(at);
    while (buckets.size >= cfg.maxBuckets) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = buckets.get(oldestKey);
      buckets.delete(oldestKey);
      emitEvict(oldest, "cap");
    }
  }

  /**
   * 尝试将新到达的弹幕合并到窗口内已存在的活跃桶：
   * - 命中：`count += 1`，刷新滑动时间窗与 LRU 顺序，返回 `{ merged: true, key, count, fontSize, heat, badge, target, bucket }`；
   * - 未命中（或旧桶已过期/失活）：淘汰旧桶并返回 `{ merged: false, key }`。
   */
  function tryMerge(text, { now: at = now(), key: explicitKey = null } = {}) {
    const key = explicitKey || getKey(text);
    if (!key) return { merged: false, key: "" };

    const bucket = buckets.get(key);
    if (!bucket) return { merged: false, key };

    if (!isBucketAlive(bucket, at)) {
      buckets.delete(key);
      emitEvict(bucket, "expired");
      return { merged: false, key };
    }

    bucket.count += 1;
    bucket.lastSeenAt = at;
    // 刷新 LRU 位置，热点弹幕永不被高速新词挤掉
    buckets.delete(key);
    buckets.set(key, bucket);

    const fontSize = calcComboFontSize(bucket.baseFontSize, bucket.count, cfg.maxScaleFont);
    const heat = getComboHeatLevel(bucket.count);
    return {
      merged: true,
      key,
      count: bucket.count,
      fontSize,
      heat,
      badge: formatComboBadge(bucket.count),
      target: bucket.target,
      bucket,
    };
  }

  /** 在弹幕真正挂载并启动动画后登记活跃桶 */
  function register(text, target, { baseFontSize = 20, key: explicitKey = null, now: at = now() } = {}) {
    const key = explicitKey || getKey(text);
    if (!key) return null;

    if (buckets.has(key)) {
      const prev = buckets.get(key);
      buckets.delete(key);
      emitEvict(prev, "replaced");
    } else {
      enforceCap(at);
    }

    const safeBase = Math.min(
      COMBO_FONT_HARD_CAP,
      Math.round(clampFinite(baseFontSize, 10, COMBO_FONT_HARD_CAP, 20))
    );
    const bucket = {
      key,
      target,
      count: 1,
      baseFontSize: safeBase,
      createdAt: at,
      lastSeenAt: at,
    };
    buckets.set(key, bucket);
    return bucket;
  }

  /** 动画结束或节点移除时精确移除对应桶（提供 expectedTarget 可防止误删同名新桶） */
  function remove(key, expectedTarget = null) {
    if (!key) return false;
    const bucket = buckets.get(key);
    if (!bucket) return false;
    if (expectedTarget !== null && bucket.target !== expectedTarget) return false;
    buckets.delete(key);
    emitEvict(bucket, "removed");
    return true;
  }

  function clear(reason = "clear") {
    if (!buckets.size) return;
    const list = Array.from(buckets.values());
    buckets.clear();
    for (const bucket of list) emitEvict(bucket, reason);
  }

  return {
    configure,
    getKey,
    tryMerge,
    register,
    remove,
    purge,
    clear,
    getBucket: (key) => buckets.get(key) || null,
    size: () => buckets.size,
    getConfig: () => ({ ...cfg }),
  };
}

/**
 * 归一化单色配置字符串：
 * - 空串或非法值返回 `""`（代表保留弹幕原色）；
 * - 支持 `#RGB` / `RGB`（展开为 6 位）与 `#RRGGBB` / `RRGGBB`（统一小写 `#rrggbb`）。
 */
export function normalizeHexColor(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const m3 = trimmed.match(/^#?([0-9a-fA-F]{3})$/);
  if (m3) {
    const [r, g, b] = m3[1].toLowerCase().split("");
    return `#${r}${r}${g}${g}${b}${b}`;
  }
  const m6 = trimmed.match(/^#?([0-9a-fA-F]{6})$/);
  if (m6) {
    return `#${m6[1].toLowerCase()}`;
  }
  return "";
}

/** 将面板区域键（top25/top50/top75/full）转换为 `resolveArea` 识别的预设键 */
export function mapCustomAreaToPreset(area) {
  if (typeof area !== "string") return null;
  const key = area.trim();
  if (!key) return null;
  return CUSTOM_AREA_TO_PRESET[key] || null;
}

/**
 * 根据 F050 / F052 配置构造符合 `danmakuBridge.registerStyleOverride` 与 `resolveDanmakuStyle`
 * 契约的样式覆写补丁对象（未开启的维度严格不输出，避免污染原生设置）。
 */
export function buildDanmakuStyleOverride(settings = {}) {
  const s = settings && typeof settings === "object" ? settings : {};
  const patch = {};

  if (s.dmStripFancyBg) {
    patch.stripBackground = true;
  }

  if (s.dmStyleOverride) {
    patch.fontSize = Math.round(
      clampFinite(s.dmCustomFontSize, STYLE_FONT_MIN, STYLE_FONT_MAX, STYLE_FONT_DEFAULT)
    );
    const opacityPct = Math.round(
      clampFinite(s.dmCustomOpacity, STYLE_OPACITY_MIN, STYLE_OPACITY_MAX, STYLE_OPACITY_DEFAULT)
    );
    patch.opacity = opacityPct / 100;

    const monoColor = normalizeHexColor(s.dmCustomMonoColor);
    if (monoColor) {
      patch.monoColor = monoColor;
    }

    if (s.dmCustomStroke === "none") {
      patch.stroke = "none";
      patch.textShadow = "none";
    } else if (s.dmCustomStroke === "strong") {
      patch.stroke = STRONG_TEXT_SHADOW;
      patch.textShadow = STRONG_TEXT_SHADOW;
    }

    const mappedArea = mapCustomAreaToPreset(s.dmCustomArea);
    if (mappedArea) {
      patch.area = mappedArea;
    }
  }

  return patch;
}
