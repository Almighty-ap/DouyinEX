/**
 * F042 多预设循环发送纯函数与房间级调度器（纯 Node 可测，零 DOM / 外网 API 依赖）：
 * - 多套命名预设的归一化与不可变 CRUD（新建 / 切换 / 重命名 / 删除 / 编辑文案）；
 * - 平滑迁移与兜底兼容旧版 `loopLines`（数组或换行字符串）及 `loopTexts`；
 * - BUG-5 硬性安全钳位：`loopMin >= 1000`、`loopMax >= loopMin`、`loopLimitMin >= 1`；
 * - 顺序 / 随机取词器 + 连续 3 次发送失败自动熔断器；
 * - `createLoopRunner` 严格绑定房间级 `roomSignal`（彻底规避面板 `tabSignal.abort()` 误杀循环）。
 */

export const LOOP_MIN_FLOOR_MS = 1000;
export const LOOP_MAX_CEIL_MS = 600000;
export const LOOP_LIMIT_MIN_FLOOR = 1;
export const LOOP_LIMIT_MIN_CEIL = 1440;
export const LOOP_DEFAULT_MIN_MS = 3000;
export const LOOP_DEFAULT_MAX_MS = 5000;
export const LOOP_DEFAULT_LIMIT_MIN = 5;
export const LOOP_PRESETS_MAX = 30;
export const LOOP_PRESET_NAME_MAX = 32;
export const LOOP_CIRCUIT_BREAKER_LIMIT = 3;
export const DEFAULT_PRESET_ID = "default";
export const DEFAULT_PRESET_NAME = "默认预设";

function isBlankNumInput(val) {
  return val === undefined || val === null || (typeof val === "string" && val.trim() === "");
}

