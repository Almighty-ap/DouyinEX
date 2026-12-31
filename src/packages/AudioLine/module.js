/**
 * F034 AudioLine — 纯音频听播 / 省电隐画面模式（严格双层策略，严禁裸 `<audio>` 灌 FLV/HLS）。
 *
 * 架构策略：
 * 1. 主路径（真纯音频 `ao`，省流 ~85%–90%）：
 *    通过 `streamData.js` 提取 `ao` 纯音频流，探测 `ctx.player.getPlayerProxy()` 是否暴露已验证的
 *    `seamlessSwitch` / `playStream` / `switchURL` / `switchSrc` 切流接口（排除不可靠的 `playNext`）；
 *    仅在真实切流调用成功（未抛出异常且未返回 rejected Promise / false）时才标记真纯音频模式，
 *    绝不盲目宣称「代理切流就绪」。
 * 2. 自动优雅降级（Plan A 零依赖全环境可用）：
 *    自动将画质菜单切换至最低可用档位（流畅 `ld` / 标清 `sd`）+ 以 `opacity: 0` 视觉隐藏视频画面
 *    （绝不使用 `display: none` 以防浏览器暂停音频解码），同时展示暗色听播封面并清晰标注当前模式
 *    （`真纯音频 ao` vs `低清隐画面降级`），支持一键退出并恢复原有画质与画面。
 */

import { defineModule } from "../../core/registry.js";
import { EVENTS } from "../../core/eventBus.js";
import { earlyHooks as defaultEarlyHooks } from "../../core/earlyHooks.js";
import { isElement } from "../../core/player.js";
import { parseLiveRoute } from "../../core/router.js";
import { win, copyText } from "../../common/env.js";
import { toast } from "../../common/dom.js";
import {
  resolveStreamBundle,
  getAudioOnlyStream,
  detectPlayerSwitchMethods,
  sanitizeStreamUrl,
  verifyAudioOnlySwitch,
} from "../../lib/streamData.js";

const STYLE_ID = "dyex-audio-line";
const OVERLAY_ID = "dyex-audio-overlay";
const ACTIVE_CLASS = "dyex-audio-only-active";

const STATIC_AUDIO_ICON_SVG = `<svg viewBox="0 0 24 24" width="28" height="28" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 18v-6a9 9 0 0 1 18 0v6"/><path d="M21 19a2 2 0 0 1-2 2h-1a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2h3zM3 19a2 2 0 0 0 2 2h1a2 2 0 0 0 2-2v-3a2 2 0 0 0-2-2H3z"/></svg>`;

const AUDIO_LINE_CSS = `
.${ACTIVE_CLASS} video,
.${ACTIVE_CLASS} canvas:not(.CanvasDanmakuPlugin canvas):not(#DanmakuLayout canvas) {
  opacity: 0 !important;
  transition: opacity 0.2s ease;
}

#${OVERLAY_ID} {
  position: absolute;
  inset: 0;
  z-index: 15;
  display: flex;
  align-items: center;
  justify-content: center;
  background: #0e0e14;
  contain: strict;
  pointer-events: none;
  user-select: none;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}

#${OVERLAY_ID} .dyex-ao-card {
  pointer-events: auto;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
  max-width: min(420px, 86%);
  padding: 24px 28px;
  border-radius: 16px;
  background: #181820;
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
  text-align: center;
  color: #f3f4f6;
}

#${OVERLAY_ID} .dyex-ao-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 48px;
  height: 48px;
  border-radius: 50%;
  background: rgba(254, 44, 85, 0.14);
  border: 1px solid rgba(254, 44, 85, 0.35);
  color: #ff7a96;
  margin-bottom: 2px;
}

#${OVERLAY_ID} .dyex-ao-badge {
  display: inline-flex;
  align-items: center;
  padding: 2px 10px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 600;
  letter-spacing: 0.2px;
}

#${OVERLAY_ID} .dyex-ao-badge.is-ao {
  background: rgba(34, 197, 94, 0.18);
  border: 1px solid rgba(74, 222, 128, 0.42);
  color: #86efac;
}

#${OVERLAY_ID} .dyex-ao-badge.is-fallback {
  background: rgba(245, 158, 11, 0.18);
  border: 1px solid rgba(251, 191, 36, 0.42);
  color: #fcd34d;
}

#${OVERLAY_ID} .dyex-ao-title {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  line-height: 1.45;
  color: #ffffff;
}

#${OVERLAY_ID} .dyex-ao-sub {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: #a1a1aa;
}

#${OVERLAY_ID} .dyex-ao-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  margin-top: 6px;
  flex-wrap: wrap;
}

#${OVERLAY_ID} .dyex-ao-btn {
  appearance: none;
  border: 1px solid rgba(255, 255, 255, 0.18);
  border-radius: 8px;
  padding: 6px 14px;
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  color: #f3f4f6;
  background: rgba(255, 255, 255, 0.08);
  transition: background 0.15s ease, transform 0.1s ease;
}

#${OVERLAY_ID} .dyex-ao-btn:hover {
  background: rgba(255, 255, 255, 0.16);
}

#${OVERLAY_ID} .dyex-ao-btn:active {
  transform: scale(0.97);
}

#${OVERLAY_ID} .dyex-ao-btn-primary {
  background: #fe2c55;
  border-color: #fe2c55;
  color: #ffffff;
}

#${OVERLAY_ID} .dyex-ao-btn-primary:hover {
  background: #ff4569;
  border-color: #ff4569;
}
`;

