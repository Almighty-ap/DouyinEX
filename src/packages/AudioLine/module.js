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
} from "../../lib/streamData.js";

const STYLE_ID = "dyex-audio-line";
const OVERLAY_ID = "dyex-audio-overlay";
const ACTIVE_CLASS = "dyex-audio-only-active";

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
  background: radial-gradient(circle at 50% 42%, rgba(36, 22, 34, 0.94) 0%, rgba(12, 12, 18, 0.98) 72%);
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
  background: rgba(24, 24, 32, 0.86);
  border: 1px solid rgba(255, 255, 255, 0.12);
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.55);
  backdrop-filter: blur(14px);
  -webkit-backdrop-filter: blur(14px);
  text-align: center;
  color: #f3f4f6;
}

#${OVERLAY_ID} .dyex-ao-eq {
  display: flex;
  align-items: flex-end;
  justify-content: center;
  gap: 5px;
  height: 30px;
  margin-bottom: 2px;
}

#${OVERLAY_ID} .dyex-ao-eq span {
  display: block;
  width: 4px;
  border-radius: 999px;
  background: linear-gradient(180deg, #ff7a96 0%, #fe2c55 100%);
  animation: dyex-ao-pulse 1.15s ease-in-out infinite;
}

#${OVERLAY_ID} .dyex-ao-eq span:nth-child(1) { height: 12px; animation-delay: 0s; }
#${OVERLAY_ID} .dyex-ao-eq span:nth-child(2) { height: 24px; animation-delay: 0.18s; }
#${OVERLAY_ID} .dyex-ao-eq span:nth-child(3) { height: 30px; animation-delay: 0.36s; }
#${OVERLAY_ID} .dyex-ao-eq span:nth-child(4) { height: 20px; animation-delay: 0.54s; }
#${OVERLAY_ID} .dyex-ao-eq span:nth-child(5) { height: 14px; animation-delay: 0.72s; }

@keyframes dyex-ao-pulse {
  0%, 100% { transform: scaleY(0.38); opacity: 0.72; }
  50% { transform: scaleY(1); opacity: 1; }
}

