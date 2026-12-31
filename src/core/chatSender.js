/**
 * 可插拔多级聊天发送管线：
 * - `registerSenderTier(priority, name, fn)`：支持渐进式 Tier 1~4 发送通道注册（数值越小优先级越高）
 * - `registerBeforeSendHook(priority, fn)`：供 `DanmakuTail` 等模块在发送前变换或拦截文本
 * - 共享令牌桶速率限制 + 自动场控草稿/折叠态礼让守卫
 * - 修复 BUG-7：`sendChat(text, { record = false, ... })` 默认不记入手动发送历史，仅显式传 `record: true` 时记录
 */

const CHAT_EDITOR_SEL = ".webcast-chatroom___input-container .editor-kit-container";
const PLAYER_TEXTAREA_SEL = '.douyin-player textarea[placeholder="说点什么"], .douyin-player textarea';
const ZERO_WIDTH = String.fromCharCode(0x200b);

function getDefaultDoc() {
  return typeof document !== "undefined" ? document : null;
}

function stripZeroWidth(str) {
  return String(str || "").split(ZERO_WIDTH).join("").trim();
}

/**
 * 共享令牌桶限频器（支持自定义时间源，便于毫秒级纯 Node 单测）。
 */
export function createTokenBucket({
  capacity = 5,
  refillIntervalMs = 1000,
  minGapMs = 0,
  now = () => Date.now(),
} = {}) {
  let tokens = capacity;
  let lastRefillAt = now();
  let lastConsumeAt = -Infinity;

  function refill(ts) {
    if (refillIntervalMs <= 0) {
      tokens = capacity;
      lastRefillAt = ts;
      return;
    }
    const elapsed = Math.max(0, ts - lastRefillAt);
    const gained = Math.floor(elapsed / refillIntervalMs);
    if (gained > 0) {
      tokens = Math.min(capacity, tokens + gained);
      lastRefillAt += gained * refillIntervalMs;
    }
  }

  return {
    canConsume(overrideMinGapMs) {
      const ts = now();
      refill(ts);
      const gap = overrideMinGapMs !== undefined ? overrideMinGapMs : minGapMs;
      if (gap > 0 && ts - lastConsumeAt < gap) return false;
      return tokens >= 1;
    },
    tryConsume(overrideMinGapMs) {
      const ts = now();
      refill(ts);
      const gap = overrideMinGapMs !== undefined ? overrideMinGapMs : minGapMs;
      if (gap > 0 && ts - lastConsumeAt < gap) return false;
      if (tokens < 1) return false;
      tokens -= 1;
      lastConsumeAt = ts;
      return true;
    },
    getTokens() {
      refill(now());
      return tokens;
    },
    reset() {
      tokens = capacity;
      lastRefillAt = now();
      lastConsumeAt = -Infinity;
    },
  };
}

/**
 * 检测聊天输入框当前是否处于聚焦状态或已有用户未发送草稿（草稿礼让守卫）。
 */
export function isInputFocusedOrHasDraft(doc = getDefaultDoc()) {
  if (!doc || typeof doc.querySelector !== "function") return false;
  const active = doc.activeElement;

  const editor = doc.querySelector(CHAT_EDITOR_SEL);
  if (editor) {
    if (active === editor || (active && typeof editor.contains === "function" && editor.contains(active))) {
      return true;
    }
    const rawText = typeof editor.innerText === "string" ? editor.innerText : editor.textContent || "";
    if (stripZeroWidth(rawText).length > 0) return true;
  }

  const textarea = doc.querySelector(PLAYER_TEXTAREA_SEL);
  if (textarea) {
    if (active === textarea) return true;
    if (stripZeroWidth(textarea.value || "").length > 0) return true;
  }

  return false;
}

/**
 * 检测评论区当前是否处于折叠/隐藏状态。
 */
