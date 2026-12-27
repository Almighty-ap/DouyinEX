/**
 * F003 播放器控制栏聚合快捷菜单（`video-toolbar`）：
 * - 在 `.douyin-player-controls-right` 注入 `#dyex-toolbar-btn`（带 `data-dyex-panel-trigger="1"`，不与设置面板外部点击关闭冲突）
 * - MutationObserver 守护 React 重渲染自动补插
 * - 悬停/点击展开暗色毛玻璃悬浮菜单，动态聚合 `ctx.registry.getToolbarItems("room")`
 * - 严格阻断 `wheel` / `click` 冒泡至播放器舞台，全程使用跨 realm 安全的 `isElement`
 */

import { defineModule } from "../../core/registry.js";
import { isElement } from "../../core/player.js";

const STYLE_ID = "dyex-video-toolbar";
const BTN_ID = "dyex-toolbar-btn";
const MENU_ID = "dyex-toolbar-menu";
const CONTROLS_RIGHT_SELECTOR = ".douyin-player-controls-right";
const HOVER_CLOSE_DELAY_MS = 220;

const BRAND_SVG = `<svg viewBox="0 0 108 108" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
<circle cx="54" cy="54" r="50" fill="#16161a"/><path d="M54 6a48 48 0 0 0-48 48h30a18 18 0 0 1 36 0h30A48 48 0 0 0 54 6z" fill="#fe2c55"/>
<circle cx="54" cy="54" r="18" fill="#fff" stroke="#16161a" stroke-width="6"/></svg>`;