// 房间级运行时状态（严格归属 mount(roomCtx)，绝不被面板 tabSignal 覆盖）
let activeRoomCtx = null;
let latestRoomEnterEntry = null;
let busy = false;
let busyAction = ""; // "" | "entering" | "exiting"
let overlayRefs = null;
const stateListeners = new Set();

const runtimeState = {
  active: false,
  busy: false,
  mode: "off", // "off" | "ao" | "fallback"
  aoStream: null,
  switchedMethod: null,
  switchVerified: false,
  lastSwitchError: "",
  previousQualityLabel: null,
  previousUrl: null,
  switchedQualityTo: null,
  reason: "",
  roomTitle: "",
  anchorName: "",
};

export function getAudioLineState() {
  return { ...runtimeState };
}

function notifyState(ctx = activeRoomCtx) {
  const snapshot = { ...runtimeState };
  stateListeners.forEach((fn) => {
    try {
      fn(snapshot);
    } catch {}
  });
  ctx?.eventBus?.emit?.("audioLine:state", snapshot);
  ctx?.eventBus?.emit?.("toolbar:refresh");
}

function showToast(ctx, msg, type = "info") {
  if (typeof ctx?.toast === "function") {
    ctx.toast(msg, type);
    return;
  }
  const bus = ctx?.eventBus || activeRoomCtx?.eventBus;
  if (bus?.listenerCount?.("ui:toast") > 0) {
    bus.emit("ui:toast", { message: msg, msg, text: msg, type });
    return;
  }
  toast(msg, type);
}

function resolveWebRid(ctx) {
  const target = ctx || activeRoomCtx;
  if (target?.webRid) return String(target.webRid).trim();
  const route = target?.router?.getCurrentRoute?.();
  if (route?.webRid) return String(route.webRid).trim();
  if (typeof location !== "undefined" && location?.href) {
    return parseLiveRoute(location.href).webRid;
  }
  return null;
}

function resolveBundle(ctx) {
  const target = ctx || activeRoomCtx;
  const webRid = resolveWebRid(target);
  const hooks = target?.earlyHooks || defaultEarlyHooks;
  const cachedRoomEnter =
    typeof hooks?.getCachedRoomEnter === "function"
      ? hooks.getCachedRoomEnter(webRid) || (!webRid ? hooks.getLatestRoomEnter?.() : null)
      : null;

  return resolveStreamBundle({
    liveRoomEnter: latestRoomEnterEntry,
    cachedRoomEnter,
    paceF: win?.__pace_f,
    webRid,
  });
}

function probeCapabilities(ctx) {
  const target = ctx || activeRoomCtx;
  const bundle = resolveBundle(target);
  const aoStream = getAudioOnlyStream(bundle, "main");
  const proxy = target?.player?.getPlayerProxy?.() || null;
  const switchMethods = detectPlayerSwitchMethods(proxy);
  const switchMethod = switchMethods[0] || null;
  return { bundle, aoStream, proxy, switchMethod, switchMethods };
}

/** 安全调用播放器代理切流方法：拦截同步抛错、rejected Promise、false 返值与超时 */
async function tryInvokeSwitchMethod(candidate, url, timeoutMs = 4000) {
  if (!candidate || typeof candidate.fn !== "function") {
    return { ok: false, error: "invalid-method" };
  }
  let rawResult;
  try {
    rawResult = candidate.fn.call(candidate.target, url);
  } catch (err) {
    return { ok: false, error: err?.message || String(err || "throw") };
  }
  if (rawResult === false) {
    return { ok: false, error: "returned-false" };
  }
  if (rawResult && typeof rawResult.then === "function") {
    let timerId = null;
    try {
      const settled = await Promise.race([
        rawResult,
        new Promise((_, reject) => {
          timerId = setTimeout(() => reject(new Error("switch-timeout")), timeoutMs);
        }),
      ]);
      if (settled === false || settled?.ok === false || settled?.success === false) {
        return { ok: false, error: "rejected-result" };
      }
    } catch (err) {
      return { ok: false, error: err?.message || String(err || "rejected") };
    } finally {
      if (timerId !== null) clearTimeout(timerId);
    }
  }
  return { ok: true, error: "" };
}

function resolveActiveVideo(ctx) {
  const fromPlayer = ctx?.player?.getVideo?.();
  if (fromPlayer) return fromPlayer;
  if (typeof document !== "undefined" && typeof document.querySelector === "function") {
    return document.querySelector(".douyin-player video");
  }
  return null;
}

