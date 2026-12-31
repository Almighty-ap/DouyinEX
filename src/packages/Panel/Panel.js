/**
 * DouyinEX v0.2.0 — Open Shadow DOM 5-Tab 声明式设置中心 + 悬浮球 + 全屏 Top Layer 托管 + Shadow Toast
 */

import panelCss from "./Panel.css";
import { PANEL_TABS } from "../../core/registry.js";
import { EVENTS } from "../../core/eventBus.js";
import { isElement } from "../../core/player.js";
import { createBoundUi } from "./ui.js";

const HOST_ID = "dyex-panel-host";
const STYLE_ID = "dyex-panel-style";
const LEGACY_TOAST_STYLE_ID = "dyex-toast-compat";
const RELEASES_URL = "https://github.com/Almighty-ap/DouyinEX/releases";
const MAX_TOASTS = 3;

const BALL_SVG = `<svg viewBox="0 0 108 108" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
<circle cx="54" cy="54" r="50" fill="#16161a"/><path d="M54 6a48 48 0 0 0-48 48h30a18 18 0 0 1 36 0h30A48 48 0 0 0 54 6z" fill="#fe2c55"/>
<circle cx="54" cy="54" r="18" fill="#fff" stroke="#16161a" stroke-width="6"/></svg>`;

const BALL_CLOSE_SVG = `<svg viewBox="0 0 12 12" xmlns="http://www.w3.org/2000/svg" aria-hidden="true"><path d="M3 3l6 6M9 3l-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" fill="none"/></svg>`;

// 仅针对 src/common/dom.js 旧版 toast() 的 Light DOM #dyex-toast ID 兜底样式，严禁含任何页面通用选择器
const LEGACY_TOAST_CSS = `#dyex-toast{position:fixed;left:50%;top:72px;transform:translateX(-50%);padding:8px 16px;border-radius:8px;background:rgba(18,18,24,.92);border:1px solid rgba(255,255,255,.14);color:#fff;font-size:13px;line-height:1.4;z-index:2147483647;opacity:0;pointer-events:none;transition:opacity .2s;box-shadow:0 8px 24px rgba(0,0,0,.45);}#dyex-toast.is-show{opacity:1;}#dyex-toast[data-type="success"]{background:rgba(21,128,61,.94);}#dyex-toast[data-type="error"]{background:rgba(185,28,28,.94);}#dyex-toast[data-type="warn"],#dyex-toast[data-type="warning"]{background:rgba(180,83,9,.94);}`;

let activeController = null;

function clamp(val, min, max) {
  return Math.min(Math.max(val, min), Math.max(min, max));
}

function extractTabFromPayload(payload) {
  if (typeof payload === "string" && payload.trim()) return payload.trim();
  if (payload && typeof payload === "object" && typeof payload.tab === "string" && payload.tab.trim()) {
    return payload.tab.trim();
  }
  return null;
}

function formatRouteBadge(route) {
  if (!route) return { text: "非房间页", isRoom: false };
  if (route.isRoom && route.webRid) return { text: `房间 ${route.webRid}`, isRoom: true };
  if (route.isRoom) return { text: "直播间", isRoom: true };
  if (route.type === "follow") return { text: "关注页", isRoom: false };
  if (route.type === "home") return { text: "首页", isRoom: false };
  if (route.type === "category") return { text: "分类页", isRoom: false };
  if (route.type === "search") return { text: "搜索页", isRoom: false };
  return { text: "非房间页", isRoom: false };
}

function getTargetMountParent(doc) {
  if (!doc) return null;
  const fsEl = doc.fullscreenElement || doc.webkitFullscreenElement || null;
  if (fsEl && isElement(fsEl) && fsEl.tagName !== "VIDEO" && fsEl.tagName !== "IFRAME") {
    return fsEl;
  }
  return doc.body || doc.documentElement || null;
}

function isExternalPanelTrigger(path) {
  for (const node of path) {
    if (!isElement(node)) continue;
    try {
      if (node.matches("[data-dyex-panel-trigger], #dyex-toolbar-btn, .dyex-toolbar-trigger")) {
        return true;
      }
    } catch {}
  }
  return false;
}

/** 快捷 Toast 辅助：优先路由至活跃 Shadow DOM Toast 容器 */
export function showToast(message, type = "info", duration = 2400) {
  if (activeController && typeof activeController.showToast === "function") {
    activeController.showToast(message, type, duration);
    return true;
  }
  return false;
}