const TOOLBAR_CSS = `
#${BTN_ID} {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  min-width: 32px;
  margin: 0 6px 0 2px;
  padding: 0;
  flex: 0 0 auto;
  pointer-events: auto;
  user-select: none;
  -webkit-user-select: none;
  z-index: 2147482000;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
}
#${BTN_ID} *, #${BTN_ID} *::before, #${BTN_ID} *::after {
  box-sizing: border-box;
}
#${BTN_ID} .dyex-tb-icon-btn {
  appearance: none;
  -webkit-appearance: none;
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  padding: 0;
  margin: 0;
  border: 1px solid transparent;
  border-radius: 50%;
  background: transparent;
  cursor: pointer;
  opacity: 0.9;
  transition: opacity 0.15s ease, transform 0.12s ease, background 0.15s ease, border-color 0.15s ease;
  -webkit-tap-highlight-color: transparent;
}
#${BTN_ID} .dyex-tb-icon-btn:hover,
#${BTN_ID}.is-open .dyex-tb-icon-btn {
  opacity: 1;
  background: rgba(255, 255, 255, 0.12);
  border-color: rgba(254, 44, 85, 0.45);
}
#${BTN_ID} .dyex-tb-icon-btn:active {
  transform: scale(0.92);
}
#${BTN_ID} .dyex-tb-icon-btn svg {
  width: 21px;
  height: 21px;
  display: block;
  pointer-events: none;
}
#${BTN_ID} .dyex-tb-active-dot {
  position: absolute;
  top: 2px;
  right: 2px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #fe2c55;
  box-shadow: 0 0 0 1.5px rgba(20, 20, 26, 0.95);
  display: none;
  pointer-events: none;
}
#${BTN_ID}.has-active-item .dyex-tb-active-dot {
  display: block;
}
#${MENU_ID} {
  position: absolute;
  right: -8px;
  bottom: calc(100% + 10px);
  width: 224px;
  max-width: min(248px, calc(100vw - 24px));
  display: flex;
  flex-direction: column;
  padding: 6px;
  border-radius: 12px;
  background: rgba(20, 20, 26, 0.94);
  backdrop-filter: blur(18px) saturate(150%);
  -webkit-backdrop-filter: blur(18px) saturate(150%);
  border: 1px solid rgba(255, 255, 255, 0.16);
  box-shadow: 0 14px 36px rgba(0, 0, 0, 0.56), 0 0 0 1px rgba(0, 0, 0, 0.3);
  color: #f3f4f6;
  font-size: 12.5px;
  line-height: 1.4;
  opacity: 0;
  visibility: hidden;
  pointer-events: none;
  transform: translateY(6px) scale(0.97);
  transform-origin: bottom right;
  transition: opacity 0.14s ease, transform 0.14s ease, visibility 0.14s ease;
  z-index: 2147482001;
}
#${MENU_ID}::after {
  content: "";
  position: absolute;
  left: 0;
  right: 0;
  bottom: -14px;
  height: 14px;
}
#${BTN_ID}.is-open #${MENU_ID} {
  opacity: 1;
  visibility: visible;
  pointer-events: auto;
  transform: translateY(0) scale(1);
}
#${MENU_ID} .dyex-tb-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 8px 6px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.09);
  margin-bottom: 4px;
}
#${MENU_ID} .dyex-tb-title {
  font-size: 12px;
  font-weight: 600;
  color: #ff6b86;
  letter-spacing: 0.2px;
}
#${MENU_ID} .dyex-tb-count {
  font-size: 11px;
  color: #a1a1aa;
}
#${MENU_ID} .dyex-tb-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: min(320px, 55vh);
  overflow-y: auto;
  overflow-x: hidden;
  overscroll-behavior: contain;
}
#${MENU_ID} .dyex-tb-list::-webkit-scrollbar {
  width: 5px;
}
#${MENU_ID} .dyex-tb-list::-webkit-scrollbar-thumb {
  background: rgba(255, 255, 255, 0.18);
  border-radius: 999px;
}
#${MENU_ID} .dyex-tb-item {
  appearance: none;
  -webkit-appearance: none;
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 8px;
  margin: 0;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: #f3f4f6;
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 400;
  line-height: 1.3;
  text-align: left;
  cursor: pointer;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}
#${MENU_ID} .dyex-tb-item:hover:not(:disabled) {
  background: rgba(255, 255, 255, 0.09);
}
#${MENU_ID} .dyex-tb-item:active:not(:disabled) {
  transform: scale(0.985);
}
#${MENU_ID} .dyex-tb-item:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
#${MENU_ID} .dyex-tb-item.is-active {
  background: rgba(254, 44, 85, 0.16);
  border-color: rgba(254, 44, 85, 0.4);
  color: #ffffff;
}
#${MENU_ID} .dyex-tb-item-main {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  flex: 1 1 auto;
}
#${MENU_ID} .dyex-tb-item-icon {
  flex: 0 0 auto;
  font-size: 13px;
  line-height: 1;
  opacity: 0.92;
}
#${MENU_ID} .dyex-tb-item-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${MENU_ID} .dyex-tb-item-meta {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 0 0 auto;
}
#${MENU_ID} .dyex-tb-badge {
  font-size: 11px;
  line-height: 16px;
  padding: 0 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.09);
  color: #d4d4d8;
  max-width: 72px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
#${MENU_ID} .dyex-tb-item.is-active .dyex-tb-badge {
  background: rgba(254, 44, 85, 0.28);
  color: #ffd0d9;
}
#${MENU_ID} .dyex-tb-pill {
  position: relative;
  width: 26px;
  height: 14px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.18);
  transition: background 0.14s ease;
  flex: 0 0 auto;
}
#${MENU_ID} .dyex-tb-pill::before {
  content: "";
  position: absolute;
  top: 2px;
  left: 2px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #ffffff;
  transition: transform 0.14s ease;
}
#${MENU_ID} .dyex-tb-item.is-active .dyex-tb-pill {
  background: #fe2c55;
}
#${MENU_ID} .dyex-tb-item.is-active .dyex-tb-pill::before {
  transform: translateX(12px);
}
#${MENU_ID} .dyex-tb-custom {
  padding: 4px 6px;
  border-radius: 8px;
}
#${MENU_ID} .dyex-tb-sep {
  height: 1px;
  margin: 4px 4px;
  background: rgba(255, 255, 255, 0.09);
}
#${MENU_ID} .dyex-tb-empty {
  padding: 10px 8px;
  text-align: center;
  font-size: 11.5px;
  color: #a1a1aa;
}
#${MENU_ID} .dyex-tb-footer {
  margin-top: 4px;
  padding-top: 5px;
  border-top: 1px solid rgba(255, 255, 255, 0.09);
}
#${MENU_ID} .dyex-tb-panel-btn {
  appearance: none;
  -webkit-appearance: none;
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 10px;
  margin: 0;
  border: 1px solid rgba(254, 44, 85, 0.42);
  border-radius: 8px;
  background: rgba(254, 44, 85, 0.16);
  color: #ffffff;
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.14s ease, border-color 0.14s ease;
}
#${MENU_ID} .dyex-tb-panel-btn:hover {
  background: #fe2c55;
  border-color: #fe2c55;
}
`;