function captureMediaSnapshot(ctx, proxy) {
  const video = resolveActiveVideo(ctx);
  const proxyUrl = readProxyCurrentUrl(proxy);
  if (!video || typeof video !== "object") {
    return {
      proxyUrl,
      videoWidth: null,
      videoHeight: null,
      videoTrackCount: null,
      decodedFrames: null,
      currentTime: null,
      readyState: null,
      paused: false,
      error: null,
    };
  }

  let videoTrackCount = null;
  try {
    if (video.srcObject && typeof video.srcObject.getVideoTracks === "function") {
      const vt = video.srcObject.getVideoTracks() || [];
      videoTrackCount = vt.filter((t) => t && t.readyState !== "ended").length;
    }
  } catch {}

  let decodedFrames = null;
  try {
    const q = typeof video.getVideoPlaybackQuality === "function" ? video.getVideoPlaybackQuality() : null;
    if (q && Number.isFinite(Number(q.totalVideoFrames))) {
      decodedFrames = Number(q.totalVideoFrames);
    } else if (Number.isFinite(Number(video.webkitDecodedFrameCount))) {
      decodedFrames = Number(video.webkitDecodedFrameCount);
    }
  } catch {}

  const currentTime = Number(video.currentTime);
  const readyState = Number(video.readyState);

  return {
    proxyUrl,
    videoWidth: Number.isFinite(Number(video.videoWidth)) ? Number(video.videoWidth) : null,
    videoHeight: Number.isFinite(Number(video.videoHeight)) ? Number(video.videoHeight) : null,
    videoTrackCount,
    decodedFrames,
    currentTime: Number.isFinite(currentTime) ? currentTime : null,
    readyState: Number.isFinite(readyState) ? readyState : null,
    paused: Boolean(video.paused),
    error: video.error || null,
  };
}

/** 切流后实测验证：等待短暂可中止窗口，确认真切为 ao 且音频健康，杜绝未生效就宣称省流 */
function verifySwitchEffect(
  ctx,
  proxy,
  beforeSnap,
  targetUrl,
  { timeoutMs = 1800, pollMs = 300, signal = null } = {}
) {
  const evaluate = () => verifyAudioOnlySwitch(beforeSnap, captureMediaSnapshot(ctx, proxy), targetUrl);
  const immediate = evaluate();
  if (immediate.verified || immediate.reason === "media-error") {
    return Promise.resolve(immediate);
  }
  if (signal?.aborted || timeoutMs <= 0) {
    return Promise.resolve(immediate);
  }

  const video = resolveActiveVideo(ctx);
  return new Promise((resolve) => {
    let settled = false;
    let pollTimer = null;
    let endTimer = null;

    const cleanup = () => {
      if (pollTimer !== null) clearInterval(pollTimer);
      if (endTimer !== null) clearTimeout(endTimer);
      signal?.removeEventListener?.("abort", onAbort);
      if (video && typeof video.removeEventListener === "function") {
        video.removeEventListener("loadedmetadata", onCheck);
        video.removeEventListener("emptied", onCheck);
        video.removeEventListener("playing", onCheck);
        video.removeEventListener("error", onCheck);
      }
    };

    const finish = (res) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(res);
    };

    const onAbort = () => finish({ verified: false, healthy: true, reason: "aborted", signals: [] });

    const onCheck = () => {
      const res = evaluate();
      if (res.verified || res.reason === "media-error") {
        finish(res);
      }
    };

    signal?.addEventListener?.("abort", onAbort, { once: true });
    if (video && typeof video.addEventListener === "function") {
      video.addEventListener("loadedmetadata", onCheck);
      video.addEventListener("emptied", onCheck);
      video.addEventListener("playing", onCheck);
      video.addEventListener("error", onCheck);
    }

    const stepMs = Math.max(20, Number(pollMs) || 300);
    pollTimer = setInterval(onCheck, stepMs);
    endTimer = setTimeout(() => finish(evaluate()), Math.max(stepMs, Number(timeoutMs) || 1800));
  });
}

function sleepAbortable(ms, signal = null) {
  if (signal?.aborted || ms <= 0) return Promise.resolve();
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

function dispatchHoverEvent(el, type) {
  if (!isElement(el) || typeof el.dispatchEvent !== "function") return;
  try {
    if (type.startsWith("pointer") && typeof PointerEvent === "function") {
      el.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true }));
    } else if (typeof MouseEvent === "function") {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
    } else if (typeof Event === "function") {
      el.dispatchEvent(new Event(type, { bubbles: true }));
    }
  } catch {}
}

function getCurrentQualityLabel() {
  if (typeof document === "undefined") return null;
  const el = document.querySelector('[data-e2e="quality"]');
  const text = el?.textContent?.trim();
  return text || null;
}

function getAvailableQualityOptions() {
  if (typeof document === "undefined") return [];
  const selector = document.querySelector('[data-e2e="quality-selector"]');
  if (!isElement(selector)) return [];

  const isLoginGated = (el) =>
    Array.from(el.parentElement?.children || []).some(
      (sib) => sib !== el && (sib.textContent || "").includes("登录即享")
    );

  return Array.from(selector.querySelectorAll("div")).filter(
    (el) =>
      isElement(el) &&
      el.children.length === 0 &&
      /原画|蓝光|超清|高清|标清|流畅/.test(el.textContent || "") &&
      !isLoginGated(el)
  );
}

/** 若画质浮层未展开，主动派发 pointerenter/mouseenter 触发 React 挂载并短时等待（<= 1.5s） */
async function expandQualitySelectorIfNeeded({ timeoutMs = 1500, pollMs = 100, signal = null } = {}) {
  let options = getAvailableQualityOptions();
  if (options.length > 0 || typeof document === "undefined" || signal?.aborted) {
    return options;
  }

  const qualityBtn = document.querySelector('[data-e2e="quality"]');
  if (!isElement(qualityBtn)) return [];

  const triggerTargets = [qualityBtn];
  if (isElement(qualityBtn.parentElement)) triggerTargets.push(qualityBtn.parentElement);

  for (const t of triggerTargets) {
    dispatchHoverEvent(t, "pointerenter");
    dispatchHoverEvent(t, "mouseenter");
    dispatchHoverEvent(t, "mouseover");
  }

  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 1500);
  const step = Math.max(20, Number(pollMs) || 100);
  while (Date.now() < deadline && !signal?.aborted) {
    options = getAvailableQualityOptions();
    if (options.length > 0) return options;
    await sleepAbortable(step, signal);
  }
  return getAvailableQualityOptions();
}

