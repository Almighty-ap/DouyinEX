/**
 * F025 — 4 层防卡顿 / 防后台暂停保活模块：
 * - Layer 1: 委托 `ctx.earlyHooks.enableKeepalive()` / `disableKeepalive()` 伪装可见性，
 *            同时保留 `isRealDocumentFocused()` 供弹幕层与快捷键系统使用；
 * - Layer 2: 无合成鼠标/点击事件的周期性健康巡检（兜底复检挂机弹窗与非人工暂停续播，
 *            严禁向播放器容器派发合成 mousemove/click 等干扰控制栏自动隐藏与鼠标交互的事件）；
 * - Layer 3: 语义识别抖音「继续观看 / 仍在观看吗」挂机提示弹窗并安全自动点击（严格排除播放器控制栏与顶/底栏）；
 * - Layer 4: 追踪播放器内可信人工操作时间戳 + `<video>` `pause` 监听，
 *            经纯函数分类器严格区分用户主动暂停与后台/空闲自动暂停，仅对后者带退避自动续播。
 */

import { defineModule } from "../../core/registry.js";
import { isElement } from "../../core/player.js";
import { isLiveActiveRoute } from "../../core/router.js";
import {
  classifyPauseCause,
  createInitialResumeState,
  evaluateResumeAttempt,
  isIntentionalPauseKey,
  matchesContinuePromptText,
  recordResumeOutcome,
  resetResumeBackoff,
  scoreContinueButton,
} from "../../lib/keepalive.js";

const ACTIVITY_INTERVAL_MS = 25000;
const SCAN_INTERVAL_MS = 2000;
const CONTINUE_CLICK_COOLDOWN_MS = 3000;
const RESUME_DEBOUNCE_MS = 250;

const OVERLAY_CANDIDATE_SELECTOR = [
  '[role="dialog"]',
  '[role="alertdialog"]',
  '.douyin-player [class*="modal"]',
  '.douyin-player [class*="Modal"]',
  '.douyin-player [class*="dialog"]',
  '.douyin-player [class*="Dialog"]',
  '.douyin-player [class*="popup"]',
  '.douyin-player [class*="Popup"]',
  '.douyin-player [class*="mask"]',
  '.douyin-player [class*="Mask"]',
  '[class*="continue"]',
  '[class*="Continue"]',
].join(", ");

const stats = {
  autoResumeCount: 0,
  continueClickCount: 0,
  lastEvent: "",
};
const statsListeners = new Set();

function notifyStats() {
  for (const fn of Array.from(statsListeners)) {
    try {
      fn({ ...stats });
    } catch {}
  }
}

function isEditableNode(node) {
  if (!isElement(node)) return false;
  const tag = node.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (node.isContentEditable) return true;
  return false;
}

function isInsideExcludedArea(node) {
  if (!isElement(node)) return true;
  try {
    if (
      node.closest(
        "#dyex-panel-host, #chatroom, #RightBackgroundLayout, #dyex-toolbar-btn, .dyex-toolbar-popover"
      )
    ) {
      return true;
    }
  } catch {}
  return false;
}

/** Layer 3 挂机弹窗自动点击的额外禁区：严禁误点播放器控制栏、顶栏主播区或底栏 */
function isInsideContinueExcludedArea(node) {
  if (isInsideExcludedArea(node)) return true;
  try {
    if (
      node.closest(
        ".douyin-player-controls, .xgplayer-controls, .douyin-player-controls-inner, #PlayerControlLayout, #HeaderLayout, #room_info_bar, #BottomLayout"
      )
    ) {
      return true;
    }
  } catch {}
  return false;
}

function isVisibleElement(node) {
  if (!isElement(node)) return false;
  try {
    const view = node.ownerDocument?.defaultView || (typeof window !== "undefined" ? window : null);
    if (view && typeof view.getComputedStyle === "function") {
      const cs = view.getComputedStyle(node);
      if (cs.display === "none" || cs.visibility === "hidden" || Number(cs.opacity) === 0) {
        return false;
      }
    }
    if (typeof node.getBoundingClientRect === "function") {
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
    }
  } catch {}
  return true;
}