@media (prefers-reduced-motion: reduce) {
  #${OVERLAY_ID} .dyex-ao-eq span { animation: none; }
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
const stateListeners = new Set();

const runtimeState = {
  active: false,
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

function clickQualityOptionByLabel(targetLabel) {
  if (!targetLabel) return false;
  const options = getAvailableQualityOptions();
  const match = options.find((el) => (el.textContent || "").trim() === targetLabel);
  if (match) {
    try {
      match.click();
      return true;
    } catch {}
  }
  return false;
}

function switchQualityToLowest() {
  const options = getAvailableQualityOptions();
  if (!options.length) return null;

  const current = getCurrentQualityLabel();
  // 优先找 流畅 (ld)，再找 标清 (sd)，否则取列表最末项（最低清晰度）
  const lowest =
    options.find((el) => /流畅/.test(el.textContent || "")) ||
    options.find((el) => /标清/.test(el.textContent || "")) ||
    options[options.length - 1];

  if (!lowest) return null;
  const targetLabel = (lowest.textContent || "").trim();
  if (targetLabel && targetLabel !== current) {
    try {
      lowest.click();
    } catch {}
  }
  return targetLabel || null;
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

function ensureOverlayInDom(ctx = activeRoomCtx) {
  if (!runtimeState.active || typeof document === "undefined") return;
  const target = ctx || activeRoomCtx;
  const container = target?.player?.getPlayerContainer?.() || document.querySelector(".douyin-player");
  if (!isElement(container)) return;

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

  let overlay = container.querySelector(`#${OVERLAY_ID}`);
  if (!overlay) {
    overlay = document.createElement("div");
    overlay.id = OVERLAY_ID;
    overlay.setAttribute("role", "region");
    overlay.setAttribute("aria-label", "纯音频听播模式");
    container.appendChild(overlay);
  }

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
  const subText = isAo
    ? infoParts.length
      ? `${infoParts.join(" · ")}（已通过 ${runtimeState.switchedMethod || "代理"} 切至 ao 纯音频流，省流约 85%–90%）`
      : `已通过 ${runtimeState.switchedMethod || "代理"} 切换至纯音频 ao 流，大幅降低带宽与 GPU 占用`
    : infoParts.length
      ? `${infoParts.join(" · ")}（${fallbackNote}${runtimeState.switchedQualityTo ? `已切至「${runtimeState.switchedQualityTo}」并` : "已"}隐藏视频画面，音频持续播放）`
      : `${fallbackNote}${runtimeState.switchedQualityTo ? `已切换至最低画质「${runtimeState.switchedQualityTo}」并` : "已"}隐藏视频画面，音频持续播放`;

  overlay.replaceChildren();

  const card = document.createElement("div");
  card.className = "dyex-ao-card";

  const eq = document.createElement("div");
  eq.className = "dyex-ao-eq";
  eq.setAttribute("aria-hidden", "true");
  for (let i = 0; i < 5; i++) {
    eq.appendChild(document.createElement("span"));
  }

  const badge = document.createElement("span");
  badge.className = `dyex-ao-badge ${isAo ? "is-ao" : "is-fallback"}`;
  badge.textContent = badgeText;

  const title = document.createElement("p");
  title.className = "dyex-ao-title";
  title.textContent = titleText;

  const sub = document.createElement("p");
  sub.className = "dyex-ao-sub";
  sub.textContent = subText;

  const actions = document.createElement("div");
  actions.className = "dyex-ao-actions";

  const exitBtn = document.createElement("button");
  exitBtn.type = "button";
  exitBtn.className = "dyex-ao-btn dyex-ao-btn-primary";
  exitBtn.textContent = "退出听播模式";
  exitBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    disableAudioLine(target);
  });
  actions.appendChild(exitBtn);

  if (!isAo && runtimeState.aoStream?.url) {
    const copyAoBtn = document.createElement("button");
    copyAoBtn.type = "button";
    copyAoBtn.className = "dyex-ao-btn";
    copyAoBtn.textContent = "复制 ao 纯音频流";
    copyAoBtn.addEventListener("click", async (e) => {
      e.preventDefault();
      e.stopPropagation();
      try {
        await copyText(runtimeState.aoStream.url);
        showToast(target, "已复制纯音频 ao 流地址（可用 PotPlayer 打开）", "success");
      } catch {
        showToast(target, "剪贴板写入失败", "error");
      }
    });
    actions.appendChild(copyAoBtn);
  }

  card.append(eq, badge, title, sub, actions);
  overlay.appendChild(card);
}

/** 开启纯音频听播模式（Tier 1 真 ao 切流 → Tier 2 低清隐画面自动优雅降级） */
export async function enableAudioLine(triggerCtx = null) {
  if (busy) return false;
  const ctx = activeRoomCtx || triggerCtx;
  if (!ctx) return false;
  if (runtimeState.active) return true;

  busy = true;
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

    // Tier 1：尝试通过播放器代理安全切流至真纯音频 ao（严禁使用裸 <audio>，失败即优雅回退 Tier 2）
    const attemptedNames = [];
    let lastSwitchError = "";
    if (aoStream?.url && switchMethods.length > 0) {
      for (const candidate of switchMethods) {
        attemptedNames.push(candidate.name);
        const attempt = await tryInvokeSwitchMethod(candidate, aoStream.url);
        if (attempt.ok) {
          runtimeState.active = true;
          runtimeState.mode = "ao";
          runtimeState.switchedMethod = candidate.name;
          runtimeState.switchVerified = true;
          runtimeState.lastSwitchError = "";
          runtimeState.reason = `已通过 ${candidate.name} 切至纯音频 ao (${aoStream.line}/${aoStream.protocol.toUpperCase()})`;
          ensureOverlayInDom(ctx);
          notifyState(ctx);
          showToast(
            triggerCtx || ctx,
            `已开启纯音频听播（真纯音频 ao · ${candidate.name}，省流约 85%–90%）`,
            "success"
          );
          return true;
        }
        lastSwitchError = `${candidate.name}: ${attempt.error}`;
      }
    }

    // Tier 2：自动优雅降级（切至最低免登录画质 ld/sd + 视觉隐藏画面 + 暗色省电听播覆盖层）
    const lowestLabel = switchQualityToLowest();
    runtimeState.active = true;
    runtimeState.mode = "fallback";
    runtimeState.switchVerified = false;
    runtimeState.lastSwitchError = lastSwitchError;
    runtimeState.switchedQualityTo = lowestLabel;
    runtimeState.reason = !aoStream?.url
      ? "房间流未返回 ao 档位，已降级为低清隐画面"
      : attemptedNames.length > 0
        ? `代理切流未兼容（${attemptedNames.join("/")}），已自动降级为低清隐画面`
        : "播放器未暴露切流接口，已降级为低清隐画面";

    ensureOverlayInDom(ctx);
    notifyState(ctx);
    showToast(
      triggerCtx || ctx,
      attemptedNames.length > 0
        ? lowestLabel
          ? `代理切流未兼容，已自动降级为低清「${lowestLabel}」隐画面听播`
          : "代理切流未兼容，已自动降级为低清隐画面听播"
        : lowestLabel
          ? `已开启省电听播模式（低清「${lowestLabel}」隐画面降级）`
          : "已开启省电听播模式（低清隐画面降级）",
      "success"
    );
    return true;
  } finally {
    busy = false;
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
        restored = clickQualityOptionByLabel(prevQuality);
      }
      if (!restored && proxy && typeof proxy.refresh === "function") {
        try {
          proxy.refresh();
        } catch {}
      }
    } else if (prevMode === "fallback" && prevQuality) {
      const current = getCurrentQualityLabel();
      if (current !== prevQuality) {
        clickQualityOptionByLabel(prevQuality);
      }
    }
  } finally {
    busy = false;
  }

  notifyState(ctx);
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
        toggleBtn.className = isActive ? "dyex-btn dyex-btn-danger" : "dyex-btn dyex-btn-primary";
        toggleBtn.textContent = isActive ? "退出听播模式（恢复画质）" : "开启纯音频听播";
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

    // 守护覆盖层，防止 React 重绘播放器容器后丢失
    ctx.setInterval(() => {
      if (runtimeState.active) {
        ensureOverlayInDom(ctx);
      }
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