/** 点击目标画质项并回读 `[data-e2e="quality"]` 校验是否真实生效（未变化时诚实返回 null） */
async function switchQualityAndVerify(
  pickOptionFn,
  { expandTimeoutMs = 1500, verifyTimeoutMs = 900, pollMs = 100, signal = null } = {}
) {
  if (typeof document === "undefined" || signal?.aborted) return null;

  const before = getCurrentQualityLabel();
  const options = await expandQualitySelectorIfNeeded({
    timeoutMs: expandTimeoutMs,
    pollMs,
    signal,
  });
  if (!options.length || signal?.aborted) return null;

  const chosen = pickOptionFn(options);
  if (!chosen) return null;
  const targetLabel = (chosen.textContent || "").trim();
  if (!targetLabel) return null;
  if (before && targetLabel === before) return targetLabel;

  try {
    chosen.click();
  } catch {
    return null;
  }

  const deadline = Date.now() + Math.max(0, Number(verifyTimeoutMs) || 900);
  const step = Math.max(20, Number(pollMs) || 100);
  while (Date.now() < deadline && !signal?.aborted) {
    const after = getCurrentQualityLabel();
    if (after && after !== before) {
      return after;
    }
    await sleepAbortable(step, signal);
  }

  const finalLabel = getCurrentQualityLabel();
  if (finalLabel && finalLabel !== before) return finalLabel;
  return null;
}

async function clickQualityOptionByLabel(targetLabel, opts = {}) {
  if (!targetLabel) return false;
  const changed = await switchQualityAndVerify(
    (options) => options.find((el) => (el.textContent || "").trim() === targetLabel),
    opts
  );
  return Boolean(changed);
}

async function switchQualityToLowest(opts = {}) {
  return switchQualityAndVerify(
    (options) =>
      options.find((el) => /流畅/.test(el.textContent || "")) ||
      options.find((el) => /标清/.test(el.textContent || "")) ||
      options[options.length - 1],
    opts
  );
}

function readProxyCurrentUrl(proxy) {
  if (!proxy || typeof proxy !== "object") return null;
  const candidates = [
    proxy.src,
    proxy.url,
    proxy.config?.url,
    proxy.player?.src,
    proxy.player?.url,
    proxy.player?.config?.url,
  ];
  for (const cand of candidates) {
    const clean = sanitizeStreamUrl(cand);
    if (clean) return clean;
  }
  return null;
}

function removeOverlayFromDom() {
  overlayRefs = null;
  if (typeof document === "undefined") return;
  document.querySelectorAll(`#${OVERLAY_ID}`).forEach((el) => {
    try {
      el.remove();
    } catch {}
  });
  document.querySelectorAll(`.${ACTIVE_CLASS}`).forEach((el) => {
    try {
      el.classList.remove(ACTIVE_CLASS);
      if (el.dataset?.dyexAoPosSet === "1") {
        el.style.position = el.dataset.dyexAoPrevPos || "";
        delete el.dataset.dyexAoPosSet;
        delete el.dataset.dyexAoPrevPos;
      }
    } catch {}
  });
}

function buildOverlayViewModel() {
  const isAo = runtimeState.mode === "ao";
  const badgeText = isAo ? "真纯音频 ao" : "低清隐画面降级";
  const titleText = isAo
    ? "纯音频听播模式 — 独立 ao 纯音频流"
    : "省电听播模式 — 低清隐画面降级";

  const infoParts = [];
  if (runtimeState.anchorName) infoParts.push(`主播：${runtimeState.anchorName}`);
  if (runtimeState.roomTitle) infoParts.push(runtimeState.roomTitle);
  const fallbackNote = runtimeState.lastSwitchError
    ? "代理切流未兼容，已自动回退为"
    : "";
  const qualityPart = runtimeState.switchedQualityTo
    ? `已切至「${runtimeState.switchedQualityTo}」并隐藏视频画面`
    : "已隐藏视频画面（当前未能自动降画质）";

  const subText = isAo
    ? infoParts.length
      ? `${infoParts.join(" · ")}（已验证通过 ${runtimeState.switchedMethod || "代理"} 切至 ao 纯音频流，省流约 85%–90%）`
      : `已验证通过 ${runtimeState.switchedMethod || "代理"} 切换至纯音频 ao 流，大幅降低带宽与 GPU 占用`
    : infoParts.length
      ? `${infoParts.join(" · ")}（${fallbackNote}${qualityPart}，音频持续播放）`
      : `${fallbackNote}${qualityPart}，音频持续播放`;

  const aoUrl = runtimeState.aoStream?.url || "";
  const showCopyAo = !isAo && Boolean(aoUrl);
  const sig = `${isAo ? "1" : "0"}|${badgeText}|${titleText}|${subText}|${showCopyAo ? aoUrl : ""}`;
  return { isAo, badgeText, titleText, subText, showCopyAo, sig };
}

