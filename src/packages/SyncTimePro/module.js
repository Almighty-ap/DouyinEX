/**
 * F014 SyncTimePro — 增强同步时间、实时缓冲延迟 HUD 与平滑追帧（取代 `legacy-sync-time`）。
 *
 * 特性：
 * - 保留控制栏「刷新」右侧同步按钮与三层同步链（`proxy.refresh()` → 原生刷新 → `buffered.end(len - 1)` 兜底）；
 * - 每秒采样计算 `buffered.end(len - 1) - currentTime`，在控制栏按钮与设置面板实时展示 `缓冲延迟 1.8s` HUD；
 * - 可选「平滑追帧」（`smoothCatchup`，默认关）：严格 `> 3.0s` 时切 `1.25×`，降至 `< 1.0s` 恢复 `1.0×`
 *   （`1.0–3.0s` 迟滞区防与 `xgplayer` `GapService` 震荡；用户通过 PlaybackControl 手动调速时自动礼让绝不覆写）。
 */

import { defineModule } from "../../core/registry.js";
import { isElement } from "../../core/player.js";
import { win } from "../../common/env.js";
import { toast } from "../../common/dom.js";
import {
  CATCHUP_RATE,
  NORMAL_RATE,
  computeBufferLatency,
  formatLatencyText,
  detectUserConfiguredSpeed,
  createSmoothCatchupMachine,
} from "../../lib/streamData.js";
import { applyPlaybackRateSafely } from "../../lib/audioGain.js";

const STYLE_ID = "dyex-sync-time-pro";

const SYNC_TIME_PRO_CSS = `
.dyex-sync-time {
  position: relative;
  height: 32px;
  min-width: 32px;
  padding: 0 7px;
  margin-left: 8px;
  border-radius: 6px;
  flex: 0 0 auto;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  cursor: pointer;
  opacity: 0.9;
  /* 原生控制栏整体为 pointer-events:none，交互项各自置为 auto */
  pointer-events: auto;
  color: #ffffff;
  transition: opacity 0.15s ease, transform 0.1s ease, background 0.15s ease;
  -webkit-tap-highlight-color: transparent;
  user-select: none;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
}
.dyex-sync-time:hover {
  opacity: 1;
  background: rgba(255, 255, 255, 0.12);
}
.dyex-sync-time:active {
  transform: scale(0.94);
}
.dyex-sync-time svg {
  width: 20px;
  height: 20px;
  display: block;
  flex-shrink: 0;
}
.dyex-sync-time .dyex-sync-hud {
  font-size: 11.5px;
  font-weight: 500;
  line-height: 1;
  letter-spacing: 0.1px;
  font-variant-numeric: tabular-nums;
  color: rgba(255, 255, 255, 0.88);
  white-space: nowrap;
}
.dyex-sync-time.is-high-latency .dyex-sync-hud {
  color: #fcd34d;
}
.dyex-sync-time.is-catching-up {
  background: rgba(254, 44, 85, 0.24);
}
.dyex-sync-time.is-catching-up .dyex-sync-hud {
  color: #ff8fa3;
  font-weight: 600;
}
.dyex-sync-time.is-live-stream .dyex-sync-hud {
  color: #86efac;
}
.dyex-sync-time::after {
  content: attr(data-tip);
  position: absolute;
  left: 50%;
  bottom: 40px;
  transform: translateX(-50%);
  padding: 4px 9px;
  border-radius: 5px;
  background: rgba(0, 0, 0, 0.84);
  color: #ffffff;
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.15s ease;
  z-index: 20;
}
.dyex-sync-time:hover::after {
  opacity: 1;
}
`;

const SYNC_ICON = `
<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <path d="M938.1888 534.016h-80.7936c0.4096-7.3728 0.6144-14.6432 0.6144-22.016 0-218.624-176.8448-400.7936-389.12-400.7936C257.024 111.2064 80.6912 293.1712 80.6912 512c0 218.7264 176.4352 400.7936 388.1984 400.7936 74.752 0 149.0944-22.016 208.1792-60.0064l42.7008 68.608c-75.0592 48.9472-161.9968 74.8544-250.7776 74.752C209.8176 996.1472 0 779.264 0 512S209.8176 27.8528 468.8896 27.8528C728.3712 27.8528 938.7008 244.736 938.7008 512c0 7.3728-0.2048 14.6432-0.512 22.016z m-26.4192-158.1056L426.7008 556.032V291.9424h64v226.5088L689.5616 635.904l-38.912 58.7776z m245.3504-6.656L768 512h256L896 688.0256z" fill="#fff"/>
</svg>`;