function isPlayerInteractionTarget(node) {
  if (!isElement(node) || isInsideExcludedArea(node)) return false;
  if (node.tagName === "VIDEO") return true;
  try {
    return !!node.closest(
      '.douyin-player, .xgplayer, [data-e2e="living-container"] .xgplayer, [class*="douyin-player-control"], [class*="xgplayer-controls"]'
    );
  } catch {
    return false;
  }
}

function findBestContinueButton(doc) {
  if (!doc || typeof doc.querySelectorAll !== "function") return null;

  let bestNode = null;
  let bestScore = 0;

  const inspectContainer = (container, inOverlay) => {
    if (
      !isElement(container) ||
      isInsideContinueExcludedArea(container) ||
      !isVisibleElement(container)
    ) {
      return;
    }
    const contextText = (container.textContent || "").replace(/\s+/g, " ").trim();
    if (!contextText || contextText.length > 500) return;
    if (!inOverlay && !matchesContinuePromptText(contextText)) return;

    const clickables = container.querySelectorAll('button, [role="button"], a, div, span');
    for (const el of clickables) {
      if (!isElement(el) || isInsideContinueExcludedArea(el) || !isVisibleElement(el)) continue;
      // 跳过含大量子元素的容器节点，仅考察紧凑按钮节点
      if (el.children.length > 2) continue;
      const label = (el.textContent || "").replace(/\s+/g, " ").trim();
      if (!label || label.length > 24) continue;
      const score = scoreContinueButton(label, contextText, { inOverlay });
      if (score > bestScore) {
        bestScore = score;
        bestNode = el;
      }
    }
  };

  // 1. 优先扫描弹窗 / 遮罩 / 对话框节点
  try {
    const overlays = doc.querySelectorAll(OVERLAY_CANDIDATE_SELECTOR);
    for (const overlay of overlays) {
      inspectContainer(overlay, true);
    }
  } catch {}

  if (bestNode) return bestNode;

  // 2. 兜底扫描播放器内显式按钮，要求其局部祖先（≤4 层）存在挂机提示语义文案
  const playerRoot = doc.querySelector(".douyin-player") || doc.querySelector(".xgplayer");
  if (isElement(playerRoot)) {
    try {
      const buttons = playerRoot.querySelectorAll('button, [role="button"]');
      for (const btn of buttons) {
        if (!isElement(btn) || isInsideContinueExcludedArea(btn) || !isVisibleElement(btn)) continue;
        const label = (btn.textContent || "").replace(/\s+/g, " ").trim();
        if (!label || label.length > 24) continue;

        let ancestor = btn.parentElement;
        let depth = 0;
        let promptContext = "";
        while (ancestor && ancestor !== playerRoot && depth < 4) {
          const text = (ancestor.textContent || "").replace(/\s+/g, " ").trim();
          if (matchesContinuePromptText(text)) {
            promptContext = text;
            break;
          }
          ancestor = ancestor.parentElement;
          depth += 1;
        }
        if (!promptContext) continue;

        const score = scoreContinueButton(label, promptContext, { inOverlay: true });
        if (score > bestScore) {
          bestScore = score;
          bestNode = btn;
        }
      }
    } catch {}
  }

  return bestNode;
}

function getRealFocused(ctx) {
  if (typeof ctx?.earlyHooks?.isRealDocumentFocused === "function") {
    return !!ctx.earlyHooks.isRealDocumentFocused();
  }
  if (typeof document !== "undefined" && typeof document.hasFocus === "function") {
    try {
      return !!document.hasFocus();
    } catch {}
  }
  return true;
}

function syncEarlyHook(ctx, enabled) {
  if (enabled) ctx?.earlyHooks?.enableKeepalive?.();
  else ctx?.earlyHooks?.disableKeepalive?.();
}