function patchOverlayNodes(refs, vm) {
  if (!refs || refs.lastSig === vm.sig) return;
  refs.badge.className = `dyex-ao-badge ${vm.isAo ? "is-ao" : "is-fallback"}`;
  refs.badge.textContent = vm.badgeText;
  refs.title.textContent = vm.titleText;
  refs.sub.textContent = vm.subText;
  refs.copyAoBtn.style.display = vm.showCopyAo ? "" : "none";
  refs.lastSig = vm.sig;
}

function ensureOverlayInDom(ctx = activeRoomCtx) {
  if (!runtimeState.active || typeof document === "undefined") return;
  const target = ctx || activeRoomCtx;
  const container = target?.player?.getPlayerContainer?.() || document.querySelector(".douyin-player");
  if (!isElement(container)) return;

  const vm = buildOverlayViewModel();

  // 快路径：覆盖层已在目标容器内挂载时仅按需原地更新文本/按钮可见性，严禁 replaceChildren 破坏按钮与交互
  if (overlayRefs && overlayRefs.overlay.isConnected && overlayRefs.container === container) {
    if (!container.classList.contains(ACTIVE_CLASS)) {
      container.classList.add(ACTIVE_CLASS);
    }
    patchOverlayNodes(overlayRefs, vm);
    return;
  }

  target?.styles?.applyStyle?.(document.head, STYLE_ID, AUDIO_LINE_CSS);
  container.classList.add(ACTIVE_CLASS);

  const computedPos =
    typeof window !== "undefined" && typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(container).position
      : "";
  if (computedPos === "static" && container.dataset?.dyexAoPosSet !== "1") {
    if (container.dataset) {
      container.dataset.dyexAoPrevPos = container.style.position || "";
      container.dataset.dyexAoPosSet = "1";
    }
    container.style.position = "relative";
  }

  const stale = container.querySelector(`#${OVERLAY_ID}`);
  if (stale) {
    try {
      stale.remove();
    } catch {}
  }

  const overlay = document.createElement("div");
  overlay.id = OVERLAY_ID;
  overlay.setAttribute("role", "region");
  overlay.setAttribute("aria-label", "纯音频听播模式");

  const card = document.createElement("div");
  card.className = "dyex-ao-card";

  const icon = document.createElement("div");
  icon.className = "dyex-ao-icon";
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = STATIC_AUDIO_ICON_SVG;

  const badge = document.createElement("span");
  const title = document.createElement("p");
  title.className = "dyex-ao-title";

  const sub = document.createElement("p");
  sub.className = "dyex-ao-sub";

  const actions = document.createElement("div");
  actions.className = "dyex-ao-actions";

  const exitBtn = document.createElement("button");
  exitBtn.type = "button";
  exitBtn.className = "dyex-ao-btn dyex-ao-btn-primary";
  exitBtn.textContent = "退出听播模式";
  exitBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    disableAudioLine(activeRoomCtx || target);
  });
  actions.appendChild(exitBtn);

  const copyAoBtn = document.createElement("button");
  copyAoBtn.type = "button";
  copyAoBtn.className = "dyex-ao-btn";
  copyAoBtn.textContent = "复制 ao 纯音频流";
  copyAoBtn.addEventListener("click", async (e) => {
    e.preventDefault();
    e.stopPropagation();
    const url = runtimeState.aoStream?.url;
    if (!url) return;
    try {
      await copyText(url);
      showToast(activeRoomCtx || target, "已复制纯音频 ao 流地址（可用 PotPlayer 打开）", "success");
    } catch {
      showToast(activeRoomCtx || target, "剪贴板写入失败", "error");
    }
  });
  actions.appendChild(copyAoBtn);

  card.append(icon, badge, title, sub, actions);
  overlay.appendChild(card);
  container.appendChild(overlay);

  overlayRefs = {
    overlay,
    container,
    badge,
    title,
    sub,
    exitBtn,
    copyAoBtn,
    lastSig: "",
  };
  patchOverlayNodes(overlayRefs, vm);
}

