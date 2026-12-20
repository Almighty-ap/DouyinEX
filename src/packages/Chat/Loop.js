import { storage } from "../../core/storage.js";
import { eventBus } from "../../core/eventBus.js";
import { chatSender } from "../../core/chatSender.js";
import { randomInt, toast } from "../../common/dom.js";

/**
 * 存量多行循环发送弹幕（`legacy-chat-loop`）：
 * - 修复 BUG-5：强制钳位 `loopMin >= 1000ms`、`loopMax >= loopMin`、`loopLimitMin >= 1`；
 * - 修复 BUG-7：统一以 `record: false` 发送，不污染手动发送历史；
 * - 遵守草稿礼让守卫（用户正在输入或令牌桶冷却时顺延下一轮，不误报未登录）；
 * - 绑定至 `ctx.signal`，SPA 切房或卸载时自动停止，零后台定时器泄漏；
 * - 可被 Wave 2 `LoopPresets` 通过 `replaces: ["legacy-chat-loop"]` 无缝取代。
 */

export const LOOP_MIN_FLOOR_MS = 1000;
export const LOOP_MAX_CEIL_MS = 600000;
export const LOOP_LIMIT_MIN_FLOOR = 1;
export const LOOP_LIMIT_MIN_CEIL = 1440;

export function parseLoopTexts(raw) {
  return String(raw || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** BUG-5 纯函数防御钳位：任何异常/零值输入都无法绕过最小 1000ms 间隔 */
export function clampLoopConfig(s = {}) {
  const rawMin = Number(s.loopMin);
  const loopMin = Number.isFinite(rawMin)
    ? Math.min(LOOP_MAX_CEIL_MS, Math.max(LOOP_MIN_FLOOR_MS, Math.round(rawMin)))
    : 3000;

  const rawMax = Number(s.loopMax);
  const baseMax = Number.isFinite(rawMax)
    ? Math.min(LOOP_MAX_CEIL_MS, Math.max(LOOP_MIN_FLOOR_MS, Math.round(rawMax)))
    : 5000;
  const loopMax = Math.max(loopMin, baseMax);

  const rawLimit = Number(s.loopLimitMin);
  const loopLimitMin = Number.isFinite(rawLimit)
    ? Math.min(LOOP_LIMIT_MIN_CEIL, Math.max(LOOP_LIMIT_MIN_FLOOR, Math.round(rawLimit)))
    : 5;

  return {
    texts: parseLoopTexts(s.loopTexts),
    loopMin,
    loopMax,
    loopLimitMin,
    loopRandom: !!s.loopRandom,
  };
}

function notify(ctx, message, type = "info") {
  const bus = ctx?.eventBus || eventBus;
  if (bus?.listenerCount?.("ui:toast") > 0) {
    bus.emit("ui:toast", { message, msg: message, text: message, type });
    return;
  }
  toast(message, type);
}

let roomCtx = {};
let serviceOverrides = {};
let timer = null;
let stopTimer = null;
let offset = 0;
let running = false;
const stateListeners = new Set();

function resolveServices() {
  return {
    storage: serviceOverrides.storage || roomCtx.storage || storage,
    eventBus: serviceOverrides.eventBus || roomCtx.eventBus || eventBus,
    chatSender: serviceOverrides.chatSender || roomCtx.chatSender || chatSender,
  };
}

function isRoomAborted() {
  return !!roomCtx?.signal?.aborted;
}

function emitState(on) {
  for (const fn of Array.from(stateListeners)) {
    try {
      fn(on);
    } catch {}
  }
}

export function isLoopRunning() {
  return running;
}

export function onLoopState(fn) {
  if (typeof fn !== "function") return () => {};
  stateListeners.add(fn);
  return () => stateListeners.delete(fn);
}

async function tick() {
  if (!running || isRoomAborted()) return stopLoop();
  const svcs = resolveServices();
  const cfg = clampLoopConfig(svcs.storage.getSettings());
  if (!cfg.texts.length) return stopLoop();

  const idx = cfg.loopRandom ? randomInt(0, cfg.texts.length - 1) : offset++ % cfg.texts.length;
  const res = await svcs.chatSender.sendChatDetailed(cfg.texts[idx], {
    record: false,
    source: "loop",
    automated: true,
    allowExpand: false,
    minGapMs: cfg.loopMin,
  });

  if (!running || isRoomAborted()) return stopLoop();

  if (!res.ok) {
    // 草稿礼让或令牌桶限频：顺延下一轮，不误报「未登录」强杀循环
    if (res.reason === "draft_active" || res.reason === "rate_limited") {
      timer = setTimeout(tick, Math.max(LOOP_MIN_FLOOR_MS, randomInt(cfg.loopMin, cfg.loopMax)));
      return;
    }
    if (res.reason === "chat_collapsed") {
      notify(svcs, "评论区已折叠，循环发送已停止", "error");
      return stopLoop();
    }
    notify(svcs, "发送失败：请确认已登录抖音，且聊天输入框可用，循环已停止", "error");
    return stopLoop();
  }

  timer = setTimeout(tick, Math.max(LOOP_MIN_FLOOR_MS, randomInt(cfg.loopMin, cfg.loopMax)));
}

/**
 * 启动循环发送：仅接受可选服务覆写（storage / eventBus / chatSender），
 * 严禁覆盖房间级 `roomCtx.signal`，避免面板关闭或切 Tab 触发 `tabSignal.abort()` 误杀循环。
 */
export function startLoop(opts = {}) {
  if (running || isRoomAborted()) return;
  if (opts && typeof opts === "object") {
    serviceOverrides = {
      ...(opts.storage ? { storage: opts.storage } : {}),
      ...(opts.eventBus ? { eventBus: opts.eventBus } : {}),
      ...(opts.chatSender ? { chatSender: opts.chatSender } : {}),
    };
  }
  const svcs = resolveServices();
  const cfg = clampLoopConfig(svcs.storage.getSettings());
  if (!cfg.texts.length) {
    notify(svcs, "请先填写循环发送的弹幕（一行一条）");
    return;
  }
  running = true;
  offset = 0;
  stopTimer = setTimeout(stopLoop, cfg.loopLimitMin * 60 * 1000);
  emitState(true);
  tick();
}

export function stopLoop() {
  const wasRunning = running;
  running = false;
  clearTimeout(timer);
  clearTimeout(stopTimer);
  timer = null;
  stopTimer = null;
  if (wasRunning) emitState(false);
}

/** 挂载存量循环发送模块（`legacy-chat-loop`），绑定房内生命周期 */
export function mountLegacyChatLoop(ctx = {}) {
  roomCtx = ctx || {};
  serviceOverrides = {};
  const dispose = () => {
    stopLoop();
    if (roomCtx === ctx) {
      roomCtx = {};
      serviceOverrides = {};
    }
  };
  ctx.signal?.addEventListener?.("abort", dispose, { once: true });
  ctx.onCleanup?.(dispose);
  return dispose;
}