/** 挂载 Open Shadow DOM 5-Tab 设置面板与悬浮球 */
export function mountPanel(ctx) {
  if (typeof document === "undefined") return null;

  // 若存在旧挂载实例先清理，防止热更或重挂载出现重复宿主
  if (activeController) {
    try {
      activeController.dispose();
    } catch {}
    activeController = null;
  }
  document.getElementById(HOST_ID)?.remove();

  const signal = ctx?.signal || null;
  const version = ctx?.version || "0.2.0";
  const tabs = Array.isArray(ctx?.registry?.getTabs?.())
    ? [...ctx.registry.getTabs()].sort((a, b) => (a.order ?? 100) - (b.order ?? 100))
    : [...PANEL_TABS];
  const validTabIds = new Set(tabs.map((t) => t.id));

  let activeTab = tabs[0]?.id || "player";
  let isOpen = false;
  let disposed = false;
  let currentRoute = ctx?.router?.getCurrentRoute?.() || ctx?.route || { type: "non-room", isRoom: false, webRid: null };
  let currentRoomEpoch = ctx?.lifecycle?.getRoomEpoch?.() ?? ctx?.roomEpoch ?? 1;
  let isFullscreen = !!ctx?.player?.getFullscreenState?.()?.isFullscreen;
  let isBallHidden = !!ctx?.getSettings?.()?.ballHidden;

  // 会话期保留折叠区块状态，防止切换 Tab 丢失展开偏好
  const collapsedState = new Map();
  let tabRenderController = null;
  let tabCleanups = [];
  const tabActiveTimeouts = new Set();
  const tabActiveIntervals = new Set();
  const toastTimers = new Set();
  let legacyToastStyleInjected = false;

  // ==================== 创建 Open Shadow DOM 宿主 ====================
  const host = document.createElement("div");
  host.id = HOST_ID;
  const shadowRoot = host.attachShadow({ mode: "open" });

  ctx?.styles?.applyStyle?.(shadowRoot, STYLE_ID, panelCss);

  function ensureLegacyToastStyle() {
    if (legacyToastStyleInjected || !document.head) return;
    if (document.getElementById("dyex-toast")) {
      ctx?.styles?.applyStyle?.(document.head, LEGACY_TOAST_STYLE_ID, LEGACY_TOAST_CSS);
      legacyToastStyleInjected = true;
    }
  }
  ensureLegacyToastStyle();

  const root = document.createElement("div");
  root.className = "dyex-root";

  // 悬浮球
  const ball = document.createElement("div");
  ball.id = "dyex-ball";
  ball.setAttribute("role", "button");
  ball.setAttribute("tabindex", "0");
  ball.setAttribute("aria-label", "打开或关闭 DouyinEX 设置面板");
  ball.setAttribute("aria-expanded", "false");
  ball.title = "DouyinEX 设置（可拖拽移动）";
  ball.innerHTML = BALL_SVG;

  const ballCloseBtn = document.createElement("button");
  ballCloseBtn.type = "button";
  ballCloseBtn.id = "dyex-ball-close";
  ballCloseBtn.className = "dyex-ball-close";
  ballCloseBtn.setAttribute("aria-label", "关闭悬浮球");
  ballCloseBtn.title = "关闭悬浮球（点击底栏 DouyinEX 图标可重新显示）";
  ballCloseBtn.innerHTML = BALL_CLOSE_SVG;
  ball.appendChild(ballCloseBtn);

  // 面板主壳
  const panel = document.createElement("div");
  panel.id = "dyex-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-label", "DouyinEX 设置面板");
  panel.setAttribute("aria-hidden", "true");

  // Header
  const header = document.createElement("header");
  header.className = "dyex-panel-header";

  const brand = document.createElement("div");
  brand.className = "dyex-panel-brand";

  const logo = document.createElement("span");
  logo.className = "dyex-panel-logo";
  logo.innerHTML = BALL_SVG;

  const titleEl = document.createElement("span");
  titleEl.className = "dyex-panel-title";
  titleEl.textContent = "DouyinEX";

  const routeBadge = document.createElement("span");
  routeBadge.className = "dyex-route-badge";

  brand.append(logo, titleEl, routeBadge);

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "dyex-close-btn";
  closeBtn.setAttribute("aria-label", "关闭设置面板");
  closeBtn.title = "关闭 (Esc)";
  closeBtn.textContent = "×";

  header.append(brand, closeBtn);

  // 5-Tab 导航栏
  const tabBar = document.createElement("nav");
  tabBar.className = "dyex-tabs";
  tabBar.setAttribute("role", "tablist");
  tabBar.setAttribute("aria-label", "功能分类");

  const tabButtons = new Map();
  for (const tab of tabs) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "dyex-tab";
    btn.dataset.tab = tab.id;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-selected", "false");
    btn.textContent = tab.label;
    btn.title = tab.label;
    btn.addEventListener("click", () => switchTab(tab.id));
    tabBar.appendChild(btn);
    tabButtons.set(tab.id, btn);
  }

  // 内容滚动区
  const bodyEl = document.createElement("div");
  bodyEl.className = "dyex-panel-body";
  bodyEl.setAttribute("role", "tabpanel");

  // Footer
  const footer = document.createElement("footer");
  footer.className = "dyex-panel-footer";

  const versionEl = document.createElement("span");
  versionEl.className = "dyex-footer-version";
  versionEl.textContent = `DouyinEX v${version}`;

  const releasesLink = document.createElement("a");
  releasesLink.className = "dyex-footer-link";
  releasesLink.href = RELEASES_URL;
  releasesLink.target = "_blank";
  releasesLink.rel = "noopener noreferrer";
  releasesLink.textContent = "GitHub Releases ↗";

  footer.append(versionEl, releasesLink);
  panel.append(header, tabBar, bodyEl, footer);

  // Shadow DOM Toast 容器
  const toastStack = document.createElement("div");
  toastStack.id = "dyex-toast-stack";
  toastStack.setAttribute("role", "status");
  toastStack.setAttribute("aria-live", "polite");

  root.append(ball, panel, toastStack);
  shadowRoot.appendChild(root);

  // ==================== Top Layer 挂载 & 全屏协同 ====================
  function syncHostParent() {
    if (disposed) return;
    const target = getTargetMountParent(document);
    if (!target) return;
    if (host.parentNode !== target) {
      try {
        target.appendChild(host);
      } catch {}
    }
  }

  function updateRouteBadge() {
    const info = formatRouteBadge(currentRoute);
    routeBadge.textContent = info.text;
    routeBadge.classList.toggle("is-room", info.isRoom);
  }

  function updateBallVisibility() {
    const shouldShow = !!currentRoute?.isRoom && !isFullscreen && !isBallHidden;
    ball.classList.toggle("is-hidden", !shouldShow);
    ball.setAttribute("aria-hidden", shouldShow ? "false" : "true");
    ball.setAttribute("tabindex", shouldShow ? "0" : "-1");
    ballCloseBtn.tabIndex = shouldShow ? 0 : -1;
    if (shouldShow) {
      applySavedBallPos();
      if (isOpen) positionPanel();
    }
  }

  function setBallHidden(next) {
    const nextVal = !!next;
    const changed = isBallHidden !== nextVal;
    isBallHidden = nextVal;
    if (typeof ctx?.setSetting === "function") {
      const stored = !!ctx?.getSettings?.()?.ballHidden;
      if (stored !== nextVal) {
        ctx.setSetting("ballHidden", nextVal);
      }
    }
    updateBallVisibility();
    return changed;
  }

  function hideBall({ notify = false } = {}) {
    if (disposed) return false;
    const changed = setBallHidden(true);
    if (changed && notify) {
      const toolbarEnabled = ctx?.getSettings?.()?.showVideoToolbar !== false;
      const tip = toolbarEnabled
        ? "悬浮球已隐藏，点击播放器底栏 DouyinEX 图标可重新显示"
        : "悬浮球已隐藏；当前未开启底栏图标，可按 Alt+P 打开设置恢复";
      showShadowToast(tip, "info", 2800);
    }
    return changed;
  }

  function showBall() {
    if (disposed) return false;
    return setBallHidden(false);
  }

  function positionPanel() {
    if (!isOpen || disposed) return;
    const vw = window.innerWidth || 1280;
    const vh = window.innerHeight || 720;
    const pw = Math.min(panel.offsetWidth || 420, vw - 24);
    const ph = Math.min(panel.offsetHeight || 500, vh - 32);

    const ballHidden = ball.classList.contains("is-hidden");
    const br = ballHidden ? { width: 0, height: 0, left: 0, right: 0, bottom: 0 } : ball.getBoundingClientRect();

    let left;
    let top;
    if (!ballHidden && (br.width > 0 || br.height > 0)) {
      const placeLeft = br.left + br.width / 2 > vw / 2;
      left = placeLeft
        ? clamp(br.left - pw - 12, 12, vw - pw - 12)
        : clamp(br.right + 12, 12, vw - pw - 12);
      top = clamp(br.bottom - ph, 16, vh - ph - 16);
    } else {
      left = clamp(vw - pw - 20, 12, vw - pw - 12);
      top = clamp(Math.round((vh - ph) / 2), 16, vh - ph - 16);
    }

    panel.style.left = `${Math.round(left)}px`;
    panel.style.top = `${Math.round(top)}px`;
    panel.style.right = "auto";
    panel.style.bottom = "auto";
  }

  function applySavedBallPos() {
    const pos = ctx?.getSettings?.()?.ballPos;
    if (!pos || typeof pos.left !== "number" || typeof pos.top !== "number") return;
    const bw = ball.offsetWidth || 42;
    const bh = ball.offsetHeight || 42;
    const left = clamp(pos.left, 8, (window.innerWidth || 1280) - bw - 8);
    const top = clamp(pos.top, 8, (window.innerHeight || 720) - bh - 8);
    ball.style.left = `${Math.round(left)}px`;
    ball.style.top = `${Math.round(top)}px`;
    ball.style.right = "auto";
    ball.style.bottom = "auto";
    if (isOpen) positionPanel();
  }

  // ==================== Shadow DOM Toast ====================
  function showShadowToast(message, type = "info", duration = 2400) {
    if (disposed) return;
    const text = message == null ? "" : String(message).trim();
    if (!text) return;

    syncHostParent();

    while (toastStack.childElementCount >= MAX_TOASTS) {
      toastStack.firstElementChild?.remove();
    }

    const item = document.createElement("div");
    item.className = "dyex-toast";
    item.dataset.type = type || "info";
    item.textContent = text;
    toastStack.appendChild(item);

    requestAnimationFrame(() => {
      if (item.isConnected) item.classList.add("is-show");
    });

    const ms = Math.max(800, Number(duration) || 2400);
    const hideTimer = setTimeout(() => {
      toastTimers.delete(hideTimer);
      item.classList.remove("is-show");
      const removeTimer = setTimeout(() => {
        toastTimers.delete(removeTimer);
        item.remove();
      }, 220);
      toastTimers.add(removeTimer);
    }, ms);
    toastTimers.add(hideTimer);
  }

  // ==================== 声明式 Tab 区块渲染 ====================
  function clearTabRender() {
    if (tabRenderController) {
      try {
        tabRenderController.abort();
      } catch {}
      tabRenderController = null;
    }
    for (const id of tabActiveTimeouts) clearTimeout(id);
    tabActiveTimeouts.clear();
    for (const id of tabActiveIntervals) clearInterval(id);
    tabActiveIntervals.clear();
    while (tabCleanups.length) {
      const fn = tabCleanups.pop();
      try {
        fn();
      } catch {}
    }
    bodyEl.replaceChildren();
  }

  function registerTabCleanup(fn) {
    if (typeof fn !== "function") return;
    if (!tabRenderController || tabRenderController.signal.aborted) {
      try {
        fn();
      } catch {}
      return;
    }
    tabCleanups.push(fn);
  }

  function buildSectionContext(section, tabSignal) {
    const storageSvc = ctx?.storage;

    const scopedOnSettingChange = (fn) => {
      if (!storageSvc?.onSettingChange) return () => {};
      const off = storageSvc.onSettingChange(fn);
      registerTabCleanup(off);
      return off;
    };

    const scopedSetInterval = (fn, ms) => {
      if (tabSignal.aborted) return null;
      const id = setInterval(() => {
        if (tabSignal.aborted) {
          tabActiveIntervals.delete(id);
          clearInterval(id);
          return;
        }
        fn();
      }, ms);
      tabActiveIntervals.add(id);
      return id;
    };

    const scopedClearInterval = (id) => {
      if (id === null || id === undefined) return;
      tabActiveIntervals.delete(id);
      clearInterval(id);
    };

    const scopedSetTimeout = (fn, ms) => {
      if (tabSignal.aborted) return null;
      const id = setTimeout(() => {
        tabActiveTimeouts.delete(id);
        if (tabSignal.aborted) return;
        fn();
      }, ms);
      tabActiveTimeouts.add(id);
      return id;
    };

    const scopedClearTimeout = (id) => {
      if (id === null || id === undefined) return;
      tabActiveTimeouts.delete(id);
      clearTimeout(id);
    };

    const scopedWaitFor = (selector, timeout = 10000, interval = 250) => {
      if (tabSignal.aborted || typeof document === "undefined") return Promise.resolve(null);
      const existing = document.querySelector(selector);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve) => {
        let settled = false;
        const done = (val) => {
          if (settled) return;
          settled = true;
          clearInterval(t);
          clearTimeout(end);
          tabSignal.removeEventListener("abort", onAbort);
          resolve(val);
        };
        const onAbort = () => done(null);
        tabSignal.addEventListener("abort", onAbort, { once: true });
        const t = setInterval(() => {
          if (tabSignal.aborted) return done(null);
          const el = document.querySelector(selector);
          if (el) done(el);
        }, interval);
        const end = setTimeout(() => done(document.querySelector(selector) || null), timeout);
      });
    };

    const sectionCtx = {
      ...ctx,
      moduleId: section.moduleId,
      sectionId: section.id,
      route: currentRoute,
      webRid: currentRoute?.webRid || null,
      roomEpoch: ctx?.lifecycle?.getRoomEpoch?.() ?? currentRoomEpoch,
      signal: tabSignal,
      getSettings: () => storageSvc?.getSettings?.() || {},
      setSetting: (k, v) => storageSvc?.setSetting?.(k, v),
      setSettings: (patch) => storageSvc?.setSettings?.(patch),
      onSettingChange: scopedOnSettingChange,
      onCleanup: registerTabCleanup,
      waitFor: scopedWaitFor,
      setInterval: scopedSetInterval,
      clearInterval: scopedClearInterval,
      setTimeout: scopedSetTimeout,
      clearTimeout: scopedClearTimeout,
      toast: showShadowToast,
      panel: {
        open,
        close,
        toggle,
        switchTab,
        refresh,
        showBall,
        hideBall,
        isBallHidden: () => isBallHidden,
        isOpen: () => isOpen,
        getActiveTab: () => activeTab,
        shadowRoot,
      },
    };
    sectionCtx.ui = createBoundUi(sectionCtx);
    return sectionCtx;
  }

  function handleRenderResult(ret, container, tabSignal) {
    if (!ret) return;
    if (typeof ret === "function") {
      registerTabCleanup(ret);
      return;
    }
    if (typeof ret.dispose === "function") {
      registerTabCleanup(() => ret.dispose());
      return;
    }
    if (ret.nodeType && !ret.parentNode) {
      container.appendChild(ret);
      return;
    }
    if (typeof ret.then === "function") {
      ret
        .then((resolved) => {
          if (tabSignal.aborted) {
            if (typeof resolved === "function") resolved();
            else if (resolved && typeof resolved.dispose === "function") resolved.dispose();
            return;
          }
          handleRenderResult(resolved, container, tabSignal);
        })
        .catch(() => {});
    }
  }

  function updateTabButtons() {
    for (const [id, btn] of tabButtons.entries()) {
      const active = id === activeTab;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    }
  }

  function renderActiveTab() {
    if (disposed) return;
    clearTabRender();
    updateTabButtons();

    tabRenderController = new AbortController();
    const tabSignal = tabRenderController.signal;

    const sections = ctx?.registry?.getPanelSections?.(activeTab) || [];
    let renderedCount = 0;

    for (const section of sections) {
      const sectionCtx = buildSectionContext(section, tabSignal);
      if (typeof section.when === "function") {
        try {
          if (!section.when(sectionCtx)) continue;
        } catch {
          continue;
        }
      }

      const card = document.createElement("section");
      card.className = "dyex-section";
      card.dataset.sectionId = section.id;
      card.dataset.moduleId = section.moduleId;

      const isCollapsible = !!section.collapsible;
      if (isCollapsible) {
        card.classList.add("is-collapsible");
        const isCollapsed = collapsedState.has(section.id)
          ? collapsedState.get(section.id)
          : !!section.defaultCollapsed;
        card.classList.toggle("is-collapsed", isCollapsed);
      }

      const showTitle = !section.hideTitle && typeof section.title === "string" && section.title.trim().length > 0;
      if (showTitle || isCollapsible) {
        const secHeader = document.createElement("div");
        secHeader.className = "dyex-section-header";

        const secTitle = document.createElement("h3");
        secTitle.className = "dyex-section-title";

        if (isCollapsible) {
          const arrow = document.createElement("span");
          arrow.className = "dyex-collapse-arrow";
          arrow.textContent = "▸";
          secTitle.appendChild(arrow);
        }

        const titleText = document.createElement("span");
        titleText.textContent = section.title || section.moduleId;
        secTitle.appendChild(titleText);
        secHeader.appendChild(secTitle);

        if (isCollapsible) {
          secHeader.addEventListener("click", () => {
            const nextCollapsed = !card.classList.contains("is-collapsed");
            card.classList.toggle("is-collapsed", nextCollapsed);
            collapsedState.set(section.id, nextCollapsed);
            if (isOpen) requestAnimationFrame(positionPanel);
          });
        }

        card.appendChild(secHeader);
      }

      const descText = section.description || section.desc || "";
      if (descText) {
        const descEl = document.createElement("p");
        descEl.className = "dyex-desc";
        descEl.textContent = descText;
        card.appendChild(descEl);
      }

      const secBody = document.createElement("div");
      secBody.className = "dyex-section-body";
      card.appendChild(secBody);
      // 先挂载卡片至文档树，确保 section.render 执行期 container.isConnected === true
      bodyEl.appendChild(card);

      if (typeof section.render === "function") {
        try {
          const ret = section.render(secBody, sectionCtx);
          handleRenderResult(ret, secBody, tabSignal);
        } catch (err) {
          const errBox = document.createElement("div");
          errBox.className = "dyex-error-box";
          errBox.textContent = `模块渲染失败 (${section.moduleId}): ${err?.message || String(err)}`;
          secBody.replaceChildren(errBox);
        }
      }

      renderedCount += 1;
    }

    if (renderedCount === 0) {
      const empty = document.createElement("div");
      empty.className = "dyex-empty";
      empty.textContent = "当前分组暂无可配置模块";
      bodyEl.appendChild(empty);
    }

    bodyEl.scrollTop = 0;
    if (isOpen) {
      requestAnimationFrame(() => positionPanel());
    }
  }

  // ==================== 开关与切换控制 ====================
  function emitPanelState() {
    ctx?.eventBus?.emit?.("panel:state", { open: isOpen, tab: activeTab });
  }

  function switchTab(tabId) {
    if (!tabId || !validTabIds.has(tabId)) return;
    if (activeTab === tabId && isOpen && bodyEl.childElementCount > 0) return;
    activeTab = tabId;
    if (isOpen) {
      renderActiveTab();
      emitPanelState();
    } else {
      updateTabButtons();
    }
  }

  function open(tabId = null) {
    if (disposed) return;
    if (tabId && validTabIds.has(tabId)) {
      activeTab = tabId;
    }
    syncHostParent();
    const wasOpen = isOpen;
    isOpen = true;
    panel.classList.add("is-open");
    panel.setAttribute("aria-hidden", "false");
    ball.classList.add("is-active");
    ball.setAttribute("aria-expanded", "true");
    renderActiveTab();
    positionPanel();
    if (!wasOpen || tabId) emitPanelState();
  }

  function close() {
    if (disposed || !isOpen) return;
    isOpen = false;
    panel.classList.remove("is-open");
    panel.setAttribute("aria-hidden", "true");
    ball.classList.remove("is-active");
    ball.setAttribute("aria-expanded", "false");
    clearTabRender();
    emitPanelState();
  }

  function toggle(tabId = null) {
    if (disposed) return;
    if (!isOpen) {
      open(tabId);
      return;
    }
    if (tabId && validTabIds.has(tabId) && tabId !== activeTab) {
      switchTab(tabId);
      return;
    }
    close();
  }

  function refresh(tabId = null) {
    if (disposed || !isOpen) return;
    if (tabId && tabId !== activeTab) return;
    renderActiveTab();
  }

  // ==================== 悬浮球拖拽 & 点击/键盘无障碍 ====================
  let dragStartX = 0;
  let dragStartY = 0;
  let dragStartLeft = 0;
  let dragStartTop = 0;
  let dragPointerId = null;
  let dragging = false;
  let justDragged = false;
  let justDraggedTimer = null;

  const clearJustDragged = () => {
    justDragged = false;
    if (justDraggedTimer) {
      clearTimeout(justDraggedTimer);
      justDraggedTimer = null;
    }
  };

  const detachDragWindowListeners = () => {
    window.removeEventListener("pointermove", onBallPointerMove);
    window.removeEventListener("pointerup", finishBallPointer);
    window.removeEventListener("pointercancel", cancelBallDrag);
    window.removeEventListener("blur", cancelBallDrag);
  };

  const cancelBallDrag = (e) => {
    if (dragPointerId === null) return;
    if (e && typeof e.pointerId === "number" && dragPointerId !== e.pointerId) return;
    const pid = dragPointerId;
    dragPointerId = null;
    dragging = false;
    ball.classList.remove("is-dragging");
    detachDragWindowListeners();
    try {
      ball.releasePointerCapture(pid);
    } catch {}
  };

  const finishBallPointer = (e) => {
    if (dragPointerId === null) return;
    if (e && typeof e.pointerId === "number" && dragPointerId !== e.pointerId) return;
    const pid = dragPointerId;
    dragPointerId = null;
    detachDragWindowListeners();
    try {
      ball.releasePointerCapture(pid);
    } catch {}
    if (dragging) {
      ball.classList.remove("is-dragging");
      const r = ball.getBoundingClientRect();
      ctx?.setSetting?.("ballPos", { left: Math.round(r.left), top: Math.round(r.top) });
      dragging = false;
      justDragged = true;
      if (justDraggedTimer) clearTimeout(justDraggedTimer);
      justDraggedTimer = setTimeout(() => {
        justDragged = false;
        justDraggedTimer = null;
      }, 150);
    }
  };

  const onBallPointerMove = (e) => {
    if (dragPointerId !== e.pointerId) return;
    if (e.pointerType === "mouse" && typeof e.buttons === "number" && (e.buttons & 1) === 0) {
      finishBallPointer(e);
      return;
    }
    const dx = e.clientX - dragStartX;
    const dy = e.clientY - dragStartY;
    if (!dragging && Math.hypot(dx, dy) > 4) {
      dragging = true;
      ball.classList.add("is-dragging");
    }
    if (!dragging) return;
    const bw = ball.offsetWidth || 42;
    const bh = ball.offsetHeight || 42;
    const left = clamp(dragStartLeft + dx, 8, (window.innerWidth || 1280) - bw - 8);
    const top = clamp(dragStartTop + dy, 8, (window.innerHeight || 720) - bh - 8);
    ball.style.left = `${Math.round(left)}px`;
    ball.style.top = `${Math.round(top)}px`;
    ball.style.right = "auto";
    ball.style.bottom = "auto";
    if (isOpen) positionPanel();
  };

  const isBallCloseTarget = (target) => {
    if (!target) return false;
    if (target === ballCloseBtn) return true;
    try {
      return typeof target.closest === "function" && !!target.closest("#dyex-ball-close");
    } catch {
      return false;
    }
  };

  ballCloseBtn.addEventListener("pointerdown", (e) => {
    e.stopPropagation();
  });

  ballCloseBtn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (disposed || isBallHidden) return;
    hideBall({ notify: true });
  });

  ballCloseBtn.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
      e.stopPropagation();
    }
  });

  ball.addEventListener("pointerdown", (e) => {
    if (e.button !== 0 || isBallCloseTarget(e.target)) return;
    clearJustDragged();
    const r = ball.getBoundingClientRect();
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    dragStartLeft = r.left;
    dragStartTop = r.top;
    dragPointerId = e.pointerId;
    dragging = false;
    window.addEventListener("pointermove", onBallPointerMove);
    window.addEventListener("pointerup", finishBallPointer);
    window.addEventListener("pointercancel", cancelBallDrag);
    window.addEventListener("blur", cancelBallDrag);
    try {
      ball.setPointerCapture(e.pointerId);
    } catch {}
  });

  ball.addEventListener("pointermove", onBallPointerMove);
  ball.addEventListener("pointerup", finishBallPointer);
  ball.addEventListener("pointercancel", cancelBallDrag);
  ball.addEventListener("lostpointercapture", finishBallPointer);

  ball.addEventListener("click", (e) => {
    if (isBallCloseTarget(e.target)) return;
    if (justDragged) {
      clearJustDragged();
      e.preventDefault();
      return;
    }
    toggle();
  });

  ball.addEventListener("keydown", (e) => {
    if (e.target !== ball) return;
    if (e.defaultPrevented || e.isComposing || e.repeat) return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === "Enter" || e.key === " " || e.key === "Spacebar") {
      e.preventDefault();
      e.stopPropagation();
      toggle();
    }
  });

  // ==================== 全局事件与关闭交互 ====================
  closeBtn.addEventListener("click", () => close());

  // 防止面板内滚轮穿透触发抖音切房或音量滚轮
  panel.addEventListener("wheel", (e) => e.stopPropagation(), { passive: true });

  const onResize = () => {
    applySavedBallPos();
    if (isOpen) positionPanel();
  };
  window.addEventListener("resize", onResize);

  const onKeyDown = (e) => {
    if (!isOpen || e.defaultPrevented || e.isComposing) return;
    if (e.key === "Escape") {
      close();
    }
  };
  document.addEventListener("keydown", onKeyDown);

  const onOutsidePointerDown = (e) => {
    if (!isOpen) return;
    const path = typeof e.composedPath === "function" ? e.composedPath() : [e.target];
    if (path.includes(panel) || path.includes(ball) || path.includes(host)) return;
    if (isExternalPanelTrigger(path)) return;
    close();
  };
  document.addEventListener("pointerdown", onOutsidePointerDown, true);

  // ==================== 全屏与路由事件总线（修复 BUG-8：零轮询） ====================
  let wasFullscreen = isFullscreen;
  const handleFullscreenState = (state) => {
    if (disposed) return;
    syncHostParent();
    const nowFull = !!state?.isFullscreen;
    if (nowFull && !wasFullscreen) {
      close();
    }
    wasFullscreen = nowFull;
    isFullscreen = nowFull;
    updateBallVisibility();
    if (!nowFull) {
      applySavedBallPos();
      if (isOpen) positionPanel();
    }
  };

  const onNativeFsChange = () => {
    syncHostParent();
    const state = ctx?.player?.getFullscreenState?.() || {
      isFullscreen: !!(document.fullscreenElement || document.webkitFullscreenElement),
    };
    handleFullscreenState(state);
  };

  const unsubFs = ctx?.player?.onFullscreenChange?.(handleFullscreenState, { signal }) || (() => {});
  document.addEventListener("fullscreenchange", onNativeFsChange);
  document.addEventListener("webkitfullscreenchange", onNativeFsChange);

  const unsubRoute =
    ctx?.eventBus?.on?.(
      EVENTS.ROUTE_CHANGE,
      ({ route, roomEpoch } = {}) => {
        const wasRoom = !!currentRoute?.isRoom;
        if (route) currentRoute = route;
        if (roomEpoch !== undefined) currentRoomEpoch = roomEpoch;
        updateRouteBadge();
        updateBallVisibility();
        if (wasRoom && !currentRoute?.isRoom && isOpen) {
          close();
        } else if (isOpen) {
          renderActiveTab();
        }
      },
      { signal }
    ) || (() => {});

  const unsubBallSetting =
    ctx?.onSettingChange?.((key, val) => {
      if (key === "ballPos") applySavedBallPos();
      else if (key === "ballHidden") {
        isBallHidden = !!val;
        updateBallVisibility();
      }
    }) || (() => {});

  const unsubOpen =
    ctx?.eventBus?.on?.("panel:open", (payload) => open(extractTabFromPayload(payload)), { signal }) ||
    (() => {});
  const unsubClose =
    ctx?.eventBus?.on?.("panel:close", () => close(), { signal }) || (() => {});
  const unsubToggle =
    ctx?.eventBus?.on?.("panel:toggle", (payload) => toggle(extractTabFromPayload(payload)), { signal }) ||
    (() => {});
  const unsubRefresh =
    ctx?.eventBus?.on?.("panel:refresh", (payload) => refresh(extractTabFromPayload(payload)), { signal }) ||
    (() => {});
  const unsubShowBall =
    ctx?.eventBus?.on?.("panel:ball:show", () => showBall(), { signal }) || (() => {});
  const unsubHideBall =
    ctx?.eventBus?.on?.("panel:ball:hide", () => hideBall(), { signal }) || (() => {});
  const unsubToast =
    ctx?.eventBus?.on?.(
      "ui:toast",
      (payload) => {
        if (typeof payload === "string") {
          showShadowToast(payload);
        } else if (payload && typeof payload === "object") {
          showShadowToast(
            payload.message ?? payload.msg ?? payload.text ?? "",
            payload.type || "info",
            payload.duration
          );
        }
      },
      { signal }
    ) || (() => {});

  // 初始挂载与状态同步
  syncHostParent();
  updateTabButtons();
  updateRouteBadge();
  updateBallVisibility();
  applySavedBallPos();

  function dispose() {
    if (disposed) return;
    disposed = true;
    cancelBallDrag();
    clearJustDragged();
    clearTabRender();
    for (const t of toastTimers) clearTimeout(t);
    toastTimers.clear();

    window.removeEventListener("resize", onResize);
    document.removeEventListener("keydown", onKeyDown);
    document.removeEventListener("pointerdown", onOutsidePointerDown, true);
    document.removeEventListener("fullscreenchange", onNativeFsChange);
    document.removeEventListener("webkitfullscreenchange", onNativeFsChange);

    unsubFs();
    unsubRoute();
    unsubBallSetting();
    unsubOpen();
    unsubClose();
    unsubToggle();
    unsubRefresh();
    unsubShowBall();
    unsubHideBall();
    unsubToast();

    ctx?.styles?.removeStyle?.(shadowRoot, STYLE_ID);
    if (legacyToastStyleInjected && document.head) {
      ctx?.styles?.removeStyle?.(document.head, LEGACY_TOAST_STYLE_ID);
      legacyToastStyleInjected = false;
    }
    host.remove();
    if (activeController === controller) activeController = null;
  }

  const controller = {
    open,
    close,
    toggle,
    switchTab,
    refresh,
    showBall,
    hideBall,
    isBallHidden: () => isBallHidden,
    showToast: showShadowToast,
    isOpen: () => isOpen,
    getActiveTab: () => activeTab,
    shadowRoot,
    host,
    dispose,
  };

  activeController = controller;
  return controller;
}