export function isChatCollapsed(doc = getDefaultDoc()) {
  if (!doc || typeof doc.querySelector !== "function") return false;
  if (doc.querySelector('.chat_room_fold, [class*="chat_room_fold"]')) return true;
  const rightBg =
    (typeof doc.getElementById === "function" &&
      (doc.getElementById("RightBackgroundLayout") || doc.getElementById("chatroom"))) ||
    null;
  if (rightBg && typeof rightBg.getBoundingClientRect === "function") {
    const rect = rightBg.getBoundingClientRect();
    if (rect.width < 20) return true;
  }
  const editor = doc.querySelector(CHAT_EDITOR_SEL);
  if (editor && typeof editor.getClientRects === "function") {
    if (editor.getClientRects().length === 0) return true;
  }
  return false;
}

const AUTOMATED_SOURCES = new Set(["loop", "autoReply", "enterWelcome", "giftThanks", "auto"]);
const AUTO_MIN_GAP_FLOOR_MS = 1000;
const AUTO_DEFAULT_MIN_GAP_MS = 3000;

function clampAutoMinGapMs(minGapMs) {
  if (minGapMs === undefined || minGapMs === null) return undefined;
  if (typeof minGapMs === "string" && minGapMs.trim() === "") return undefined;
  const n = Number(minGapMs);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(AUTO_MIN_GAP_FLOOR_MS, Math.round(n));
}

function isAutomatedSource(automated, source) {
  return automated === true || (automated === undefined && AUTOMATED_SOURCES.has(source));
}

/**
 * 创建聊天发送管线实例。
 */