// 房间级状态（严格绑定 mount(roomCtx)，绝不被面板 tabSignal 覆写）
let activeRoomCtx = null;
let lastSyncAt = 0;
let lastTelemetrySig = "";
let cachedSyncButton = null;
const catchupMachine = createSmoothCatchupMachine();
const speedLockedVideos = new WeakSet();
const telemetryListeners = new Set();

const telemetry = {
  valid: false,
  isMediaStream: false,
  speedLocked: false,
  bufferSource: "none",
  latencySec: null,
  latencyText: "--",
  catchingUp: false,
  reason: "idle",
  currentRate: NORMAL_RATE,
  smoothCatchup: false,
};

export function getSyncTimeTelemetry() {
  return { ...telemetry };
}

function resolvePlayerProxy(ctx) {
  const fromCtx = ctx?.player?.getPlayerProxy?.();
  if (fromCtx) return fromCtx;
  if (typeof document === "undefined") return null;
  const el = document.querySelector(".douyin-player");
  const raw = el ? el.wrappedJSObject || el : null;
  return raw?._player?.proxy || null;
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

function notifyTelemetry() {
  const snapshot = { ...telemetry };
  telemetryListeners.forEach((fn) => {
    try {
      fn(snapshot);
    } catch {}
  });
}

function findRefreshSlot(left) {
  if (!isElement(left)) return null;
  const byText = Array.from(left.children).find((el) =>
    (el.textContent || "").trim().startsWith("刷新")
  );
  if (byText) return byText;
  const second = left.children[1];
  return second && second.querySelector("svg") ? second : null;
}

function triggerClick(el) {
  if (!isElement(el)) return false;
  try {
    el.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        view: win,
      })
    );
    return true;
  } catch {
    if (typeof el.click === "function") {
      el.click();
      return true;
    }
  }
  return false;
}

function restoreRateIfCatchingUp(ctx) {
  if (!catchupMachine.isActive()) return;
  catchupMachine.reset();
  const video =
    ctx?.player?.getVideo?.() ||
    (typeof document !== "undefined" ? document.querySelector(".douyin-player video") : null);
  if (video && Math.abs((Number(video.playbackRate) || NORMAL_RATE) - CATCHUP_RATE) <= 0.01) {
    try {
      video.playbackRate = NORMAL_RATE;
    } catch {}
  }
  telemetry.catchingUp = false;
  telemetry.reason = "idle";
}

/** 跳到直播最新画面：优先 proxy.refresh() → 原生刷新按钮 → buffered.end(len - 1) 兜底 */
export function syncToLive(ctx = null) {
  if (Date.now() - lastSyncAt < 1500) return false;
  lastSyncAt = Date.now();

  const targetCtx = activeRoomCtx || ctx;
  restoreRateIfCatchingUp(targetCtx);

  const proxy = resolvePlayerProxy(targetCtx);

  if (proxy && typeof proxy.refresh === "function") {
    try {
      proxy.refresh();
      return true;
    } catch {}
  }

  const slot =
    typeof document !== "undefined"
      ? findRefreshSlot(document.querySelector(".douyin-player-controls-left"))
      : null;
  const refreshIcon = slot && (slot.querySelector("svg") || slot);
  if (refreshIcon && triggerClick(refreshIcon)) return true;

  const video =
    targetCtx?.player?.getVideo?.() ||
    (typeof document !== "undefined" ? document.querySelector(".douyin-player video") : null);
  if (video && video.buffered && video.buffered.length) {
    try {
      video.currentTime = video.buffered.end(video.buffered.length - 1);
      return true;
    } catch {}
  }
  return false;
}

function buildButtonTooltip() {
  if (!telemetry.valid) {
    if (telemetry.isMediaStream) {
      return "同步时间 · WebCodecs 实时流（点击刷新同步）";
    }
    return "同步时间 · 缓冲未就绪";
  }
  if (telemetry.catchingUp) {
    return `平滑追帧 ${CATCHUP_RATE}× · 缓冲延迟 ${telemetry.latencyText}`;
  }
  if (telemetry.isMediaStream) {
    return `同步时间 · 实时流延迟 ${telemetry.latencyText}（点击刷新同步）`;
  }
  if (telemetry.speedLocked) {
    return `同步时间 · 缓冲延迟 ${telemetry.latencyText}（浏览器限制倍速）`;
  }
  if (telemetry.reason === "user-speed" || telemetry.reason === "user-override") {
    return `同步时间 · 缓冲延迟 ${telemetry.latencyText}（已礼让手动倍速）`;
  }
  return `同步时间 · 缓冲延迟 ${telemetry.latencyText}`;
}