/** 开启纯音频听播模式（Tier 1 真 ao 切流实测验证 → Tier 2 低清隐画面自动优雅降级） */
export async function enableAudioLine(triggerCtx = null) {
  if (busy) return false;
  const ctx = activeRoomCtx || triggerCtx;
  if (!ctx) return false;
  if (runtimeState.active) return true;

  busy = true;
  busyAction = "entering";
  runtimeState.busy = true;
  notifyState(ctx);
  try {
    const { bundle, aoStream, proxy, switchMethods } = probeCapabilities(ctx);
    const prevQuality = getCurrentQualityLabel();
    const prevUrl = readProxyCurrentUrl(proxy);

    runtimeState.aoStream = aoStream || null;
    runtimeState.previousQualityLabel = prevQuality;
    runtimeState.previousUrl = prevUrl;
    runtimeState.roomTitle = bundle?.roomTitle || "";
    runtimeState.anchorName = bundle?.anchorName || "";
    runtimeState.switchedMethod = null;
    runtimeState.switchVerified = false;
    runtimeState.lastSwitchError = "";
    runtimeState.switchedQualityTo = null;

    // Tier 1：尝试通过播放器代理安全切流至真纯音频 ao，并实测校验是否真实生效
    const attemptedNames = [];
    let lastSwitchError = "";
    const verifyTimeoutMs = ctx?.aoVerifyTimeoutMs ?? 1800;
    const verifyPollMs = ctx?.aoVerifyPollMs ?? 300;
    if (aoStream?.url && switchMethods.length > 0) {
      for (const candidate of switchMethods) {
        if (ctx.signal?.aborted) return false;
        attemptedNames.push(candidate.name);
        const beforeSnap = captureMediaSnapshot(ctx, proxy);
        const attempt = await tryInvokeSwitchMethod(candidate, aoStream.url);
        if (attempt.ok) {
          const check = await verifySwitchEffect(ctx, proxy, beforeSnap, aoStream.url, {
            timeoutMs: verifyTimeoutMs,
            pollMs: verifyPollMs,
            signal: ctx.signal,
          });
          if (check.verified) {
            runtimeState.active = true;
            runtimeState.mode = "ao";
            runtimeState.switchedMethod = candidate.name;
            runtimeState.switchVerified = true;
            runtimeState.lastSwitchError = "";
            runtimeState.reason = `已验证通过 ${candidate.name} 切至纯音频 ao (${aoStream.line}/${aoStream.protocol.toUpperCase()})`;
            ensureOverlayInDom(ctx);
            showToast(
              triggerCtx || ctx,
              `已开启纯音频听播（已验证真纯音频 ao · ${candidate.name}，省流约 85%–90%）`,
              "success"
            );
            return true;
          }
          lastSwitchError = `${candidate.name}: ${check.reason}`;
          // 若切流导致媒体报错/断流，立即尝试恢复原流避免失声
          if (!check.healthy) {
            if (prevUrl) {
              await tryInvokeSwitchMethod(candidate, prevUrl, 2000);
            } else if (proxy && typeof proxy.refresh === "function") {
              try {
                proxy.refresh();
              } catch {}
            }
          }
        } else {
          lastSwitchError = `${candidate.name}: ${attempt.error}`;
        }
      }
    }

    if (ctx.signal?.aborted) return false;

    // Tier 2：自动优雅降级（先展开画质浮层再切最低免登录画质并校验是否生效 + 视觉隐藏画面 + 低功耗纯色覆盖层）
    const lowestLabel = await switchQualityToLowest({
      expandTimeoutMs: ctx?.qualityExpandTimeoutMs ?? 1500,
      verifyTimeoutMs: ctx?.qualityVerifyTimeoutMs ?? 900,
      pollMs: ctx?.qualityPollMs ?? 100,
      signal: ctx.signal,
    });
    if (ctx.signal?.aborted) return false;

    runtimeState.active = true;
    runtimeState.mode = "fallback";
    runtimeState.switchVerified = false;
    runtimeState.lastSwitchError = lastSwitchError;
    runtimeState.switchedQualityTo = lowestLabel;
    runtimeState.reason = !aoStream?.url
      ? "房间流未返回 ao 档位，已降级为低清隐画面"
      : attemptedNames.length > 0
        ? `代理切流未验证生效（${attemptedNames.join("/")}），已自动降级为低清隐画面`
        : "播放器未暴露切流接口，已降级为低清隐画面";

    ensureOverlayInDom(ctx);
    showToast(
      triggerCtx || ctx,
      attemptedNames.length > 0
        ? lowestLabel
          ? `代理切流未生效，已自动降级为低清「${lowestLabel}」隐画面听播`
          : "代理切流未生效，已隐藏视频画面听播（未能自动降画质）"
        : lowestLabel
          ? `已开启省电听播模式（低清「${lowestLabel}」隐画面降级）`
          : "已开启省电听播模式（已隐藏画面，未能自动降画质）",
      "success"
    );
    return true;
  } finally {
    busy = false;
    busyAction = "";
    runtimeState.busy = false;
    notifyState(ctx);
  }
}

/** 一键退出纯音频听播模式并恢复退出前的画面与画质 */
export async function disableAudioLine(triggerCtx = null, { silent = false } = {}) {
  if (busy) return false;
  const ctx = activeRoomCtx || triggerCtx;
  const wasActive = runtimeState.active;
  const prevMode = runtimeState.mode;
  const prevSwitchedMethod = runtimeState.switchedMethod;
  const prevQuality = runtimeState.previousQualityLabel;
  const prevUrl = runtimeState.previousUrl;

  removeOverlayFromDom();

  runtimeState.active = false;
  runtimeState.mode = "off";
  runtimeState.switchedMethod = null;
  runtimeState.switchVerified = false;
  runtimeState.lastSwitchError = "";
  runtimeState.switchedQualityTo = null;
  runtimeState.previousQualityLabel = null;
  runtimeState.previousUrl = null;
  runtimeState.reason = "";

  if (!wasActive) {
    notifyState(ctx);
    return true;
  }

  busy = true;
  busyAction = "exiting";
  runtimeState.busy = true;
  notifyState(ctx);
  try {
    if (prevMode === "ao") {
      const proxy = ctx?.player?.getPlayerProxy?.() || null;
      const switchMethods = detectPlayerSwitchMethods(proxy);
      const preferred =
        (prevSwitchedMethod && switchMethods.find((m) => m.name === prevSwitchedMethod)) ||
        switchMethods[0] ||
        null;
      let restored = false;
      if (prevUrl && preferred) {
        const res = await tryInvokeSwitchMethod(preferred, prevUrl);
        restored = res.ok;
      }
      if (!restored && prevQuality) {
        restored = await clickQualityOptionByLabel(prevQuality, {
          expandTimeoutMs: ctx?.qualityExpandTimeoutMs ?? 1500,
          verifyTimeoutMs: ctx?.qualityVerifyTimeoutMs ?? 900,
          pollMs: ctx?.qualityPollMs ?? 100,
          signal: ctx?.signal,
        });
      }
      if (!restored && proxy && typeof proxy.refresh === "function") {
        try {
          proxy.refresh();
        } catch {}
      }
    } else if (prevMode === "fallback" && prevQuality) {
      const current = getCurrentQualityLabel();
      if (current !== prevQuality) {
        await clickQualityOptionByLabel(prevQuality, {
          expandTimeoutMs: ctx?.qualityExpandTimeoutMs ?? 1500,
          verifyTimeoutMs: ctx?.qualityVerifyTimeoutMs ?? 900,
          pollMs: ctx?.qualityPollMs ?? 100,
          signal: ctx?.signal,
        });
      }
    }
  } finally {
    busy = false;
    busyAction = "";
    runtimeState.busy = false;
    notifyState(ctx);
  }

  if (!silent) {
    showToast(
      triggerCtx || ctx,
      prevQuality ? `已退出听播模式，尝试恢复画质「${prevQuality}」` : "已退出听播模式，恢复视频画面",
      "info"
    );
  }
  return true;
}