/** 将换行字符串或字符串数组规范化为非空去首尾空白的弹幕行数组 */
export function parseLoopLines(input) {
  if (Array.isArray(input)) {
    return input.map((item) => String(item ?? "").trim()).filter(Boolean);
  }
  if (typeof input === "string") {
    return input
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return [];
}

/** BUG-5 硬性安全钳位：任何零值、负数、NaN 或倒挂范围均无法绕过最小 1000ms 间隔 */
export function clampLoopTiming(raw = {}, fallback = {}) {
  const fbMinRaw = Number(fallback.loopMin);
  const fbMin =
    !isBlankNumInput(fallback.loopMin) && Number.isFinite(fbMinRaw)
      ? Math.min(LOOP_MAX_CEIL_MS, Math.max(LOOP_MIN_FLOOR_MS, Math.round(fbMinRaw)))
      : LOOP_DEFAULT_MIN_MS;

  const minNum = isBlankNumInput(raw.loopMin) ? NaN : Number(raw.loopMin);
  const loopMin = Number.isFinite(minNum)
    ? Math.min(LOOP_MAX_CEIL_MS, Math.max(LOOP_MIN_FLOOR_MS, Math.round(minNum)))
    : fbMin;

  const fbMaxRaw = Number(fallback.loopMax);
  const fbMax =
    !isBlankNumInput(fallback.loopMax) && Number.isFinite(fbMaxRaw)
      ? Math.min(LOOP_MAX_CEIL_MS, Math.max(LOOP_MIN_FLOOR_MS, Math.round(fbMaxRaw)))
      : LOOP_DEFAULT_MAX_MS;

  const maxNum = isBlankNumInput(raw.loopMax) ? NaN : Number(raw.loopMax);
  const baseMax = Number.isFinite(maxNum)
    ? Math.min(LOOP_MAX_CEIL_MS, Math.max(LOOP_MIN_FLOOR_MS, Math.round(maxNum)))
    : fbMax;
  const loopMax = Math.max(loopMin, baseMax);

  const fbLimitRaw = Number(fallback.loopLimitMin);
  const fbLimit =
    !isBlankNumInput(fallback.loopLimitMin) && Number.isFinite(fbLimitRaw)
      ? Math.min(LOOP_LIMIT_MIN_CEIL, Math.max(LOOP_LIMIT_MIN_FLOOR, Math.round(fbLimitRaw)))
      : LOOP_DEFAULT_LIMIT_MIN;

  const limitNum = isBlankNumInput(raw.loopLimitMin) ? NaN : Number(raw.loopLimitMin);
  const loopLimitMin = Number.isFinite(limitNum)
    ? Math.min(LOOP_LIMIT_MIN_CEIL, Math.max(LOOP_LIMIT_MIN_FLOOR, Math.round(limitNum)))
    : fbLimit;

  const loopRandom =
    raw.loopRandom !== undefined ? !!raw.loopRandom : !!fallback.loopRandom;

  return {
    loopMin,
    loopMax,
    loopLimitMin,
    loopRandom,
  };
}

export function normalizePresetName(raw, fallback = DEFAULT_PRESET_NAME) {
  const cleaned = String(raw ?? "")
    .replace(/[\r\n]+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  const chars = Array.from(cleaned);
  return chars.length > LOOP_PRESET_NAME_MAX
    ? chars.slice(0, LOOP_PRESET_NAME_MAX).join("")
    : cleaned;
}

/** 归一化单个预设对象 */
export function normalizePreset(raw = {}, fallbackTiming = {}, index = 0) {
  const src = raw && typeof raw === "object" ? raw : {};
  const timing = clampLoopTiming(src, fallbackTiming);
  const idRaw = typeof src.id === "string" ? src.id.trim() : "";
  const id = idRaw || (index === 0 ? DEFAULT_PRESET_ID : `preset_${index + 1}`);
  const fallbackName = index === 0 ? DEFAULT_PRESET_NAME : `预设 ${index + 1}`;
  const name = normalizePresetName(src.name, fallbackName);

  const linesSource =
    src.lines !== undefined
      ? src.lines
      : src.texts !== undefined
        ? src.texts
        : src.loopLines !== undefined
          ? src.loopLines
          : src.loopTexts;

  return {
    id,
    name,
    lines: parseLoopLines(linesSource),
    ...timing,
  };
}

/**
 * 归一化多预设列表，并自动兼容/迁移旧版 `loopLines` 与 `loopTexts`：
 * - 若分片已有有效预设数组（或 `{ presets }` 包装），按序归一化并去重 ID；
 * - 若分片为空，则优先从 `legacySettings.loopLines`、次选 `legacySettings.loopTexts` 构建默认预设；
 * - 保证始终至少包含 1 个预设。
 */
export function normalizeLoopPresets(rawShard, legacySettings = {}) {
  const fallbackTiming = clampLoopTiming(legacySettings || {});
  const rawList = Array.isArray(rawShard)
    ? rawShard
    : rawShard && typeof rawShard === "object" && Array.isArray(rawShard.presets)
      ? rawShard.presets
      : [];

  const out = [];
  const seenIds = new Set();

  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    if (out.length >= LOOP_PRESETS_MAX) break;
    const norm = normalizePreset(item, fallbackTiming, out.length);
    let uniqueId = norm.id;
    let suffix = 2;
    while (seenIds.has(uniqueId)) {
      uniqueId = `${norm.id}_${suffix++}`;
    }
    seenIds.add(uniqueId);
    out.push({ ...norm, id: uniqueId });
  }

  if (out.length > 0) return out;

  const legacyLines =
    legacySettings?.loopLines !== undefined
      ? parseLoopLines(legacySettings.loopLines)
      : parseLoopLines(legacySettings?.loopTexts);

  return [
    {
      id: DEFAULT_PRESET_ID,
      name: DEFAULT_PRESET_NAME,
      lines: legacyLines,
      ...fallbackTiming,
    },
  ];
}

export function resolveActivePreset(presets, activeId) {
  const list = Array.isArray(presets) && presets.length ? presets : normalizeLoopPresets([]);
  if (activeId) {
    const found = list.find((p) => p.id === activeId);
    if (found) return found;
  }
  return list[0];
}

function generatePresetId(existingIds, now = Date.now) {
  const base = `preset_${Math.max(1, Number(now()) || 1).toString(36)}`;
  if (!existingIds.has(base)) return base;
  let i = 2;
  while (existingIds.has(`${base}_${i}`)) i += 1;
  return `${base}_${i}`;
}

/** 新建预设（不可变返回 `{ presets, preset }`） */
export function createLoopPreset(presets, spec = {}, { now = Date.now } = {}) {
  const list = normalizeLoopPresets(presets);
  if (list.length >= LOOP_PRESETS_MAX) {
    return { presets: list, preset: list[list.length - 1], limited: true };
  }
  const existingIds = new Set(list.map((p) => p.id));
  const id =
    typeof spec.id === "string" && spec.id.trim() && !existingIds.has(spec.id.trim())
      ? spec.id.trim()
      : generatePresetId(existingIds, now);
  const defaultName = `预设 ${list.length + 1}`;
  const preset = normalizePreset(
    {
      ...spec,
      id,
      name: normalizePresetName(spec.name, defaultName),
      lines: spec.lines !== undefined ? spec.lines : [],
    },
    {},
    list.length
  );
  return { presets: [...list, preset], preset, limited: false };
}

/** 更新指定预设（支持改名、改文案、改间隔/限时/随机，严格套用 BUG-5 钳位） */
export function updateLoopPreset(presets, id, patch = {}) {
  const list = normalizeLoopPresets(presets);
  let updated = null;
  const next = list.map((p, idx) => {
    if (p.id !== id) return p;
    const merged = {
      ...p,
      ...(patch.name !== undefined ? { name: normalizePresetName(patch.name, p.name) } : {}),
      ...(patch.lines !== undefined ? { lines: parseLoopLines(patch.lines) } : {}),
      ...(patch.loopMin !== undefined ? { loopMin: patch.loopMin } : {}),
      ...(patch.loopMax !== undefined ? { loopMax: patch.loopMax } : {}),
      ...(patch.loopLimitMin !== undefined ? { loopLimitMin: patch.loopLimitMin } : {}),
      ...(patch.loopRandom !== undefined ? { loopRandom: !!patch.loopRandom } : {}),
    };
    // 若仅调高 loopMin 且未显式传 loopMax，允许 clampLoopTiming 自动抬升 loopMax >= loopMin
    updated = normalizePreset(merged, p, idx);
    return updated;
  });
  return { presets: next, preset: updated };
}

/** 重命名指定预设 */
export function renameLoopPreset(presets, id, newName) {
  const cleaned = normalizePresetName(newName, "");
  if (!cleaned) {
    const list = normalizeLoopPresets(presets);
    return { presets: list, preset: list.find((p) => p.id === id) || null, changed: false };
  }
  const res = updateLoopPreset(presets, id, { name: cleaned });
  return { ...res, changed: !!res.preset };
}

/** 删除指定预设；若删去最后一条则重建干净默认预设，保证列表永不为空 */
export function deleteLoopPreset(presets, id) {
  const list = normalizeLoopPresets(presets);
  const idx = list.findIndex((p) => p.id === id);
  if (idx < 0) {
    return { presets: list, nextActiveId: list[0].id, deleted: false };
  }
  const remaining = list.filter((p) => p.id !== id);
  if (!remaining.length) {
    const fresh = normalizeLoopPresets([]);
    return { presets: fresh, nextActiveId: fresh[0].id, deleted: true };
  }
  const nextIdx = Math.min(idx, remaining.length - 1);
  return { presets: remaining, nextActiveId: remaining[nextIdx].id, deleted: true };
}

/**
 * 顺序 / 随机弹幕行选择器（纯函数）：
 * - 顺序模式：按 `cursor % lines.length` 依次轮播并推进游标；
 * - 随机模式：使用可注入 `rng`（默认 `Math.random`）均匀选取下标。
 */
export function pickNextLoopLine(
  lines,
  { random = false, cursor = 0, rng = Math.random } = {}
) {
  const clean = parseLoopLines(lines);
  if (!clean.length) return { line: null, index: -1, nextCursor: 0 };

  if (random) {
    const rawR = Number(rng());
    const r = Number.isFinite(rawR) ? Math.min(0.999999999999, Math.max(0, rawR)) : 0;
    const index = Math.floor(r * clean.length);
    return {
      line: clean[index],
      index,
      nextCursor: cursor,
    };
  }

  const safeCursor = Number.isInteger(cursor) && cursor >= 0 ? cursor : 0;
  const index = safeCursor % clean.length;
  return {
    line: clean[index],
    index,
    nextCursor: (index + 1) % clean.length,
  };
}

/** 连续失败熔断计数器（默认连续失败 3 次触发熔断） */
export function createCircuitBreaker(limit = LOOP_CIRCUIT_BREAKER_LIMIT) {
  const maxFailures = Math.max(1, Math.floor(Number(limit) || LOOP_CIRCUIT_BREAKER_LIMIT));
  let failures = 0;

  return {
    recordSuccess() {
      failures = 0;
      return { failures, tripped: false };
    },
    recordFailure() {
      failures += 1;
      return { failures, tripped: failures >= maxFailures };
    },
    getFailures() {
      return failures;
    },
    isTripped() {
      return failures >= maxFailures;
    },
    reset() {
      failures = 0;
    },
    getLimit() {
      return maxFailures;
    },
  };
}

function randomDelayMs(minMs, maxMs, rng = Math.random) {
  const lo = Math.max(LOOP_MIN_FLOOR_MS, Math.round(minMs));
  const hi = Math.max(lo, Math.round(maxMs));
  if (hi === lo) return lo;
  const rawR = Number(rng());
  const r = Number.isFinite(rawR) ? Math.min(0.999999999999, Math.max(0, rawR)) : 0;
  return lo + Math.floor(r * (hi - lo + 1));
}

const SOFT_SKIP_REASONS = new Set(["draft_active", "rate_limited"]);

/**
 * 创建房间级多预设循环发送调度器（零 DOM 依赖，纯 Node 可测）：
 * - 生命周期严格锚定 `roomSignal`（仅在切房/卸载时终止）；
 * - 面板点击「开始」时绝不覆写 `roomSignal`，因此关闭面板或切换 Tab（`tabSignal.abort()`）绝不会中断运行中的循环；
 * - 统一走 `chatSender.sendChat(line, { record: false, source: "loop", allowExpand: false, respectDraft: true, minGapMs: preset.loopMin })`；
 * - 连续 3 次真实发送失败自动熔断停止并通知；草稿礼让 / 令牌桶冷却时不推进游标并顺延下一轮重试同一行。
 */
export function createLoopRunner({
  roomSignal = null,
  getPreset,
  chatSender,
  onNotify = () => {},
  circuitBreakerLimit = LOOP_CIRCUIT_BREAKER_LIMIT,
  setTimeoutFn = (fn, ms) => setTimeout(fn, ms),
  clearTimeoutFn = (id) => clearTimeout(id),
  rng = Math.random,
} = {}) {
  let running = false;
  let tickTimer = null;
  let stopTimer = null;
  let cursor = 0;
  let sentCount = 0;
  let activePresetId = null;
  let activePresetName = "";
  let lastStopReason = null;
  let runSeq = 0;

  const breaker = createCircuitBreaker(circuitBreakerLimit);
  const stateListeners = new Set();

  function isRoomAborted() {
    return !!roomSignal?.aborted;
  }

  function getSnapshot() {
    return {
      running,
      sentCount,
      consecutiveFailures: breaker.getFailures(),
      activePresetId,
      activePresetName,
      lastStopReason,
    };
  }

  function emitState() {
    const snap = getSnapshot();
    for (const fn of Array.from(stateListeners)) {
      try {
        fn(snap);
      } catch {}
    }
  }

  function clearTimers() {
    if (tickTimer !== null && tickTimer !== undefined) {
      clearTimeoutFn(tickTimer);
      tickTimer = null;
    }
    if (stopTimer !== null && stopTimer !== undefined) {
      clearTimeoutFn(stopTimer);
      stopTimer = null;
    }
  }

  function stop(reason = "manual") {
    const wasRunning = running;
    running = false;
    runSeq += 1;
    clearTimers();
    if (wasRunning) {
      lastStopReason = reason;
      emitState();
    }
    return wasRunning;
  }

  async function sendOneLine(sender, line, { minGapMs } = {}) {
    let lastReason = null;
    let unsub = null;
    if (typeof sender?.onSendResult === "function") {
      unsub = sender.onSendResult((info) => {
        if (info && info.source === "loop") {
          lastReason = info.reason || null;
        }
      });
    }
    const effectiveMinGapMs = Number.isFinite(Number(minGapMs))
      ? Math.min(LOOP_MAX_CEIL_MS, Math.max(LOOP_MIN_FLOOR_MS, Math.round(Number(minGapMs))))
      : LOOP_DEFAULT_MIN_MS;
    try {
      const ok = await sender.sendChat(line, {
        record: false,
        source: "loop",
        allowExpand: false,
        respectDraft: true,
        minGapMs: effectiveMinGapMs,
      });
      return { ok: !!ok, reason: lastReason };
    } catch {
      return { ok: false, reason: "exception" };
    } finally {
      try {
        unsub?.();
      } catch {}
    }
  }

  async function tick(seq) {
    if (!running || seq !== runSeq || isRoomAborted()) {
      if (isRoomAborted()) stop("room_aborted");
      return;
    }

    const rawPreset = typeof getPreset === "function" ? getPreset(activePresetId) : null;
    const preset = rawPreset ? normalizePreset(rawPreset) : null;
    if (!preset || !preset.lines.length) {
      onNotify("当前预设没有可发送的弹幕，循环已停止", "info");
      stop("empty_lines");
      return;
    }

    activePresetId = preset.id;
    activePresetName = preset.name;

    const picked = pickNextLoopLine(preset.lines, {
      random: preset.loopRandom,
      cursor,
      rng,
    });
    if (!picked.line) {
      stop("empty_lines");
      return;
    }

    const { ok, reason } = await sendOneLine(chatSender, picked.line, {
      minGapMs: preset.loopMin,
    });

    if (!running || seq !== runSeq || isRoomAborted()) {
      if (isRoomAborted()) stop("room_aborted");
      return;
    }

    if (ok) {
      cursor = picked.nextCursor;
      sentCount += 1;
      breaker.recordSuccess();
      emitState();
    } else if (reason && SOFT_SKIP_REASONS.has(reason)) {
      // 草稿礼让或令牌桶限频：保持 cursor 不变，下一轮重试同一行，不计入熔断失败次数
    } else {
      const status = breaker.recordFailure();
      emitState();
      if (status.tripped) {
        onNotify(
          `连续 ${breaker.getLimit()} 次发送失败，已自动熔断停止循环发送`,
          "error"
        );
        stop("circuit_breaker");
        return;
      }
    }

    const delay = randomDelayMs(preset.loopMin, preset.loopMax, rng);
    tickTimer = setTimeoutFn(() => {
      tick(seq);
    }, delay);
  }

  /**
   * 启动循环发送：仅接受可选 `presetId`，严禁接受/替换外部 `tabSignal`。
   */
  function start({ presetId = null } = {}) {
    if (running || isRoomAborted()) return false;
    if (!chatSender || typeof chatSender.sendChat !== "function") {
      onNotify("聊天发送管线未就绪", "error");
      return false;
    }

    const rawPreset = typeof getPreset === "function" ? getPreset(presetId) : null;
    const preset = rawPreset ? normalizePreset(rawPreset) : null;
    if (!preset || !preset.lines.length) {
      onNotify("请先在当前预设中填写弹幕（一行一条）", "info");
      return false;
    }

    running = true;
    cursor = 0;
    sentCount = 0;
    activePresetId = preset.id;
    activePresetName = preset.name;
    lastStopReason = null;
    breaker.reset();
    runSeq += 1;
    const seq = runSeq;

    const limitMs = preset.loopLimitMin * 60 * 1000;
    stopTimer = setTimeoutFn(() => {
      if (running && seq === runSeq) {
        onNotify(`已达定时上限（${preset.loopLimitMin} 分钟），循环发送已自动停止`, "info");
        stop("time_limit");
      }
    }, limitMs);

    emitState();
    tick(seq);
    return true;
  }

  function onState(fn) {
    if (typeof fn !== "function") return () => {};
    stateListeners.add(fn);
    return () => stateListeners.delete(fn);
  }

  const onRoomAbort = () => stop("room_aborted");
  roomSignal?.addEventListener?.("abort", onRoomAbort, { once: true });

  function dispose() {
    roomSignal?.removeEventListener?.("abort", onRoomAbort);
    stop("disposed");
    stateListeners.clear();
  }

  return {
    start,
    stop,
    dispose,
    isRunning: () => running,
    getState: getSnapshot,
    onState,
  };
}