function updateButtonHud(btn) {
  if (!isElement(btn)) return;
  const hud = btn.querySelector(".dyex-sync-hud");
  if (hud) {
    if (!telemetry.valid) {
      hud.textContent = telemetry.isMediaStream ? "实时流" : "--";
    } else if (telemetry.catchingUp) {
      hud.textContent = `${telemetry.latencyText} ↑`;
    } else {
      hud.textContent = telemetry.latencyText;
    }
  }
  btn.classList.toggle("is-catching-up", !!telemetry.catchingUp);
  btn.classList.toggle(
    "is-high-latency",
    !telemetry.catchingUp && telemetry.valid && telemetry.latencySec > 3.0
  );
  btn.classList.toggle(
    "is-live-stream",
    !telemetry.valid && !!telemetry.isMediaStream
  );
  const tip = buildButtonTooltip();
  btn.setAttribute("data-tip", tip);
  btn.setAttribute("aria-label", tip);
}

function createSyncTimeButton(ctx) {
  const btn = document.createElement("div");
  btn.className = "dyex-sync-time";
  btn.setAttribute("role", "button");
  btn.setAttribute("data-tip", "同步时间 · 缓冲未就绪");
  btn.setAttribute("aria-label", "同步时间");
  btn.innerHTML = `${SYNC_ICON}<span class="dyex-sync-hud">--</span>`;
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    const ok = syncToLive(ctx);
    if (ok) updateButtonHud(btn);
  });
  updateButtonHud(btn);
  return btn;
}

function ensureSyncTimeButton(ctx, { changed = true } = {}) {
  if (typeof document === "undefined") return null;
  if (isElement(cachedSyncButton) && cachedSyncButton.isConnected) {
    if (changed) updateButtonHud(cachedSyncButton);
    return cachedSyncButton;
  }

  const left = document.querySelector(".douyin-player-controls-left");
  if (!isElement(left)) return null;
  const slot = findRefreshSlot(left);
  if (!isElement(slot)) return null;

  let btn = left.querySelector(".dyex-sync-time");
  if (isElement(btn)) {
    if (btn.previousElementSibling !== slot) {
      slot.insertAdjacentElement("afterend", btn);
    }
    cachedSyncButton = btn;
    updateButtonHud(btn);
    return btn;
  }

  btn = createSyncTimeButton(ctx);
  slot.insertAdjacentElement("afterend", btn);
  cachedSyncButton = btn;
  return btn;
}

function buildTelemetrySignature() {
  const highLatency = !telemetry.catchingUp && telemetry.valid && telemetry.latencySec > 3.0;
  return [
    telemetry.valid ? "1" : "0",
    telemetry.isMediaStream ? "1" : "0",
    telemetry.speedLocked ? "1" : "0",
    telemetry.bufferSource,
    telemetry.latencyText,
    telemetry.catchingUp ? "1" : "0",
    telemetry.reason,
    telemetry.currentRate,
    telemetry.smoothCatchup ? "1" : "0",
    highLatency ? "1" : "0",
  ].join("|");
}