export function toggleAudioLine(triggerCtx = null) {
  return runtimeState.active ? disableAudioLine(triggerCtx) : enableAudioLine(triggerCtx);
}

const audioLineModule = defineModule({
  id: "audio-line",
  name: "纯音频听播",
  tab: "stream",
  order: 30,
  routes: ["room"],
  toolbar: [
    {
      id: "audio-line:toggle",
      label: "纯音频听播",
      title: "切换纯音频听播 / 省电隐画面模式",
      order: 30,
      type: "toggle",
      isActive: () => runtimeState.active,
      active: () => runtimeState.active,
      getBadge: () =>
        runtimeState.active ? (runtimeState.mode === "ao" ? "ao" : "低清") : "",
      getState: () => ({
        active: runtimeState.active,
        label: runtimeState.active ? "退出纯音频听播" : "纯音频听播",
      }),
      onClick: (toolbarCtx) => toggleAudioLine(toolbarCtx),
      action: (toolbarCtx) => toggleAudioLine(toolbarCtx),
    },
  ],
  panel: {
    title: "纯音频听播 (AudioLine)",
    order: 30,
    render(container, ctx) {
      const root = document.createElement("div");
      root.className = "dyex-row-stack";
      root.style.gap = "8px";
      container.appendChild(root);

      const renderView = () => {
        if (ctx.signal?.aborted) return;
        root.replaceChildren();

        const caps = probeCapabilities(ctx);
        const isActive = runtimeState.active;
        const isAoMode = isActive && runtimeState.mode === "ao";

        // 状态与当前运行模式展示
        const statusRow = document.createElement("div");
        statusRow.className = "dyex-row";

        const labelWrap = document.createElement("div");
        labelWrap.className = "dyex-label-wrap";
        const title = document.createElement("span");
        title.className = "dyex-label";
        title.textContent = "听播模式状态";
        const desc = document.createElement("span");
        desc.className = "dyex-desc";
        desc.textContent = isActive
          ? isAoMode
            ? `真纯音频 ao（经 ${runtimeState.switchedMethod || "代理"} 切流成功，省流约 85%–90%）`
            : runtimeState.reason || "低清隐画面降级（省电听播模式，保持音频与控制栏可用）"
          : "未开启（当前为正常视频播放）";
        labelWrap.append(title, desc);

        const modeBadge = document.createElement("span");
        modeBadge.className = "dyex-badge";
        if (isAoMode) {
          modeBadge.textContent = "真纯音频 ao";
          modeBadge.style.background = "rgba(34, 197, 94, 0.18)";
          modeBadge.style.color = "#86efac";
          modeBadge.style.border = "1px solid rgba(74, 222, 128, 0.35)";
        } else if (isActive) {
          modeBadge.textContent = "低清隐画面降级";
          modeBadge.style.background = "rgba(245, 158, 11, 0.18)";
          modeBadge.style.color = "#fcd34d";
          modeBadge.style.border = "1px solid rgba(251, 191, 36, 0.35)";
        } else {
          modeBadge.textContent = "未开启";
        }

        statusRow.append(labelWrap, modeBadge);
        root.appendChild(statusRow);

        // 环境能力探测标签（未经实切验证绝不盲目宣称「代理切流就绪」）
        const capRow = document.createElement("div");
        capRow.className = "dyex-row-inline";

        const aoCap = document.createElement("span");
        aoCap.className = "dyex-badge";
        aoCap.textContent = caps.aoStream?.url
          ? `已提取 ao 流 (${caps.aoStream.protocol.toUpperCase()})`
          : "未检测到 ao 档位";

        const proxyCap = document.createElement("span");
        proxyCap.className = "dyex-badge";
        if (isAoMode && runtimeState.switchVerified && runtimeState.switchedMethod) {
          proxyCap.textContent = `代理切流已验证 (${runtimeState.switchedMethod})`;
          proxyCap.style.background = "rgba(34, 197, 94, 0.18)";
          proxyCap.style.color = "#86efac";
          proxyCap.style.border = "1px solid rgba(74, 222, 128, 0.35)";
        } else if (isActive && runtimeState.mode === "fallback" && runtimeState.lastSwitchError) {
          proxyCap.textContent = "切流回退 · 低清隐画面";
          proxyCap.style.background = "rgba(245, 158, 11, 0.18)";
          proxyCap.style.color = "#fcd34d";
          proxyCap.style.border = "1px solid rgba(251, 191, 36, 0.35)";
        } else if (caps.switchMethod) {
          proxyCap.textContent = `候选接口 (${caps.switchMethod.name} · 切换时验证)`;
        } else {
          proxyCap.textContent = "无切流 API · 自动低清降级";
        }

        capRow.append(aoCap, proxyCap);
        root.appendChild(capRow);

        // 操作按钮行
        const btnRow = document.createElement("div");
        btnRow.className = "dyex-row-inline";

        const toggleBtn = document.createElement("button");
        toggleBtn.type = "button";
        const isBusy = !!runtimeState.busy;
        toggleBtn.disabled = isBusy;
        toggleBtn.className = isActive ? "dyex-btn dyex-btn-danger" : "dyex-btn dyex-btn-primary";
        toggleBtn.textContent = isBusy
          ? busyAction === "exiting"
            ? "正在退出..."
            : "探测 / 切换中..."
          : isActive
            ? "退出听播模式（恢复画质）"
            : "开启纯音频听播";
        toggleBtn.addEventListener("click", () => toggleAudioLine(ctx));
        btnRow.appendChild(toggleBtn);

        if (caps.aoStream?.url) {
          const copyAoBtn = document.createElement("button");
          copyAoBtn.type = "button";
          copyAoBtn.className = "dyex-btn";
          copyAoBtn.textContent = "复制 ao 流";
          copyAoBtn.title = "复制纯音频 ao 流地址，可用 PotPlayer 独立纯音频播放";
          copyAoBtn.addEventListener("click", async () => {
            try {
              await copyText(caps.aoStream.url);
              showToast(ctx, "已复制纯音频 ao 流地址", "success");
            } catch {
              showToast(ctx, "剪贴板写入失败", "error");
            }
          });
          btnRow.appendChild(copyAoBtn);
        }

        root.appendChild(btnRow);

        const hint = document.createElement("p");
        hint.className = "dyex-hint";
        hint.textContent =
          "说明：浏览器原生无法直接解封装 FLV 音频流；当播放器暴露切流接口时优先切真纯音频 ao，否则自动降级为最低画质并隐藏画面以省电，同时保持音频与控制栏可用。";
        root.appendChild(hint);
      };

      renderView();

      const onUpdate = () => {
        if (ctx.signal?.aborted || !container.isConnected) {
          cleanup();
          return;
        }
        renderView();
      };

      const unsubs = [];
      stateListeners.add(onUpdate);
      unsubs.push(() => stateListeners.delete(onUpdate));

      if (ctx.eventBus?.on) {
        unsubs.push(ctx.eventBus.on(EVENTS.ROOM_ENTER, onUpdate, { signal: ctx.signal }));
        unsubs.push(ctx.eventBus.on(EVENTS.ROUTE_CHANGE, onUpdate, { signal: ctx.signal }));
      }

      const cleanup = () => {
        while (unsubs.length) {
          try {
            unsubs.pop()();
          } catch {}
        }
      };

      ctx.signal?.addEventListener?.("abort", cleanup, { once: true });
      return cleanup;
    },
  },
  mount(ctx) {
    activeRoomCtx = ctx;
    latestRoomEnterEntry = null;
    const hooks = ctx.earlyHooks || defaultEarlyHooks;
    const cached = hooks?.getCachedRoomEnter?.(ctx.webRid);
    if (cached) {
      latestRoomEnterEntry = cached;
    }

    const onEnter = (entry) => {
      if (ctx.signal?.aborted) return;
      if (entry && typeof entry === "object") {
        latestRoomEnterEntry = entry;
      }
      notifyState(ctx);
    };

    ctx.eventBus?.on?.(EVENTS.ROOM_ENTER, onEnter, { signal: ctx.signal });
    if (typeof hooks?.onRoomEnterPayload === "function") {
      const offEnter = hooks.onRoomEnterPayload(onEnter);
      ctx.onCleanup(offEnter);
    }

    // 守护覆盖层，仅在 React 重绘导致覆盖层脱离文档时重新挂回（零周期性 DOM 重建）
    ctx.setInterval(() => {
      if (!runtimeState.active) return;
      if (overlayRefs && overlayRefs.overlay.isConnected) return;
      ensureOverlayInDom(ctx);
    }, 1500);

    // 切房 / 离房时彻底清理状态、覆盖层与样式
    ctx.onCleanup(() => {
      removeOverlayFromDom();
      if (typeof document !== "undefined") {
        ctx.styles?.removeStyle?.(document.head, STYLE_ID);
      }
      runtimeState.active = false;
      runtimeState.mode = "off";
      runtimeState.aoStream = null;
      runtimeState.switchedMethod = null;
      runtimeState.switchVerified = false;
      runtimeState.lastSwitchError = "";
      runtimeState.previousQualityLabel = null;
      runtimeState.previousUrl = null;
      runtimeState.switchedQualityTo = null;
      runtimeState.reason = "";
      if (activeRoomCtx === ctx) {
        activeRoomCtx = null;
      }
      latestRoomEnterEntry = null;
      notifyState(ctx);
    });
  },
});

export default audioLineModule;
