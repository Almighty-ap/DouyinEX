/**
 * F024 — 屏蔽 P2P / 禁用 WebRTC 上行模块：
 * - Stage 1（`src/main.js:29`）在 `@run-at document-start` 读取 `blockP2P` 立即屏蔽 `RTCPeerConnection`；
 * - Stage 2 负责实时同步 `ctx.earlyHooks.enableBlockP2P()` / `disableBlockP2P()`，
 *   并在「系统与配置」面板提供清晰的重载提示与一键刷新页面按钮。
 */

import { defineModule } from "../../core/registry.js";
import { EVENTS } from "../../core/eventBus.js";
import { isLiveActiveRoute } from "../../core/router.js";
import { warnOncePerKey } from "../../core/log.js";

let bootBlockP2PState = null;

function shouldApplyOnCurrentRoute(ctx, routeOverride = null) {
  const route = routeOverride || ctx?.router?.getCurrentRoute?.() || ctx?.route || null;
  if (!route) return true;
  return isLiveActiveRoute(route);
}

function syncBlockP2P(ctx, enabled, routeOverride = null) {
  if (enabled && shouldApplyOnCurrentRoute(ctx, routeOverride)) {
    ctx?.earlyHooks?.enableBlockP2P?.();
  } else {
    ctx?.earlyHooks?.disableBlockP2P?.();
  }
}

function reloadPage(ctx) {
  try {
    if (typeof ctx?.win?.location?.reload === "function") {
      ctx.win.location.reload();
      return;
    }
    if (typeof location !== "undefined" && typeof location.reload === "function") {
      location.reload();
    }
  } catch (err) {
    warnOncePerKey("blockP2P:reload", "failed to reload page", err);
  }
}

export default defineModule({
  id: "block-p2p",
  name: "屏蔽 P2P / WebRTC",
  tab: "system",
  order: 30,
  routes: ["room", "non-room"],
  persist: true,
  settings: {
    blockP2P: { type: "boolean", default: false },
  },
  panel: {
    title: "P2P 与 WebRTC 防护",
    order: 30,
    render(container, ctx) {
      const ui = ctx.ui;
      const readEnabled = () => !!ctx.getSettings?.().blockP2P;
      if (bootBlockP2PState === null) {
        bootBlockP2PState = readEnabled();
      }

      const switchRow = ui.createSwitchRow({
        label: "屏蔽 P2P 上传（禁用 WebRTC）",
        desc: "启动早期拦截 RTCPeerConnection。目前网页端实测未发现 PCDN / P2P 上传特征，默认关闭仅作预防性开关",
        key: "blockP2P",
        onChange(enabled) {
          syncBlockP2P(ctx, enabled);
        },
      });

      const hint = ui.createHint("");

      const actionRow = document.createElement("div");
      actionRow.className = "dyex-row";

      const statusText = document.createElement("span");
      statusText.className = "dyex-desc";

      const reloadBtn = ui.createButton({
        label: "立即刷新页面",
        variant: "default",
        size: "sm",
        title: "重新加载当前页面以使 WebRTC / P2P 策略完全生效",
        onClick() {
          reloadPage(ctx);
        },
      });

      actionRow.append(statusText, reloadBtn);
      container.append(switchRow, hint, actionRow);

      const refreshView = () => {
        const current = readEnabled();
        const changedSinceBoot = current !== bootBlockP2PState;
        if (changedSinceBoot) {
          hint.textContent =
            "WebRTC 连接在页面启动早期建立，当前开关已变更，点击下方按钮刷新页面后即可完全生效。";
          statusText.textContent = current
            ? "待刷新生效：将完全屏蔽 P2P"
            : "待刷新生效：将恢复 WebRTC";
          reloadBtn.classList.add("dyex-btn-primary");
        } else {
          hint.textContent =
            "提示：目前网页端实测未发现 PCDN / WebRTC P2P 上传特征（拉流走传统 CDN HTTP-FLV）。WebRTC 连接会在进房初期建立，切换此开关后刷新页面可确保完全生效。";
          statusText.textContent = current
            ? "当前状态：已屏蔽 WebRTC / P2P"
            : "当前状态：未屏蔽（保持页面默认）";
          reloadBtn.classList.remove("dyex-btn-primary");
        }
      };

      refreshView();
      ctx.onSettingChange?.((key) => {
        if (key === "blockP2P") refreshView();
      });
    },
  },
  mount(ctx) {
    const initial = !!ctx.getSettings?.().blockP2P;
    if (bootBlockP2PState === null) {
      bootBlockP2PState = initial;
    }
    syncBlockP2P(ctx, initial);

    ctx.onSettingChange((key, val) => {
      if (ctx.signal.aborted) return;
      if (key === "blockP2P") {
        syncBlockP2P(ctx, !!val);
      }
    });

    ctx.eventBus?.on?.(
      EVENTS.ROUTE_CHANGE,
      ({ route } = {}) => {
        if (ctx.signal.aborted) return;
        syncBlockP2P(ctx, !!ctx.getSettings?.().blockP2P, route);
      },
      { signal: ctx.signal }
    );
  },
});