function sampleAndStep(ctx) {
  if (!ctx || ctx.signal?.aborted) return;

  const settings = ctx.getSettings?.() || {};
  const smoothEnabled = !!settings.smoothCatchup;
  const video =
    ctx.player?.getVideo?.() ||
    (typeof document !== "undefined" ? document.querySelector(".douyin-player video") : null);
  const proxy = resolvePlayerProxy(ctx);
  const userSpeed = detectUserConfiguredSpeed(settings, video);

  const info = computeBufferLatency(video, proxy);
  const currentRate = Number(video?.playbackRate) || NORMAL_RATE;
  let speedLocked = Boolean(video && speedLockedVideos.has(video));

  // WebCodecs MediaStream 或已被浏览器锁死倍速的流，禁用 1.25× 追帧（防 1Hz 无限重试）
  let step = catchupMachine.step({
    enabled: smoothEnabled && !info.isMediaStream && !speedLocked,
    latencySec: info.valid && !info.isMediaStream && !speedLocked ? info.latencySec : null,
    currentRate,
    userSpeed,
    paused: !!video?.paused,
  });

  let appliedRate = currentRate;
  if (video && step.changed && step.rate !== null) {
    const applyRes = applyPlaybackRateSafely(video, step.rate, {
      streamMode: info.isMediaStream ? "mediastream" : "",
      writeDataset: false,
    });
    if (applyRes.rejected && step.rate !== NORMAL_RATE) {
      catchupMachine.reset();
      speedLockedVideos.add(video);
      speedLocked = true;
      appliedRate = Number.isFinite(applyRes.actualRate) ? applyRes.actualRate : NORMAL_RATE;
      step = { active: false, rate: null, changed: false, reason: "speed-locked" };
    } else {
      appliedRate = Number.isFinite(applyRes.actualRate) ? applyRes.actualRate : step.rate;
    }
  }

  telemetry.valid = info.valid;
  telemetry.isMediaStream = !!info.isMediaStream;
  telemetry.speedLocked = speedLocked;
  telemetry.bufferSource = info.source || "none";
  telemetry.latencySec = info.latencySec;
  telemetry.latencyText = formatLatencyText(info.latencySec, info);
  telemetry.catchingUp = !!step.active;
  telemetry.reason = speedLocked
    ? "speed-locked"
    : info.isMediaStream && !step.active
      ? "mediastream"
      : step.reason;
  telemetry.currentRate = appliedRate;
  telemetry.smoothCatchup = smoothEnabled;

  const nextSig = buildTelemetrySignature();
  const changed = nextSig !== lastTelemetrySig;
  if (changed) {
    lastTelemetrySig = nextSig;
  }

  ensureSyncTimeButton(ctx, { changed });
  if (changed) {
    notifyTelemetry();
  }
}