function safeCall(fn, fallback = undefined) {
  if (typeof fn !== "function") return fallback;
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function resolveMaybeFn(val, ctx) {
  return typeof val === "function" ? safeCall(() => val(ctx), undefined) : val;
}

function resolveToolbarItemState(item, ctx) {
  const rawState = typeof item.getState === "function" ? safeCall(() => item.getState(ctx), null) : null;
  const stateObj = rawState && typeof rawState === "object" ? rawState : null;

  const hasToggle =
    item.type === "toggle" ||
    typeof rawState === "boolean" ||
    (stateObj !== null && ("active" in stateObj || "checked" in stateObj)) ||
    typeof item.getActive === "function" ||
    item.isActive !== undefined ||
    item.active !== undefined ||
    item.checked !== undefined ||
    typeof item.onToggle === "function" ||
    typeof item.settingKey === "string";

  let active = false;
  if (typeof rawState === "boolean") {
    active = rawState;
  } else if (stateObj && ("active" in stateObj || "checked" in stateObj)) {
    active = !!(stateObj.active ?? stateObj.checked);
  } else if (typeof item.getActive === "function") {
    active = !!safeCall(() => item.getActive(ctx), false);
  } else if (item.isActive !== undefined) {
    active = !!resolveMaybeFn(item.isActive, ctx);
  } else if (item.active !== undefined) {
    active = !!resolveMaybeFn(item.active, ctx);
  } else if (item.checked !== undefined) {
    active = !!resolveMaybeFn(item.checked, ctx);
  } else if (typeof item.settingKey === "string") {
    active = !!ctx.getSettings?.()?.[item.settingKey];
  }

  const labelCandidate =
    (stateObj && stateObj.label) ??
    resolveMaybeFn(item.getLabel, ctx) ??
    resolveMaybeFn(item.label, ctx) ??
    resolveMaybeFn(item.title, ctx) ??
    resolveMaybeFn(item.text, ctx) ??
    item.id;

  const badgeCandidate =
    (stateObj && stateObj.badge) ??
    resolveMaybeFn(item.getBadge, ctx) ??
    resolveMaybeFn(item.badge, ctx) ??
    resolveMaybeFn(item.getValue, ctx) ??
    resolveMaybeFn(item.value, ctx);

  const iconCandidate =
    (stateObj && stateObj.icon) ??
    resolveMaybeFn(item.getIcon, ctx) ??
    resolveMaybeFn(item.icon, ctx);

  const disabled = !!(
    (stateObj && stateObj.disabled) ||
    resolveMaybeFn(item.disabled, ctx)
  );

  const tooltip =
    (stateObj && stateObj.tooltip) ||
    resolveMaybeFn(item.getTooltip, ctx) ||
    resolveMaybeFn(item.tooltip, ctx) ||
    resolveMaybeFn(item.description, ctx) ||
    resolveMaybeFn(item.desc, ctx) ||
    (item.label !== undefined && item.title !== undefined ? resolveMaybeFn(item.title, ctx) : "") ||
    "";

  return {
    hasToggle,
    active,
    label: String(labelCandidate ?? item.id ?? ""),
    badge:
      badgeCandidate !== undefined && badgeCandidate !== null && badgeCandidate !== ""
        ? String(badgeCandidate)
        : "",
    icon: typeof iconCandidate === "string" ? iconCandidate : "",
    disabled,
    tooltip: typeof tooltip === "string" ? tooltip : "",
  };
}

function getRoomToolbarItems(ctx) {
  const list = ctx?.registry?.getToolbarItems?.("room");
  if (!Array.isArray(list)) return [];
  return [...list].sort((a, b) => {
    const diff = (a.order ?? 100) - (b.order ?? 100);
    if (diff !== 0) return diff;
    return String(a.id || "").localeCompare(String(b.id || ""));
  });
}

function mountVideoToolbar(ctx) {
  if (typeof document === "undefined") return () => {};

  const { signal } = ctx;
  let disposed = false;
  let enabled = ctx.getSettings?.().showVideoToolbar !== false;

  let wrap = null;
  let iconBtn = null;
  let menuEl = null;
  let listEl = null;
  let countEl = null;
  let observedContainer = null;
  let currentRightBar = null;
  let observer = null;
  let reinsertScheduled = false;
  let hoverCloseTimer = null;
  let openMode = null; // null | "hover" | "click"
  let hoveredOpenAt = 0;
  let menuRenderCleanups = [];

  function clearMenuCleanups() {
    while (menuRenderCleanups.length) {
      const fn = menuRenderCleanups.pop();
      try {
        fn();
      } catch {}
    }
  }

  function cancelHoverClose() {
    if (hoverCloseTimer) {
      clearTimeout(hoverCloseTimer);
      hoverCloseTimer = null;
    }
  }

  function closeMenu() {
    cancelHoverClose();
    if (!openMode) return;
    openMode = null;
    if (wrap) wrap.classList.remove("is-open");
    if (iconBtn) iconBtn.setAttribute("aria-expanded", "false");
    clearMenuCleanups();
  }

  function updateActiveDot(items = null) {
    if (!wrap) return;
    const list = items || getRoomToolbarItems(ctx);
    let anyActive = false;
    for (const item of list) {
      if (typeof item.when === "function" && !safeCall(() => item.when(ctx), false)) continue;
      if (resolveMaybeFn(item.hidden, ctx)) continue;
      const st = resolveToolbarItemState(item, ctx);
      if (st.hasToggle && st.active) {
        anyActive = true;
        break;
      }
    }
    wrap.classList.toggle("has-active-item", anyActive);
  }

  function renderMenuItems() {
    if (!listEl || disposed) return;
    clearMenuCleanups();
    listEl.replaceChildren();

    const items = getRoomToolbarItems(ctx);
    const visibleItems = items.filter((item) => {
      if (typeof item.when === "function" && !safeCall(() => item.when(ctx), false)) return false;
      if (resolveMaybeFn(item.hidden, ctx)) return false;
      return true;
    });

    if (countEl) {
      countEl.textContent = `${visibleItems.length} 项`;
    }

    if (!visibleItems.length) {
      const empty = document.createElement("div");
      empty.className = "dyex-tb-empty";
      empty.textContent = "暂无已注册的快捷功能";
      listEl.appendChild(empty);
      updateActiveDot(visibleItems);
      return;
    }

    let anyActive = false;

    for (const item of visibleItems) {
      if (item.type === "separator" || item.separator === true) {
        const sep = document.createElement("div");
        sep.className = "dyex-tb-sep";
        listEl.appendChild(sep);
        continue;
      }

      if (typeof item.render === "function") {
        const slot = document.createElement("div");
        slot.className = "dyex-tb-custom";
        slot.dataset.toolbarId = item.id;
        try {
          const ret = item.render(slot, ctx);
          if (typeof ret === "function") menuRenderCleanups.push(ret);
          else if (ret && typeof ret.dispose === "function") {
            menuRenderCleanups.push(() => ret.dispose());
          } else if (isElement(ret) && !ret.parentNode) {
            slot.appendChild(ret);
          }
          listEl.appendChild(slot);
        } catch {}
        continue;
      }

      const st = resolveToolbarItemState(item, ctx);
      if (st.hasToggle && st.active) anyActive = true;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `dyex-tb-item${st.hasToggle && st.active ? " is-active" : ""}`;
      btn.dataset.toolbarId = item.id;
      btn.setAttribute("role", st.hasToggle ? "menuitemcheckbox" : "menuitem");
      if (st.hasToggle) btn.setAttribute("aria-checked", st.active ? "true" : "false");
      if (st.tooltip) btn.title = st.tooltip;
      btn.disabled = st.disabled;

      const main = document.createElement("span");
      main.className = "dyex-tb-item-main";

      if (st.icon && !st.icon.trim().startsWith("<")) {
        const iconSpan = document.createElement("span");
        iconSpan.className = "dyex-tb-item-icon";
        iconSpan.textContent = st.icon;
        main.appendChild(iconSpan);
      }

      const labelSpan = document.createElement("span");
      labelSpan.className = "dyex-tb-item-label";
      labelSpan.textContent = st.label;
      main.appendChild(labelSpan);

      const meta = document.createElement("span");
      meta.className = "dyex-tb-item-meta";

      if (st.badge) {
        const badgeEl = document.createElement("span");
        badgeEl.className = "dyex-tb-badge";
        badgeEl.textContent = st.badge;
        meta.appendChild(badgeEl);
      }

      if (st.hasToggle) {
        const pill = document.createElement("span");
        pill.className = "dyex-tb-pill";
        pill.setAttribute("aria-hidden", "true");
        meta.appendChild(pill);
      }

      btn.append(main, meta);

      btn.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (btn.disabled || disposed) return;

        const handler =
          typeof item.onClick === "function"
            ? item.onClick
            : typeof item.action === "function"
              ? item.action
              : typeof item.handler === "function"
                ? item.handler
                : null;

        let ret;
        try {
          if (handler) {
            ret = handler(ctx, e);
          } else if (typeof item.onToggle === "function") {
            ret = item.onToggle(!st.active, ctx, e);
          } else if (typeof item.settingKey === "string") {
            ret = ctx.setSetting?.(item.settingKey, !st.active);
          } else if (typeof item.tab === "string") {
            ctx.eventBus?.emit?.("panel:open", { tab: item.tab });
          }
        } catch {}

        const after = () => {
          if (disposed) return;
          if (item.closeOnClick === true) {
            closeMenu();
            updateActiveDot();
          } else if (openMode) {
            renderMenuItems();
          } else {
            updateActiveDot();
          }
        };

        if (ret && typeof ret.then === "function") {
          ret.then(after, after);
        } else {
          after();
        }
      });

      listEl.appendChild(btn);
    }

    if (wrap) wrap.classList.toggle("has-active-item", anyActive);
  }

  function openMenu(mode = "hover") {
    if (disposed || !enabled || !wrap) return;
    cancelHoverClose();
    const wasClosed = !openMode;
    if (mode === "click" || openMode !== "click") {
      openMode = mode;
    }
    if (wasClosed && mode === "hover") {
      hoveredOpenAt = Date.now();
    }
    renderMenuItems();
    wrap.classList.add("is-open");
    if (iconBtn) iconBtn.setAttribute("aria-expanded", "true");
  }

  function scheduleHoverClose() {
    if (openMode === "click") return;
    cancelHoverClose();
    hoverCloseTimer = setTimeout(() => {
      hoverCloseTimer = null;
      if (openMode === "hover") closeMenu();
    }, HOVER_CLOSE_DELAY_MS);
  }

  function syncTriggerTooltip() {
    if (!iconBtn) return;
    const ballHidden = !!ctx.getSettings?.()?.ballHidden;
    iconBtn.title = ballHidden
      ? "DouyinEX 快捷菜单（点击重新显示悬浮球）"
      : "DouyinEX 快捷菜单";
    iconBtn.setAttribute(
      "aria-label",
      ballHidden ? "DouyinEX 快捷工具栏，点击重新显示悬浮球" : "DouyinEX 快捷工具栏"
    );
  }

  function createToolbarElement() {
    const root = document.createElement("div");
    root.id = BTN_ID;
    root.className = "dyex-toolbar-trigger";
    root.setAttribute("data-dyex-panel-trigger", "1");

    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.className = "dyex-tb-icon-btn";
    trigger.setAttribute("data-dyex-panel-trigger", "1");
    trigger.setAttribute("aria-haspopup", "menu");
    trigger.setAttribute("aria-expanded", "false");
    trigger.setAttribute("aria-label", "DouyinEX 快捷工具栏");
    trigger.title = "DouyinEX 快捷菜单";
    trigger.innerHTML = BRAND_SVG;

    const dot = document.createElement("span");
    dot.className = "dyex-tb-active-dot";
    dot.setAttribute("aria-hidden", "true");
    trigger.appendChild(dot);

    const popover = document.createElement("div");
    popover.id = MENU_ID;
    popover.className = "dyex-tb-menu";
    popover.setAttribute("role", "menu");
    popover.setAttribute("data-dyex-panel-trigger", "1");

    const header = document.createElement("div");
    header.className = "dyex-tb-header";

    const title = document.createElement("span");
    title.className = "dyex-tb-title";
    title.textContent = "DouyinEX 快捷菜单";

    const count = document.createElement("span");
    count.className = "dyex-tb-count";

    header.append(title, count);

    const list = document.createElement("div");
    list.className = "dyex-tb-list";

    const footer = document.createElement("div");
    footer.className = "dyex-tb-footer";

    const openPanelBtn = document.createElement("button");
    openPanelBtn.type = "button";
    openPanelBtn.className = "dyex-tb-panel-btn";
    openPanelBtn.setAttribute("data-dyex-panel-trigger", "1");
    openPanelBtn.textContent = "打开完整设置面板";
    openPanelBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      ctx.eventBus?.emit?.("panel:toggle");
    });

    footer.appendChild(openPanelBtn);
    popover.append(header, list, footer);
    root.append(trigger, popover);

    // 悬停展开 / 离开延迟关闭
    root.addEventListener("mouseenter", () => {
      cancelHoverClose();
      if (!openMode) openMenu("hover");
    });
    root.addEventListener("mouseleave", () => {
      scheduleHoverClose();
    });

    // 点击按钮：若悬浮球已隐藏则优先恢复显示；否则支持钉住展开或收起（规避悬停刚展开就被点击瞬间关掉）
    trigger.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const wasBallHidden = !!ctx.getSettings?.()?.ballHidden;
      if (wasBallHidden) {
        ctx.setSetting?.("ballHidden", false);
        ctx.eventBus?.emit?.("panel:ball:show");
        syncTriggerTooltip();
        const isFull = !!(
          ctx.player?.getFullscreenState?.()?.isFullscreen ??
          ctx.player?.isFullscreen?.()
        );
        if (isFull) {
          ctx.eventBus?.emit?.("ui:toast", {
            message: "悬浮球已恢复，退出全屏后显示",
            type: "info",
            duration: 2400,
          });
        } else {
          closeMenu();
          return;
        }
      }
      if (!openMode) {
        openMenu("click");
      } else if (openMode === "hover") {
        if (Date.now() - hoveredOpenAt < 350) {
          openMenu("click");
        } else {
          closeMenu();
        }
      } else {
        closeMenu();
      }
    });

    // 严格阻止点击、双击、指针与滚轮事件冒泡至播放器舞台（防暂停、防双击全屏、防切房/误调音量）
    const stopBubble = (e) => {
      e.stopPropagation();
    };
    root.addEventListener("click", stopBubble);
    root.addEventListener("dblclick", stopBubble);
    root.addEventListener("mousedown", stopBubble);
    root.addEventListener("pointerdown", stopBubble);

    root.addEventListener(
      "wheel",
      (e) => {
        e.stopPropagation();
        if (!openMode) {
          e.preventDefault();
          return;
        }
        const canScroll = list.scrollHeight > list.clientHeight + 1;
        if (!canScroll) {
          e.preventDefault();
          return;
        }
        const atTop = list.scrollTop <= 0 && e.deltaY < 0;
        const atBottom = list.scrollTop + list.clientHeight >= list.scrollHeight - 1 && e.deltaY > 0;
        if (atTop || atBottom) {
          e.preventDefault();
        }
      },
      { passive: false }
    );

    wrap = root;
    iconBtn = trigger;
    menuEl = popover;
    listEl = list;
    countEl = count;
    syncTriggerTooltip();
    return root;
  }

  function attachObserverToBestContainer() {
    if (!enabled || disposed || typeof MutationObserver !== "function") return;
    const playerContainer = ctx.player?.getPlayerContainer?.() || document.querySelector(".douyin-player");
    const target = isElement(playerContainer)
      ? playerContainer
      : isElement(document.body)
        ? document.body
        : null;
    if (!target || target === observedContainer) return;

    if (observer) {
      try {
        observer.disconnect();
      } catch {}
    }
    observedContainer = target;
    observer = new MutationObserver(() => {
      if (disposed || !enabled) return;
      if (wrap?.isConnected && currentRightBar?.isConnected && currentRightBar.contains(wrap)) {
        return;
      }
      scheduleReinsert();
    });
    try {
      observer.observe(target, { childList: true, subtree: true });
    } catch {}
  }

  function ensureInjected() {
    if (disposed || !enabled) return false;

    const rightBar = document.querySelector(CONTROLS_RIGHT_SELECTOR);
    if (!isElement(rightBar)) {
      attachObserverToBestContainer();
      return false;
    }

    // 移除可能残留的重复节点
    const duplicates = document.querySelectorAll(`#${BTN_ID}`);
    for (const node of duplicates) {
      if (node !== wrap && isElement(node)) {
        try {
          node.remove();
        } catch {}
      }
    }

    if (!wrap) createToolbarElement();

    if (wrap.parentNode !== rightBar) {
      try {
        if (rightBar.firstChild) {
          rightBar.insertBefore(wrap, rightBar.firstChild);
        } else {
          rightBar.appendChild(wrap);
        }
      } catch {
        return false;
      }
    }

    currentRightBar = rightBar;
    syncTriggerTooltip();
    updateActiveDot();
    attachObserverToBestContainer();
    return true;
  }

  function scheduleReinsert() {
    if (reinsertScheduled || disposed || !enabled) return;
    reinsertScheduled = true;
    const run = () => {
      reinsertScheduled = false;
      if (!disposed && enabled) ensureInjected();
    };
    if (typeof requestAnimationFrame === "function") {
      requestAnimationFrame(run);
    } else {
      Promise.resolve().then(run);
    }
  }

  function teardownDom() {
    closeMenu();
    if (observer) {
      try {
        observer.disconnect();
      } catch {}
      observer = null;
      observedContainer = null;
    }
    currentRightBar = null;
    if (wrap && isElement(wrap)) {
      try {
        wrap.remove();
      } catch {}
    }
    wrap = null;
    iconBtn = null;
    menuEl = null;
    listEl = null;
    countEl = null;
    if (document.head) {
      ctx.styles?.removeStyle?.(document.head, STYLE_ID);
    }
  }

  function activate() {
    if (disposed || !enabled) return;
    if (document.head) {
      ctx.styles?.applyStyle?.(document.head, STYLE_ID, TOOLBAR_CSS);
    }
    if (!ensureInjected()) {
      ctx.waitFor?.(CONTROLS_RIGHT_SELECTOR, 15000, 300)?.then((bar) => {
        if (!disposed && enabled && isElement(bar)) {
          ensureInjected();
        }
      });
    }
  }

  // 外部点击与 Esc 收起悬浮菜单
  const onDocPointerDown = (e) => {
    if (!openMode || !wrap) return;
    const path = typeof e.composedPath === "function" ? e.composedPath() : [e.target];
    if (path.includes(wrap)) return;
    closeMenu();
  };

  const onDocKeyDown = (e) => {
    if (!openMode || e.defaultPrevented || e.isComposing) return;
    if (e.key === "Escape") {
      closeMenu();
    }
  };

  document.addEventListener("pointerdown", onDocPointerDown, { capture: true, signal });
  document.addEventListener("keydown", onDocKeyDown, { signal });

  // 监听配置变化，及时响应 showVideoToolbar 开关及其他模块状态切换
  ctx.onSettingChange?.((key, val) => {
    if (disposed) return;
    if (key === "showVideoToolbar") {
      enabled = !!val;
      if (enabled) activate();
      else teardownDom();
      return;
    }
    if (key === "ballHidden") {
      syncTriggerTooltip();
      return;
    }
    if (enabled && openMode) {
      renderMenuItems();
    } else if (enabled) {
      updateActiveDot();
    }
  });

  // 全屏切换时先收起菜单，防浮层停留在过渡位置
  const unsubFs = ctx.player?.onFullscreenChange?.(() => closeMenu(), { signal }) || (() => {});

  // 低频自愈巡检：应对 React 整棵替换 `.douyin-player` 的极端重渲染场景
  ctx.setInterval?.(() => {
    if (disposed || !enabled) return;
    if (!wrap?.isConnected || !currentRightBar?.isConnected || !currentRightBar.contains(wrap)) {
      ensureInjected();
    }
  }, 1500);

  if (enabled) {
    activate();
  }

  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    unsubFs();
    teardownDom();
  };

  ctx.onCleanup?.(cleanup);
  return cleanup;
}

export default defineModule({
  id: "video-toolbar",
  name: "播放器快捷工具栏",
  tab: "player",
  order: 5,
  routes: ["room"],
  settings: {
    showVideoToolbar: { type: "boolean", default: true },
  },
  panel: {
    id: "video-toolbar:panel",
    title: "播放器快捷工具栏",
    order: 5,
    render(container, ctx) {
      const ui = ctx.ui;
      const items = getRoomToolbarItems(ctx);

      const sw = ui.createSwitchRow({
        label: "显示播放器控制栏快捷菜单",
        desc: "在播放器右下角控制栏注入 DouyinEX 图标，悬停或点击快速调用各模块功能",
        key: "showVideoToolbar",
      });

      const hint = ui.createHint(
        items.length > 0
          ? `当前已汇聚 ${items.length} 项直播间快捷操作，悬停控制栏图标即可一键触发。`
          : "启用其他播放/画质/截图模块后，其快捷按钮会自动汇聚到此处。"
      );

      container.append(sw, hint);
    },
  },
  mount(ctx) {
    return mountVideoToolbar(ctx);
  },
});