export default defineModule({
  id: "keepalive",
  name: "后台保活防暂停",
  tab: "player",
  order: 45,
  routes: ["room"],
  settings: {
    keepalive: { type: "boolean", default: false },
    keepaliveAutoResume: { type: "boolean", default: true },
    keepaliveClickContinue: { type: "boolean", default: true },
  },
  panel: {
    title: "防卡顿后台保活",
    order: 45,
    render(container, ctx) {
      const ui = ctx.ui;

      const mainRow = ui.createSwitchRow({
        label: "启用 4 层后台保活",
        desc: "防切标签后台降帧或自动暂停，无合成鼠标/点击干扰播放器控制栏，保留真实焦点判定",
        key: "keepalive",
        onChange(enabled) {
          syncEarlyHook(ctx, enabled);
        },
      });

      const continueRow = ui.createSwitchRow({
        label: "自动点击「继续观看」弹窗",
        desc: "识别挂机暂停提示并自动续播，跳过登录/充值等无关按钮",
        key: "keepaliveClickContinue",
      });

      const resumeRow = ui.createSwitchRow({
        label: "非人工暂停自动恢复播放",
        desc: "区分主动点击/快捷键暂停与后台自动暂停，仅对后者带退避续播",
        key: "keepaliveAutoResume",
      });

      const statusHint = ui.createHint("");

      const refreshStatus = () => {
        const s = ctx.getSettings?.() || {};
        const active = !!s.keepalive;
        const hookOn =
          typeof ctx.earlyHooks?.isKeepaliveEnabled === "function"
            ? ctx.earlyHooks.isKeepaliveEnabled()
            : active;
        const parts = [
          active ? (hookOn ? "状态：保活运行中（Layer 1–4）" : "状态：已启用") : "状态：未开启",
          `已自动续播 ${stats.autoResumeCount} 次`,
          `已确认继续观看 ${stats.continueClickCount} 次`,
        ];
        statusHint.textContent = parts.join(" · ");
      };

      container.append(mainRow, continueRow, resumeRow, statusHint);
      refreshStatus();

      statsListeners.add(refreshStatus);
      ctx.onCleanup?.(() => statsListeners.delete(refreshStatus));
      ctx.onSettingChange?.((key) => {
        if (key === "keepalive" || key === "keepaliveAutoResume" || key === "keepaliveClickContinue") {
          refreshStatus();
        }
      });
    },
  },

  mount(ctx) {
    const { signal } = ctx;
    if (typeof document === "undefined") {
      syncEarlyHook(ctx, !!ctx.getSettings?.().keepalive);
      ctx.onSettingChange?.((key, val) => {
        if (signal.aborted) return;
        if (key === "keepalive") syncEarlyHook(ctx, !!val);
      });
      return;
    }

    let lastRealUserActionAt = 0;
    let lastRealUserActionType = "";
    let lastContinueClickAt = 0;
    let userPausedVideo = false;
    let resumeState = createInitialResumeState();

    let activeController = null;
    let boundVideo = null;
    let retryTimer = null;
    let debounceTimer = null;
    const scheduleTimeout =
      typeof ctx.setTimeout === "function" ? ctx.setTimeout : (fn, ms) => setTimeout(fn, ms);

    const clearResumeTimers = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      if (debounceTimer !== null) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    };

    const readSettings = () => ctx.getSettings?.() || {};

    // Layer 3: 检测并自动点击抖音「继续观看 / 仍在观看吗」挂机提示
    const scanAndClickContinue = () => {
      const s = readSettings();
      if (signal.aborted || !s.keepalive || !s.keepaliveClickContinue) return false;
      const now = Date.now();
      if (now - lastContinueClickAt < CONTINUE_CLICK_COOLDOWN_MS) return false;

      const btn = findBestContinueButton(document);
      if (!btn) return false;

      lastContinueClickAt = now;
      try {
        btn.click();
        stats.continueClickCount += 1;
        stats.lastEvent = "continue-click";
        notifyStats();
        return true;
      } catch {
        return false;
      }
    };

    // Layer 4: 带退避冷却的非人工暂停自动续播
    const attemptAutoResume = (video, reason = "") => {
      const s = readSettings();
      if (signal.aborted || !s.keepalive || !s.keepaliveAutoResume) return;
      if (!video || !video.paused || video.ended || userPausedVideo) return;

      const now = Date.now();
      const decision = evaluateResumeAttempt(resumeState, now);

      if (!decision.allowed) {
        if (decision.reason === "cooldown" && Number.isFinite(decision.waitMs) && decision.waitMs > 0) {
          if (retryTimer !== null) clearTimeout(retryTimer);
          const delay = Math.min(30000, Math.max(RESUME_DEBOUNCE_MS, Math.ceil(decision.waitMs)));
          retryTimer = scheduleTimeout(() => {
            retryTimer = null;
            if (!signal.aborted && activeController && !activeController.signal.aborted) {
              attemptAutoResume(video, reason);
            }
          }, delay);
        }
        return;
      }

      if (debounceTimer !== null) clearTimeout(debounceTimer);
      debounceTimer = scheduleTimeout(() => {
        debounceTimer = null;
        const latest = readSettings();
        if (
          signal.aborted ||
          !activeController ||
          activeController.signal.aborted ||
          !latest.keepalive ||
          !latest.keepaliveAutoResume ||
          userPausedVideo ||
          !video.paused ||
          video.ended
        ) {
          return;
        }

        const attemptTime = Date.now();
        try {
          const playPromise = typeof video.play === "function" ? video.play() : null;
          if (playPromise && typeof playPromise.then === "function") {
            playPromise
              .then(() => {
                if (signal.aborted) return;
                resumeState = recordResumeOutcome(resumeState, { now: attemptTime, ok: true });
                stats.autoResumeCount += 1;
                stats.lastEvent = reason || "auto-resume";
                notifyStats();
              })
              .catch(() => {
                if (signal.aborted) return;
                resumeState = recordResumeOutcome(resumeState, { now: attemptTime, ok: false });
              });
          } else {
            resumeState = recordResumeOutcome(resumeState, { now: attemptTime, ok: true });
            stats.autoResumeCount += 1;
            stats.lastEvent = reason || "auto-resume";
            notifyStats();
          }
        } catch {
          resumeState = recordResumeOutcome(resumeState, { now: attemptTime, ok: false });
        }
      }, RESUME_DEBOUNCE_MS);
    };

    const bindVideoListeners = (video, layerSignal) => {
      if (!isElement(video) || video === boundVideo || layerSignal.aborted) return;
      boundVideo = video;
      userPausedVideo = false;

      const onPause = () => {
        if (layerSignal.aborted || signal.aborted || video !== boundVideo) return;
        if (video.isConnected === false) return;
        const s = readSettings();
        if (!s.keepalive) return;

        // 先检测是否弹出「继续观看」挂机提示
        if (s.keepaliveClickContinue) {
          scanAndClickContinue();
        }

        const focused = getRealFocused(ctx);
        const cause = classifyPauseCause({
          now: Date.now(),
          lastUserActionAt: lastRealUserActionAt,
          lastUserActionType: lastRealUserActionType,
          documentFocused: focused,
          visibilityHidden: !focused,
          videoEnded: !!video.ended,
          readyState: video.readyState,
        });

        if (cause.isUserPause) {
          userPausedVideo = true;
          clearResumeTimers();
          return;
        }

        if (cause.shouldAutoResume && s.keepaliveAutoResume) {
          attemptAutoResume(video, cause.reason);
        }
      };

      const onPlaying = () => {
        if (layerSignal.aborted || video !== boundVideo) return;
        userPausedVideo = false;
        clearResumeTimers();
        if (resumeState.consecutiveFailures > 0) {
          resumeState = resetResumeBackoff(resumeState);
        }
      };

      video.addEventListener("pause", onPause, { signal: layerSignal });
      video.addEventListener("playing", onPlaying, { signal: layerSignal });
    };

    // Layer 2: 无合成鼠标/点击事件的周期性健康巡检（不向播放器派发 mousemove/click，避免唤起控制栏）
    const pulseActivity = () => {
      const s = readSettings();
      if (signal.aborted || !s.keepalive) return;

      const now = Date.now();
      const focused = getRealFocused(ctx);

      if (typeof ctx.earlyHooks?.isKeepaliveEnabled === "function" && !ctx.earlyHooks.isKeepaliveEnabled()) {
        syncEarlyHook(ctx, true);
      }

      if (s.keepaliveClickContinue) {
        scanAndClickContinue();
      }

      const video = ctx.player?.getVideo?.();
      if (isElement(video) && video.paused && !video.ended && !userPausedVideo && s.keepaliveAutoResume) {
        const cause = classifyPauseCause({
          now,
          lastUserActionAt: lastRealUserActionAt,
          lastUserActionType: lastRealUserActionType,
          documentFocused: focused,
          visibilityHidden: !focused,
          videoEnded: !!video.ended,
          readyState: video.readyState,
        });
        if (cause.shouldAutoResume) {
          attemptAutoResume(video, cause.reason);
        }
      }
    };

    const stopLayers = () => {
      clearResumeTimers();
      if (activeController) {
        try {
          activeController.abort();
        } catch {}
        activeController = null;
      }
      boundVideo = null;
      userPausedVideo = false;
    };

    const startLayers = () => {
      if (signal.aborted) return;
      stopLayers();

      activeController = new AbortController();
      const layerSignal = activeController.signal;
      resumeState = createInitialResumeState();

      // Layer 1
      syncEarlyHook(ctx, true);

      // Layer 4: 追踪可信用户播放器操作
      const onPointerOrClick = (e) => {
        if (!e.isTrusted) return;
        const target = typeof e.composedPath === "function" ? e.composedPath()[0] : e.target;
        if (!isPlayerInteractionTarget(target)) return;
        lastRealUserActionAt = Date.now();
        lastRealUserActionType = e.type;
        if (resumeState.consecutiveFailures > 0) {
          resumeState = resetResumeBackoff(resumeState);
        }
      };

      const onKeyDown = (e) => {
        if (!e.isTrusted || e.isComposing) return;
        const target = typeof e.composedPath === "function" ? e.composedPath()[0] : e.target;
        if (isEditableNode(target) || isInsideExcludedArea(target)) return;
        if (!isIntentionalPauseKey(e.key, e.code)) return;
        lastRealUserActionAt = Date.now();
        lastRealUserActionType = "keydown";
        if (resumeState.consecutiveFailures > 0) {
          resumeState = resetResumeBackoff(resumeState);
        }
      };

      document.addEventListener("pointerdown", onPointerOrClick, {
        capture: true,
        passive: true,
        signal: layerSignal,
      });
      document.addEventListener("click", onPointerOrClick, {
        capture: true,
        passive: true,
        signal: layerSignal,
      });
      document.addEventListener("keydown", onKeyDown, {
        capture: true,
        passive: true,
        signal: layerSignal,
      });

      const ensureVideoBound = () => {
        if (layerSignal.aborted || signal.aborted) return;
        const video = ctx.player?.getVideo?.();
        if (isElement(video)) {
          bindVideoListeners(video, layerSignal);
        }
      };

      ensureVideoBound();
      if (!boundVideo && typeof ctx.waitFor === "function") {
        ctx.waitFor(".douyin-player video, video", 15000).then((v) => {
          if (!layerSignal.aborted && !signal.aborted && isElement(v)) {
            bindVideoListeners(v, layerSignal);
          }
        });
      }

      // Layer 3 周期扫描 + `<video>` 动态重绑巡检
      const scanId = ctx.setInterval(() => {
        if (layerSignal.aborted) return;
        ensureVideoBound();
        if (readSettings().keepaliveClickContinue) {
          scanAndClickContinue();
        }
      }, SCAN_INTERVAL_MS);

      // Layer 2 周期保活脉冲
      const pulseId = ctx.setInterval(() => {
        if (layerSignal.aborted) return;
        pulseActivity();
      }, ACTIVITY_INTERVAL_MS);

      layerSignal.addEventListener(
        "abort",
        () => {
          if (scanId !== null) clearInterval(scanId);
          if (pulseId !== null) clearInterval(pulseId);
          clearResumeTimers();
        },
        { once: true }
      );
    };

    // 初始同步
    const initialEnabled = !!readSettings().keepalive;
    if (initialEnabled) {
      startLayers();
    } else {
      syncEarlyHook(ctx, false);
    }

    // 监听设置实时切换
    ctx.onSettingChange((key, val) => {
      if (signal.aborted) return;
      if (key === "keepalive") {
        if (val) {
          startLayers();
        } else {
          stopLayers();
          syncEarlyHook(ctx, false);
        }
        notifyStats();
      } else if (key === "keepaliveAutoResume" && !val) {
        clearResumeTimers();
      }
    });

    ctx.onCleanup(() => {
      stopLayers();
      if (ctx.router && !isLiveActiveRoute(ctx.router.getCurrentRoute?.())) {
        syncEarlyHook(ctx, false);
      }
    });
  },
});