const syncTimeProModule = defineModule({
  id: "sync-time-pro",
  name: "同步时间与延迟监控",
  tab: "player",
  order: 30,
  routes: ["room"],
  replaces: ["legacy-sync-time"],
  settings: {
    smoothCatchup: { type: "boolean", default: false },
  },
  toolbar: [
    {
      id: "sync-time-pro:sync",
      label: "同步时间",
      title: "立即同步至直播最新画面",
      order: 28,
      type: "action",
      getBadge: () =>
        telemetry.valid
          ? telemetry.latencyText
          : telemetry.isMediaStream
            ? "实时流"
            : "",
      onClick: (toolbarCtx) => {
        const ok = syncToLive(toolbarCtx);
        showToast(
          toolbarCtx,
          ok ? "已同步至直播最新画面" : "同步冷却中或播放器未就绪",
          ok ? "success" : "info"
        );
      },
      action: (toolbarCtx) => {
        const ok = syncToLive(toolbarCtx);
        showToast(
          toolbarCtx,
          ok ? "已同步至直播最新画面" : "同步冷却中或播放器未就绪",
          ok ? "success" : "info"
        );
      },
    },
  ],
  panel: {
    title: "同步时间与延迟监控 (SyncTimePro)",
    order: 30,
    render(container, ctx) {
      // 1. 实时缓冲延迟 HUD 行
      const hudRow = document.createElement("div");
      hudRow.className = "dyex-row";

      const hudLabelWrap = document.createElement("div");
      hudLabelWrap.className = "dyex-label-wrap";
      const hudLabel = document.createElement("span");
      hudLabel.className = "dyex-label";
      hudLabel.textContent = "实时缓冲延迟";
      const hudDesc = document.createElement("span");
      hudDesc.className = "dyex-desc";
      hudDesc.textContent = "控制栏「刷新」右侧已注入同步按钮与实时延迟 HUD";
      hudLabelWrap.append(hudLabel, hudDesc);

      const hudBadges = document.createElement("div");
      hudBadges.className = "dyex-row-inline";

      const latencyBadge = document.createElement("span");
      latencyBadge.className = "dyex-badge";
      latencyBadge.style.fontVariantNumeric = "tabular-nums";

      const statusBadge = document.createElement("span");
      statusBadge.className = "dyex-badge";

      hudBadges.append(latencyBadge, statusBadge);
      hudRow.append(hudLabelWrap, hudBadges);

      const syncHudUi = (snap) => {
        if (snap.valid) {
          latencyBadge.textContent = `缓冲延迟 ${snap.latencyText}`;
          latencyBadge.style.background = "";
          latencyBadge.style.color = "";
          latencyBadge.style.border = "";
        } else if (snap.isMediaStream) {
          latencyBadge.textContent = "实时流";
          latencyBadge.style.background = "rgba(34, 197, 94, 0.16)";
          latencyBadge.style.color = "#86efac";
          latencyBadge.style.border = "1px solid rgba(74, 222, 128, 0.35)";
        } else {
          latencyBadge.textContent = "缓冲延迟 --";
          latencyBadge.style.background = "";
          latencyBadge.style.color = "";
          latencyBadge.style.border = "";
        }

        hudDesc.textContent = snap.isMediaStream
          ? "当前为 WebCodecs 实时流（无本地缓冲区间）；1.25× 平滑追帧仅适用于 MSE 缓冲流，点击同步（proxy.refresh()）全模式可用"
          : "控制栏「刷新」右侧已注入同步按钮与实时延迟 HUD；1.25× 平滑追帧仅在 MSE 缓冲流生效，点击同步全模式可用";

        if (snap.catchingUp) {
          statusBadge.textContent = `追帧中 ${CATCHUP_RATE}×`;
          statusBadge.style.display = "";
          statusBadge.style.background = "var(--dyex-accent-soft, rgba(254, 44, 85, 0.16))";
          statusBadge.style.color = "#ff8fa3";
          statusBadge.style.border = "1px solid var(--dyex-accent-border, rgba(254, 44, 85, 0.42))";
        } else if (snap.speedLocked) {
          statusBadge.textContent = "浏览器限制倍速";
          statusBadge.style.display = "";
          statusBadge.style.background = "rgba(245, 158, 11, 0.16)";
          statusBadge.style.color = "#fcd34d";
          statusBadge.style.border = "1px solid rgba(251, 191, 36, 0.35)";
        } else if (snap.isMediaStream) {
          statusBadge.textContent = snap.valid ? "WebCodecs 实时流" : "WebCodecs";
          statusBadge.style.display = "";
          statusBadge.style.background = "rgba(34, 197, 94, 0.12)";
          statusBadge.style.color = "#86efac";
          statusBadge.style.border = "1px solid rgba(74, 222, 128, 0.3)";
        } else if (snap.reason === "user-speed" || snap.reason === "user-override") {
          statusBadge.textContent = "已礼让手动倍速";
          statusBadge.style.display = "";
          statusBadge.style.background = "rgba(245, 158, 11, 0.16)";
          statusBadge.style.color = "#fcd34d";
          statusBadge.style.border = "1px solid rgba(251, 191, 36, 0.35)";
        } else if (snap.valid && snap.latencySec > 3.0) {
          statusBadge.textContent = "延迟偏高";
          statusBadge.style.display = "";
          statusBadge.style.background = "rgba(245, 158, 11, 0.16)";
          statusBadge.style.color = "#fcd34d";
          statusBadge.style.border = "1px solid rgba(251, 191, 36, 0.35)";
        } else {
          statusBadge.style.display = "none";
        }

        const disableCatchup = !!(snap.isMediaStream || snap.speedLocked);
        if (catchupInput) {
          catchupInput.disabled = disableCatchup;
        }
        catchupSwitch.style.opacity = disableCatchup ? "0.65" : "";
        if (disableCatchup) {
          catchupModeBadge.textContent = snap.speedLocked ? "浏览器限制倍速" : "仅 MSE";
          catchupModeBadge.style.display = "";
        } else {
          catchupModeBadge.textContent = "";
          catchupModeBadge.style.display = "none";
        }
      };

      // 2. 平滑追帧开关（通过 ctx.ui 自动双向绑定 storage；MediaStream/锁倍速时禁用控件但保留用户配置）
      const catchupSwitch = ctx.ui?.createSwitchRow
        ? ctx.ui.createSwitchRow({
            label: "平滑追帧（仅 MSE 缓冲流）",
            desc: "仅在 MSE 缓冲流生效：延迟 > 3.0s 自动以 1.25× 追帧，降至 < 1.0s 恢复 1.0×；WebCodecs 实时流下点击同步仍可用",
            key: "smoothCatchup",
          })
        : (() => {
            const row = document.createElement("label");
            row.className = "dyex-row";
            const lbl = document.createElement("span");
            lbl.className = "dyex-label";
            lbl.textContent = "平滑追帧（仅 MSE 缓冲流）";
            const input = document.createElement("input");
            input.type = "checkbox";
            input.className = "dyex-switch";
            input.checked = !!ctx.getSettings?.().smoothCatchup;
            input.addEventListener("change", () =>
              ctx.setSetting?.("smoothCatchup", input.checked)
            );
            row.append(lbl, input);
            row.input = input;
            return row;
          })();
      const catchupInput =
        catchupSwitch.input || catchupSwitch.querySelector?.('input[type="checkbox"]') || null;
      const catchupModeBadge = document.createElement("span");
      catchupModeBadge.className = "dyex-badge";
      catchupModeBadge.style.display = "none";
      catchupModeBadge.style.marginLeft = "6px";
      catchupModeBadge.style.background = "rgba(245, 158, 11, 0.16)";
      catchupModeBadge.style.color = "#fcd34d";
      catchupModeBadge.style.border = "1px solid rgba(251, 191, 36, 0.35)";
      const catchupLabelEl = catchupSwitch.querySelector?.(".dyex-label");
      if (catchupLabelEl) {
        catchupLabelEl.appendChild(catchupModeBadge);
      } else {
        catchupSwitch.appendChild(catchupModeBadge);
      }

      // 3. 手动同步按钮行
      const actionRow = document.createElement("div");
      actionRow.className = "dyex-row";
      const hint = document.createElement("span");
      hint.className = "dyex-hint";
      hint.textContent =
        "点击同步优先 proxy.refresh()（WebCodecs 实时流与 MSE 全模式可用），依次回退原生刷新与缓冲末端";

      const syncBtn = document.createElement("button");
      syncBtn.type = "button";
      syncBtn.className = "dyex-btn dyex-btn-primary";
      syncBtn.textContent = "立即同步最新画面";
      syncBtn.addEventListener("click", () => {
        const ok = syncToLive(ctx);
        showToast(
          ctx,
          ok ? "已同步至直播最新画面" : "同步冷却中或播放器未就绪",
          ok ? "success" : "info"
        );
      });
      actionRow.append(hint, syncBtn);

      container.append(hudRow, catchupSwitch, actionRow);
      syncHudUi(telemetry);

      const onTelemetry = (snap) => {
        if (ctx.signal?.aborted || !container.isConnected) {
          telemetryListeners.delete(onTelemetry);
          return;
        }
        syncHudUi(snap);
      };
      telemetryListeners.add(onTelemetry);

      const cleanup = () => {
        telemetryListeners.delete(onTelemetry);
      };
      ctx.signal?.addEventListener?.("abort", cleanup, { once: true });
      return cleanup;
    },
  },
  mount(ctx) {
    activeRoomCtx = ctx;
    lastSyncAt = 0;
    lastTelemetrySig = "";
    cachedSyncButton = null;
    catchupMachine.reset();

    if (typeof document !== "undefined") {
      ctx.styles?.applyStyle?.(document.head, STYLE_ID, SYNC_TIME_PRO_CSS);
    }
    sampleAndStep(ctx);
    ctx.setInterval(() => sampleAndStep(ctx), 1000);

    ctx.eventBus?.on?.("playback:rateChange", () => sampleAndStep(ctx), {
      signal: ctx.signal,
    });

    ctx.eventBus?.on?.(
      "sync:now",
      () => {
        if (ctx.signal?.aborted) return;
        const ok = syncToLive(ctx);
        if (ok) sampleAndStep(ctx);
        showToast(
          ctx,
          ok ? "已同步至直播最新画面" : "同步冷却中或播放器未就绪",
          ok ? "success" : "info"
        );
      },
      { signal: ctx.signal }
    );

    ctx.onSettingChange((key) => {
      if (ctx.signal?.aborted) return;
      if (
        key === "smoothCatchup" ||
        key === "videoSpeed" ||
        key === "playbackRate" ||
        key === "playbackSpeed"
      ) {
        sampleAndStep(ctx);
      }
    });

    ctx.onCleanup(() => {
      restoreRateIfCatchingUp(ctx);
      if (typeof document !== "undefined") {
        document.querySelectorAll(".dyex-sync-time").forEach((el) => {
          try {
            el.remove();
          } catch {}
        });
        ctx.styles?.removeStyle?.(document.head, STYLE_ID);
      }
      telemetry.valid = false;
      telemetry.isMediaStream = false;
      telemetry.speedLocked = false;
      telemetry.bufferSource = "none";
      telemetry.latencySec = null;
      telemetry.latencyText = "--";
      telemetry.catchingUp = false;
      telemetry.reason = "idle";
      lastTelemetrySig = "";
      cachedSyncButton = null;
      if (activeRoomCtx === ctx) {
        activeRoomCtx = null;
      }
      notifyTelemetry();
    });
  },
});

export default syncTimeProModule;