export function createChatSender({
  doc = null,
  now = () => Date.now(),
  rateLimiter = null,
  autoRateLimiter = null,
  loopRateLimiter = null,
} = {}) {
  const resolveDoc = () => doc || getDefaultDoc();

  const tiers = new Map(); // name -> { priority, name, fn, order }
  const beforeHooks = new Map(); // id -> { priority, id, fn, order }
  const resultListeners = new Set();
  let historyRecorder = null;
  let seq = 0;
  let sendQueueTail = Promise.resolve();

  function enqueueSend(task) {
    const next = sendQueueTail.then(task, task);
    sendQueueTail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  let manualBucket =
    rateLimiter || createTokenBucket({ capacity: 6, refillIntervalMs: 600, minGapMs: 0, now });
  let autoBucket =
    autoRateLimiter ||
    createTokenBucket({
      capacity: 3,
      refillIntervalMs: 4000,
      minGapMs: AUTO_DEFAULT_MIN_GAP_MS,
      now,
    });
  let loopBucket =
    loopRateLimiter ||
    createTokenBucket({
      capacity: 3,
      refillIntervalMs: AUTO_MIN_GAP_FLOOR_MS,
      minGapMs: AUTO_DEFAULT_MIN_GAP_MS,
      now,
    });

  function getSortedTiers() {
    return Array.from(tiers.values()).sort((a, b) => a.priority - b.priority || a.order - b.order);
  }

  function getSortedHooks() {
    return Array.from(beforeHooks.values()).sort(
      (a, b) => a.priority - b.priority || a.order - b.order
    );
  }

  function registerSenderTier(priority, name, fn) {
    if (!name || typeof fn !== "function") {
      throw new Error("registerSenderTier: requires (priority, name, fn)");
    }
    const prio = Number.isFinite(Number(priority)) ? Number(priority) : 100;
    tiers.set(name, { priority: prio, name, fn, order: ++seq });
    return () => {
      if (tiers.get(name)?.fn === fn) tiers.delete(name);
    };
  }

  function unregisterSenderTier(name) {
    return tiers.delete(name);
  }

  function registerBeforeSendHook(priority, nameOrFn, maybeFn) {
    const prio = Number.isFinite(Number(priority)) ? Number(priority) : 100;
    const isNamed = typeof nameOrFn === "string";
    const id = isNamed ? nameOrFn : `hook_${++seq}`;
    const fn = isNamed ? maybeFn : nameOrFn;
    if (typeof fn !== "function") {
      throw new Error("registerBeforeSendHook: hook must be a function");
    }
    beforeHooks.set(id, { priority: prio, id, fn, order: ++seq });
    return () => {
      if (beforeHooks.get(id)?.fn === fn) beforeHooks.delete(id);
    };
  }

  function registerHistoryRecorder(fn) {
    historyRecorder = typeof fn === "function" ? fn : null;
    return () => {
      if (historyRecorder === fn) historyRecorder = null;
    };
  }

  function onSendResult(fn, { signal } = {}) {
    if (typeof fn !== "function" || signal?.aborted) return () => {};
    resultListeners.add(fn);
    const unsub = () => {
      resultListeners.delete(fn);
      signal?.removeEventListener?.("abort", unsub);
    };
    signal?.addEventListener?.("abort", unsub, { once: true });
    return unsub;
  }

  function notifyResult(info) {
    resultListeners.forEach((fn) => {
      try {
        fn(info);
      } catch {}
    });
  }

  function resolveRateLimit(isAuto, source, minGapMs) {
    if (!isAuto) {
      return { bucket: manualBucket, gapMs: minGapMs };
    }
    const clampedGap = clampAutoMinGapMs(minGapMs);
    if (source === "loop") {
      return { bucket: loopBucket, gapMs: clampedGap };
    }
    return { bucket: autoBucket, gapMs: clampedGap };
  }

  function configureRateLimiter(cfg = {}) {
    if (cfg.manual) manualBucket = createTokenBucket({ ...cfg.manual, now });
    if (cfg.auto) autoBucket = createTokenBucket({ ...cfg.auto, now });
    if (cfg.loop) loopBucket = createTokenBucket({ ...cfg.loop, now });
    if (!cfg.manual && !cfg.auto && !cfg.loop && Object.keys(cfg).length) {
      manualBucket = createTokenBucket({ ...cfg, now });
    }
  }

  function resetRateLimiter() {
    manualBucket.reset();
    autoBucket.reset();
    loopBucket.reset();
  }

  function canSendNow({ automated, source = "unknown", minGapMs } = {}) {
    const isAuto = isAutomatedSource(automated, source);
    const { bucket, gapMs } = resolveRateLimit(isAuto, source, minGapMs);
    return bucket.canConsume(gapMs);
  }

  async function sendChatDetailed(
    rawText,
    {
      record = false,
      source = "unknown",
      allowExpand = false,
      bypassHooks = false,
      respectDraft,
      automated,
      minGapMs,
      respectRateLimit = true,
      meta = {},
    } = {}
  ) {
    const initialText = String(rawText == null ? "" : rawText).trim();
    if (!initialText) {
      return { ok: false, text: "", tier: null, reason: "empty" };
    }

    const isAuto = isAutomatedSource(automated, source);
    const shouldRespectDraft = respectDraft !== undefined ? !!respectDraft : isAuto;

    return enqueueSend(async () => {
      const d = resolveDoc();

      // 获取串行锁后再校验草稿礼让守卫：绝不打断或覆盖用户正在输入的内容
      if (shouldRespectDraft && isInputFocusedOrHasDraft(d)) {
        const res = { ok: false, text: initialText, tier: null, reason: "draft_active", source };
        notifyResult(res);
        return res;
      }

      // 自动发送严禁在后台强行展开被折叠的评论区
      const effectiveAllowExpand = isAuto ? false : !!allowExpand;
      const collapsed = isChatCollapsed(d);
      if (isAuto && collapsed && !effectiveAllowExpand) {
        const res = { ok: false, text: initialText, tier: null, reason: "chat_collapsed", source };
        notifyResult(res);
        return res;
      }

      // beforeSend 钩子（如 DanmakuTail 小尾巴）
      let text = initialText;
      if (!bypassHooks) {
        const hookCtx = {
          source,
          record: !!record,
          allowExpand: effectiveAllowExpand,
          automated: isAuto,
          meta,
        };
        for (const hook of getSortedHooks()) {
          try {
            const out = await hook.fn(text, hookCtx);
            if (typeof out === "string") {
              text = out.trim();
            } else if (out && typeof out === "object") {
              if (out.cancel) {
                const res = {
                  ok: false,
                  text,
                  tier: null,
                  reason: out.reason || "cancelled",
                  source,
                };
                notifyResult(res);
                return res;
              }
              if (typeof out.text === "string") {
                text = out.text.trim();
              }
            }
          } catch {}
        }
      }

      if (!text) {
        const res = { ok: false, text: "", tier: null, reason: "empty_after_hooks", source };
        notifyResult(res);
        return res;
      }

      // 获取锁后仅检查令牌桶配额（不提前扣减）：仅在发送真实成功后才消耗令牌，避免失败误锁 3s
      const rateLimitInfo = respectRateLimit ? resolveRateLimit(isAuto, source, minGapMs) : null;
      if (rateLimitInfo && !rateLimitInfo.bucket.canConsume(rateLimitInfo.gapMs)) {
        const res = { ok: false, text, tier: null, reason: "rate_limited", source };
        notifyResult(res);
        return res;
      }

      const activeTiers = getSortedTiers();
      if (!activeTiers.length) {
        const res = { ok: false, text, tier: null, reason: "no_tier", source };
        notifyResult(res);
        return res;
      }

      const sendCtx = {
        text,
        originalText: initialText,
        record: !!record,
        source,
        allowExpand: effectiveAllowExpand,
        automated: isAuto,
        collapsed,
        doc: d,
        meta,
      };

      for (const tier of activeTiers) {
        try {
          const ok = await tier.fn(text, sendCtx);
          if (ok) {
            if (rateLimitInfo) {
              rateLimitInfo.bucket.tryConsume(rateLimitInfo.gapMs);
            }
            if (record && typeof historyRecorder === "function") {
              try {
                historyRecorder(text, sendCtx);
              } catch {}
            }
            const res = { ok: true, text, tier: tier.name, reason: null, source };
            notifyResult(res);
            return res;
          }
        } catch {}
      }

      const res = { ok: false, text, tier: null, reason: "all_tiers_failed", source };
      notifyResult(res);
      return res;
    });
  }

  async function sendChat(text, opts = {}) {
    const res = await sendChatDetailed(text, opts);
    return res.ok;
  }

  return {
    registerSenderTier,
    unregisterSenderTier,
    getSenderTiers: getSortedTiers,
    registerBeforeSendHook,
    registerHistoryRecorder,
    onSendResult,
    configureRateLimiter,
    resetRateLimiter,
    canSendNow,
    isInputFocusedOrHasDraft: () => isInputFocusedOrHasDraft(resolveDoc()),
    isChatCollapsed: () => isChatCollapsed(resolveDoc()),
    sendChat,
    sendChatDetailed,
  };
}

export const chatSender = createChatSender();

export const registerSenderTier = (priority, name, fn) =>
  chatSender.registerSenderTier(priority, name, fn);
export const unregisterSenderTier = (name) => chatSender.unregisterSenderTier(name);
export const getSenderTiers = () => chatSender.getSenderTiers();
export const registerBeforeSendHook = (priority, nameOrFn, maybeFn) =>
  chatSender.registerBeforeSendHook(priority, nameOrFn, maybeFn);
export const registerHistoryRecorder = (fn) => chatSender.registerHistoryRecorder(fn);
export const onSendResult = (fn, opts) => chatSender.onSendResult(fn, opts);
export const sendChat = (text, opts) => chatSender.sendChat(text, opts);
export const sendChatDetailed = (text, opts) => chatSender.sendChatDetailed(text, opts);
