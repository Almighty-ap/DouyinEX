import { win } from "../../common/env.js";
import { toast } from "../../common/dom.js";
import { EVENTS } from "../../core/eventBus.js";
import { isElement } from "../../core/player.js";
import {
  eventToCombo as coreEventToCombo,
  rebindHotkey as coreRebindHotkey,
  findHotkeyConflicts as coreFindHotkeyConflicts,
} from "../../core/hotkey.js";
import {
  DEFAULT_HOTKEYS,
  normalizeHotkeyCombo,
  normalizeHotkeyOverrides,
  isDouyinNativeCollision,
  detectHotkeyConflicts,
} from "../../lib/hotkeyConfig.js";

const HOTKEY_STYLE_ID = "dyex-hotkey-settings";

const HOTKEY_PANEL_CSS = `
.dyex-hk-banner {
  padding: 7px 10px;
  border-radius: 7px;
  font-size: 11.5px;
  line-height: 1.45;
  background: rgba(239, 68, 68, 0.14);
  border: 1px solid rgba(239, 68, 68, 0.42);
  color: #fca5a5;
}
.dyex-hk-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.dyex-hk-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 7px 9px;
  border-radius: 8px;
  background: rgba(255, 255, 255, 0.03);
  border: 1px solid rgba(255, 255, 255, 0.07);
  transition: border-color 0.14s ease, background 0.14s ease;
}
.dyex-hk-item.is-conflict {
  background: rgba(239, 68, 68, 0.09);
  border-color: rgba(239, 68, 68, 0.48);
}
.dyex-hk-item.is-native-warn {
  border-color: rgba(245, 158, 11, 0.45);
}
.dyex-hk-meta {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1 1 auto;
}
.dyex-hk-title {
  font-size: 12.5px;
  font-weight: 500;
  color: var(--dyex-text, #f3f4f6);
  line-height: 1.35;
}
.dyex-hk-sub {
  font-size: 11px;
  color: var(--dyex-text-sub, #a1a1aa);
  line-height: 1.35;
}
.dyex-hk-warn {
  font-size: 11px;
  color: #fca5a5;
  line-height: 1.35;
}
.dyex-hk-warn.is-native {
  color: #fcd34d;
}
.dyex-hk-actions {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}
.dyex-hk-keybtn {
  min-width: 82px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  font-size: 11.5px;
  padding: 4px 8px;
}
.dyex-hk-keybtn.is-empty {
  color: var(--dyex-text-muted, #71717a);
  font-family: inherit;
}
.dyex-hk-keybtn.is-recording {
  background: var(--dyex-accent-soft, rgba(254, 44, 85, 0.18));
  border-color: var(--dyex-accent, #fe2c55);
  color: #ffffff;
  font-family: inherit;
  box-shadow: 0 0 0 2px rgba(254, 44, 85, 0.25);
}
.dyex-hk-keybtn.is-conflict {
  border-color: rgba(239, 68, 68, 0.65);
  color: #fecaca;
}
.dyex-hk-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 2px;
}
`;

function emitToast(services, message, type = "info") {
  if (services?.eventBus?.listenerCount?.("ui:toast") > 0) {
    services.eventBus.emit("ui:toast", { message, msg: message, text: message, type });
    return;
  }
  toast(message, type);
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
      try {
        el.click();
        return true;
      } catch {}
    }
  }
  return false;
}

function isRoomAvailable(services) {
  if (services?.router?.getCurrentRoute?.()?.isRoom) return true;
  if (typeof document === "undefined") return false;
  return Boolean(document.querySelector(".douyin-player, [data-e2e='living-container']"));
}

/* ==================== 内置 7 组安全 Alt+* 快捷键执行器 ==================== */

function findWebFullButton(wantExit = false) {
  if (typeof document === "undefined") return null;
  const pattern = wantExit ? /^退出网页全屏$/ : /^网页全屏$/;
  const tips = Array.from(document.querySelectorAll(".douyin-player *")).filter(
    (el) => el.children.length === 0 && pattern.test(el.textContent.trim())
  );
  const tip = tips[0];
  if (!tip) return null;
  const slot = tip.closest("slot") || tip.parentElement?.parentElement?.parentElement;
  const svgIcon = slot ? slot.querySelector("svg")?.parentElement : null;
  return svgIcon || tip.closest("div[class*='douyin-player'], div");
}

function findFullButton() {
  if (typeof document === "undefined") return null;
  const root = document.querySelector(".douyin-player-fullscreen");
  if (root) {
    return root.querySelector("svg") || root.querySelector(".douyin-player-icon") || root;
  }
  const tips = Array.from(document.querySelectorAll(".douyin-player *")).filter(
    (el) => el.children.length === 0 && /^(进入|退出)?全屏(\s*\(H\))?$/i.test(el.textContent.trim())
  );
  const tip = tips[0];
  if (!tip) return null;
  const slot = tip.closest("slot") || tip.parentElement?.parentElement?.parentElement;
  return (slot && slot.querySelector("svg")) || tip.closest("div[class*='douyin-player'], div");
}

function handleToggleWebFull(services) {
  if (!isRoomAvailable(services)) return;
  const exitBtn = findWebFullButton(true);
  if (exitBtn && triggerClick(exitBtn)) {
    emitToast(services, "已退出网页全屏", "info");
    return;
  }
  const enterBtn = findWebFullButton(false);
  if (enterBtn && triggerClick(enterBtn)) {
    emitToast(services, "已进入网页全屏", "info");
    return;
  }
  emitToast(services, "未检测到网页全屏按钮", "info");
}

function handleToggleFullscreen(services) {
  if (!isRoomAvailable(services)) return;
  const proxy = services?.player?.getPlayerProxy?.();
  const isFull =
    services?.player?.isFullscreen?.() ||
    Boolean(document.fullscreenElement || document.webkitFullscreenElement);

  if (isFull) {
    if (proxy && typeof proxy.exitFullscreen === "function") {
      try {
        proxy.exitFullscreen();
        emitToast(services, "已退出完全全屏", "info");
        return;
      } catch {}
    }
    if (services?.player?.isSoftFullscreen?.()) {
      services.player.setSoftFullscreen(false, services.eventBus);
    }
    if (document.fullscreenElement && typeof document.exitFullscreen === "function") {
      document.exitFullscreen().catch(() => {});
    } else if (document.webkitFullscreenElement && typeof document.webkitExitFullscreen === "function") {
      document.webkitExitFullscreen();
    }
    emitToast(services, "已退出完全全屏", "info");
    return;
  }

  const btn = findFullButton();
  if (btn && triggerClick(btn)) {
    emitToast(services, "已切换完全全屏", "info");
    return;
  }
  if (proxy && typeof proxy.requestFullscreen === "function") {
    try {
      proxy.requestFullscreen();
      emitToast(services, "已进入完全全屏", "info");
      return;
    } catch {}
  }
  const container = services?.player?.getPlayerContainer?.();
  if (container && typeof container.requestFullscreen === "function") {
    container.requestFullscreen().catch(() => {});
    emitToast(services, "已进入完全全屏", "info");
    return;
  }
  emitToast(services, "未检测到全屏入口", "info");
}

const QUALITY_TIER_PATTERNS = {
  origin: /原画/,
  uhd: /蓝光|超清/,
  hd: /高清/,
  sd: /标清/,
  ld: /流畅/,
};

function handleApplyQuality(services) {
  if (!isRoomAvailable(services)) return;
  if (services?.eventBus?.listenerCount?.("quality:apply") > 0) {
    services.eventBus.emit("quality:apply");
    return;
  }

  const current = document.querySelector('[data-e2e="quality"]');
  const selector = document.querySelector('[data-e2e="quality-selector"]');
  if (!current || !selector) {
    emitToast(services, "未检测到画质菜单", "info");
    return;
  }

  const isLoginGated = (el) =>
    Array.from(el.parentElement?.children || []).some(
      (sib) => sib !== el && sib.textContent.includes("登录即享")
    );

  const options = Array.from(selector.querySelectorAll("div")).filter(
    (el) =>
      el.children.length === 0 &&
      /原画|蓝光|超清|高清|标清|流畅/.test(el.textContent) &&
      !isLoginGated(el)
  );
  if (!options.length) {
    emitToast(services, "当前无可用免登录画质档位", "info");
    return;
  }

  const settings = services?.storage?.getSettings?.() || {};
  const preferred = String(settings.preferredQuality || "highest").toLowerCase();
  const preferredRe = QUALITY_TIER_PATTERNS[preferred] || null;

  const target =
    (preferredRe && options.find((el) => preferredRe.test(el.textContent))) || options[0];
  const targetText = target.textContent.trim();
  const currentText = current.textContent.trim();

  if (targetText === currentText) {
    emitToast(services, `当前已是目标画质（${currentText}）`, "info");
    return;
  }
  triggerClick(target);
  emitToast(services, `已切换画质：${targetText}`, "success");
}

function handleSyncLive(services) {
  if (!isRoomAvailable(services)) return;
  if (services?.eventBus?.listenerCount?.("sync:now") > 0) {
    services.eventBus.emit("sync:now");
    return;
  }

  const proxy = services?.player?.getPlayerProxy?.();
  if (proxy && typeof proxy.refresh === "function") {
    try {
      proxy.refresh();
      emitToast(services, "已同步至直播最新画面", "success");
      return;
    } catch {}
  }

  const left = document.querySelector(".douyin-player-controls-left");
  if (left) {
    const byText = Array.from(left.children).find((el) =>
      (el.textContent || "").trim().startsWith("刷新")
    );
    const slot = byText || (left.children[1]?.querySelector("svg") ? left.children[1] : null);
    const icon = slot && (slot.querySelector("svg") || slot);
    if (icon && triggerClick(icon)) {
      emitToast(services, "已同步至直播最新画面", "success");
      return;
    }
  }

  const video =
    services?.player?.getVideo?.() || document.querySelector(".douyin-player video");
  if (video && video.buffered && video.buffered.length > 0) {
    try {
      video.currentTime = video.buffered.end(video.buffered.length - 1);
      emitToast(services, "已同步至直播最新缓冲", "success");
      return;
    } catch {}
  }
  emitToast(services, "当前无可用直播流", "info");
}

function handleToggleMute(services) {
  if (!isRoomAvailable(services)) return;
  const video =
    services?.player?.getVideo?.() ||
    document.querySelector(".douyin-player video") ||
    document.querySelector("video");
  if (!video) {
    emitToast(services, "未找到播放器视频元素", "info");
    return;
  }
  video.muted = !video.muted;
  if (!video.muted && video.volume === 0) {
    try {
      video.volume = 0.5;
    } catch {}
  }
  emitToast(services, video.muted ? "已静音" : "已取消静音", "info");
}

function handleToggleSimpleMode(services) {
  const storage = services?.storage;
  if (!storage || typeof storage.getSettings !== "function") return;
  const next = !storage.getSettings().simpleMode;
  storage.setSetting("simpleMode", next);
  emitToast(services, next ? "已开启简洁模式" : "已关闭简洁模式", "info");
}

const BUILTIN_HANDLERS = {
  "dyex:panel-toggle": (services) => services?.eventBus?.emit?.("panel:toggle"),
  "dyex:toggle-web-full": handleToggleWebFull,
  "dyex:toggle-fullscreen": handleToggleFullscreen,
  "dyex:apply-quality": handleApplyQuality,
  "dyex:sync-live": handleSyncLive,
  "dyex:toggle-mute": handleToggleMute,
  "dyex:toggle-simple-mode": handleToggleSimpleMode,
};

/** 供 `module.js` 声明的内置安全 `Alt+*` 快捷键数组 */
export const BUILTIN_HOTKEY_SPECS = DEFAULT_HOTKEYS.map((item) => ({
  id: item.id,
  defaultKey: item.defaultKey,
  label: item.label,
  description: item.description,
  order: item.order,
  handler: BUILTIN_HANDLERS[item.id],
}));

/* ==================== 快捷键管理器适配与覆盖同步 ==================== */

function getLiveBindings(ctx) {
  const hk = ctx?.hotkey;
  if (typeof hk?.getBindings === "function") return hk.getBindings();
  if (typeof hk?.list === "function") return hk.list();
  return [];
}

function callRebind(ctx, id, combo) {
  const hk = ctx?.hotkey;
  if (typeof hk?.rebind === "function") return hk.rebind(id, combo);
  if (typeof hk?.rebindHotkey === "function") return hk.rebindHotkey(id, combo);
  return coreRebindHotkey(id, combo);
}

function callFindConflicts(ctx, combo, excludeId = null) {
  const hk = ctx?.hotkey;
  if (typeof hk?.findConflicts === "function") return hk.findConflicts(combo, excludeId);
  if (typeof hk?.findHotkeyConflicts === "function") return hk.findHotkeyConflicts(combo, excludeId);
  return coreFindHotkeyConflicts(combo, excludeId);
}

function resolveDesiredCombo(item, overrides, settings) {
  if (Object.prototype.hasOwnProperty.call(overrides, item.id)) {
    return overrides[item.id];
  }
  if (item.settingKey && settings && typeof settings[item.settingKey] === "string") {
    const raw = settings[item.settingKey];
    return raw ? normalizeHotkeyCombo(raw) : "";
  }
  return item.defaultKey;
}

/** 汇总所有活跃包注册的快捷键（融合 `hotkey.getBindings()` 与 `registry.getHotkeys()` 元数据） */
export function collectAllActiveHotkeys(ctx) {
  const regList = Array.isArray(ctx?.registry?.getHotkeys?.()) ? ctx.registry.getHotkeys() : [];
  const liveList = getLiveBindings(ctx);
  const settings = ctx?.getSettings?.() || {};
  const overrides = normalizeHotkeyOverrides(settings.hotkeyOverrides);

  const byId = new Map();
  let seq = 0;

  for (const reg of regList) {
    if (!reg || !reg.id) continue;
    const defaultKey = normalizeHotkeyCombo(reg.defaultKey || reg.combo || "");
    const settingKey = reg.settingKey || "";
    const fallbackCombo = normalizeHotkeyCombo(reg.combo !== undefined ? reg.combo : defaultKey);
    const combo = resolveDesiredCombo(
      { id: reg.id, settingKey, defaultKey: fallbackCombo },
      overrides,
      settings
    );
    byId.set(reg.id, {
      id: reg.id,
      label: reg.label || reg.id,
      description: reg.description || "",
      moduleId: reg.moduleId || "",
      settingKey,
      defaultKey,
      combo,
      enabled: reg.enabled !== false,
      order: Number.isFinite(Number(reg.order)) ? Number(reg.order) : 100 + seq++,
    });
  }

  for (const live of liveList) {
    if (!live || !live.id) continue;
    const prev = byId.get(live.id);
    if (prev) {
      prev.combo = live.combo ? normalizeHotkeyCombo(live.combo) : "";
      prev.defaultKey = prev.defaultKey || normalizeHotkeyCombo(live.defaultKey || "");
      prev.enabled = live.enabled !== false;
      if (!prev.label || prev.label === prev.id) prev.label = live.label || prev.label;
      if (!prev.description && live.description) prev.description = live.description;
    } else {
      byId.set(live.id, {
        id: live.id,
        label: live.label || live.id,
        description: live.description || "",
        moduleId: "",
        settingKey: "",
        defaultKey: normalizeHotkeyCombo(live.defaultKey || live.combo || ""),
        combo: live.combo ? normalizeHotkeyCombo(live.combo) : "",
        enabled: live.enabled !== false,
        order: 500 + seq++,
      });
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    const diff = (a.order ?? 100) - (b.order ?? 100);
    return diff !== 0 ? diff : String(a.id).localeCompare(String(b.id));
  });
}

/** 将持久化的 `hotkeyOverrides` 与各模块 `settingKey` 覆盖项应用到运行时快捷键管理器 */
export function applyHotkeyOverrides(ctx, rawOverrides) {
  const settings = ctx?.getSettings?.() || {};
  const overrides = normalizeHotkeyOverrides(rawOverrides ?? settings.hotkeyOverrides);
  const all = collectAllActiveHotkeys(ctx);

  for (const item of all) {
    const targetCombo = resolveDesiredCombo(item, overrides, settings);
    callRebind(ctx, item.id, targetCombo);
  }
}

/** 挂载全局快捷键持久化与同步服务（persist: true） */
export function mountHotkeySettings(ctx) {
  const { signal } = ctx;

  applyHotkeyOverrides(ctx, ctx.getSettings().hotkeyOverrides);

  ctx.onSettingChange((key, val) => {
    if (signal.aborted) return;
    if (key === "hotkeyOverrides") {
      applyHotkeyOverrides(ctx, val);
    }
  });

  // 切房后部分房间级模块可能动态注册快捷键，延迟一拍补齐已保存的改键覆盖
  ctx.eventBus?.on?.(
    EVENTS.ROUTE_CHANGE,
    ({ route } = {}) => {
      if (route && !route.isRoom) return;
      ctx.setTimeout(() => {
        if (!signal.aborted) applyHotkeyOverrides(ctx, ctx.getSettings().hotkeyOverrides);
      }, 200);
    },
    { signal }
  );
}

/* ==================== 系统设置 Tab：全局快捷键自定义与录制面板 ==================== */

export function renderHotkeySettingsPanel(container, ctx) {
  const { signal, ui } = ctx;
  const shadowTarget = ctx.panel?.shadowRoot || null;

  if (shadowTarget) {
    ctx.styles?.applyStyle?.(shadowTarget, HOTKEY_STYLE_ID, HOTKEY_PANEL_CSS);
    ctx.onCleanup?.(() => {
      ctx.styles?.removeStyle?.(shadowTarget, HOTKEY_STYLE_ID);
    });
  }

  let recordingId = null;
  let stopRecorder = null;

  const cancelRecording = ({ rerender = true } = {}) => {
    const wasRecording = recordingId !== null;
    recordingId = null;
    if (stopRecorder) {
      const fn = stopRecorder;
      stopRecorder = null;
      fn();
    }
    ctx.hotkey?.setPaused?.(false);
    if (wasRecording && rerender && !signal.aborted) {
      renderList();
    }
  };

  ctx.onCleanup?.(() => {
    cancelRecording({ rerender: false });
  });

  const writeSettingsBatch = (patch) => {
    if (typeof ctx.setSettings === "function") {
      ctx.setSettings(patch);
      return;
    }
    if (typeof ctx.storage?.setSettings === "function") {
      ctx.storage.setSettings(patch);
      return;
    }
    for (const [k, v] of Object.entries(patch)) {
      ctx.setSetting(k, v);
    }
  };

  const saveOverride = (item, newCombo) => {
    const current = normalizeHotkeyOverrides(ctx.getSettings().hotkeyOverrides);
    const next = { ...current };
    const norm = newCombo ? normalizeHotkeyCombo(newCombo) : "";

    if (norm === item.defaultKey) {
      delete next[item.id];
    } else {
      next[item.id] = norm;
    }

    // 先写 settingKey 再写 hotkeyOverrides，合并为单次原子批量持久化
    if (item.settingKey) {
      writeSettingsBatch({
        [item.settingKey]: norm,
        hotkeyOverrides: next,
      });
    } else {
      ctx.setSetting("hotkeyOverrides", next);
    }
    callRebind(ctx, item.id, norm);
    return norm;
  };

  const startRecording = (item) => {
    if (recordingId === item.id) {
      cancelRecording();
      return;
    }
    cancelRecording({ rerender: false });
    recordingId = item.id;
    ctx.hotkey?.setPaused?.(true);
    renderList();

    const onKeyDown = (e) => {
      if (signal.aborted) {
        cancelRecording({ rerender: false });
        return;
      }
      if (e.isComposing || e.keyCode === 229 || e.key === "Process") return;

      const key = e.key || "";
      if (key === "Control" || key === "Alt" || key === "Shift" || key === "Meta") {
        e.preventDefault();
        e.stopPropagation();
        return;
      }

      e.preventDefault();
      e.stopPropagation();

      // Esc 取消录制（不关闭设置面板）
      if (key === "Escape") {
        cancelRecording();
        ctx.toast?.("已取消快捷键录制", "info");
        return;
      }

      // 裸 Backspace / Delete 清除禁用该快捷键
      const noMods = !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey;
      if (noMods && (key === "Backspace" || key === "Delete")) {
        cancelRecording({ rerender: false });
        saveOverride(item, "");
        renderList();
        ctx.toast?.(`已清除「${item.label}」快捷键`, "info");
        return;
      }

      const combo =
        typeof ctx.hotkey?.eventToCombo === "function"
          ? ctx.hotkey.eventToCombo(e)
          : coreEventToCombo(e);
      const norm = normalizeHotkeyCombo(combo);
      if (!norm) return;

      cancelRecording({ rerender: false });
      saveOverride(item, norm);
      renderList();

      const conflictIds = callFindConflicts(ctx, norm, item.id);
      const nativeCheck = isDouyinNativeCollision(norm);
      if (Array.isArray(conflictIds) && conflictIds.length > 0) {
        const allMap = new Map(collectAllActiveHotkeys(ctx).map((b) => [b.id, b.label]));
        const names = conflictIds.map((cid) => allMap.get(cid) || cid).join("、");
        ctx.toast?.(`快捷键 ${norm} 与「${names}」冲突，请留意调整`, "warn", 3200);
      } else if (nativeCheck.collides) {
        ctx.toast?.(`提示：${nativeCheck.reason}，建议使用 Alt+*`, "warn", 3200);
      } else {
        ctx.toast?.(`已将「${item.label}」设为 ${norm}`, "success");
      }
    };

    const onWindowBlur = () => cancelRecording();

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onWindowBlur);
    stopRecorder = () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  };

  const hintEl = ui.createHint(
    "点击快捷键按钮录制新组合键（Esc 取消，Backspace 清除禁用）。内置快捷键默认使用 Alt+*，避开抖音原生单键。"
  );
  const conflictBanner = ui.el("div", { className: "dyex-hk-banner", style: { display: "none" } });
  const listEl = ui.el("div", { className: "dyex-hk-list" });
  const footerEl = ui.el("div", { className: "dyex-hk-footer" });
  const countEl = ui.el("span", { className: "dyex-desc" });
  const resetAllBtn = ui.createButton({
    label: "全部恢复默认",
    variant: "ghost",
    size: "sm",
    onClick: () => {
      cancelRecording({ rerender: false });
      const items = collectAllActiveHotkeys(ctx);
      // 原子批量重置全部 settingKey 与 hotkeyOverrides，避免 N 次全量写入
      const patch = {};
      for (const item of items) {
        if (item.settingKey) patch[item.settingKey] = item.defaultKey;
      }
      patch.hotkeyOverrides = {};
      writeSettingsBatch(patch);
      for (const item of items) {
        callRebind(ctx, item.id, item.defaultKey);
      }
      renderList();
      ctx.toast?.("已恢复全部默认快捷键", "success");
    },
  });
  footerEl.append(countEl, resetAllBtn);

  container.append(hintEl, conflictBanner, listEl, ui.createDivider(), footerEl);

  function renderList() {
    if (signal.aborted) return;
    const items = collectAllActiveHotkeys(ctx);
    const labelById = new Map(items.map((it) => [it.id, it.label]));
    const conflictSummary = detectHotkeyConflicts(items);

    // 冲突提示横幅
    if (conflictSummary.hasConflicts) {
      const pairs = Object.entries(conflictSummary.byCombo).map(([combo, ids]) => {
        const labels = ids.map((id) => labelById.get(id) || id).join(" / ");
        return `${combo}（${labels}）`;
      });
      conflictBanner.textContent = `检测到快捷键冲突：${pairs.join("；")}`;
      conflictBanner.style.display = "block";
    } else {
      conflictBanner.textContent = "";
      conflictBanner.style.display = "none";
    }

    listEl.replaceChildren();
    let overriddenCount = 0;

    for (const item of items) {
      const isRecording = recordingId === item.id;
      const isOverridden = item.combo !== item.defaultKey;
      if (isOverridden) overriddenCount += 1;

      const directConflicts = item.combo ? callFindConflicts(ctx, item.combo, item.id) : [];
      const peerIds =
        Array.isArray(directConflicts) && directConflicts.length > 0
          ? directConflicts
          : conflictSummary.byId[item.id] || [];
      const hasConflict = peerIds.length > 0;
      const nativeCheck = item.combo ? isDouyinNativeCollision(item.combo) : { collides: false, reason: "" };

      const row = document.createElement("div");
      row.className = `dyex-hk-item${hasConflict ? " is-conflict" : nativeCheck.collides ? " is-native-warn" : ""}`;
      row.dataset.hotkeyId = item.id;

      const meta = document.createElement("div");
      meta.className = "dyex-hk-meta";

      const title = document.createElement("span");
      title.className = "dyex-hk-title";
      title.textContent = item.label;
      meta.appendChild(title);

      if (item.description) {
        const desc = document.createElement("span");
        desc.className = "dyex-hk-sub";
        desc.textContent = item.description;
        meta.appendChild(desc);
      }

      if (hasConflict) {
        const warn = document.createElement("span");
        warn.className = "dyex-hk-warn";
        const names = peerIds.map((cid) => labelById.get(cid) || cid).join("、");
        warn.textContent = `⚠ 与「${names}」冲突`;
        meta.appendChild(warn);
      } else if (nativeCheck.collides) {
        const warn = document.createElement("span");
        warn.className = "dyex-hk-warn is-native";
        warn.textContent = `⚠ ${nativeCheck.reason}`;
        meta.appendChild(warn);
      }

      const actions = document.createElement("div");
      actions.className = "dyex-hk-actions";

      const keyBtn = document.createElement("button");
      keyBtn.type = "button";
      const keyBtnClasses = ["dyex-btn", "dyex-btn-sm", "dyex-hk-keybtn"];
      if (isRecording) keyBtnClasses.push("is-recording");
      else if (!item.combo) keyBtnClasses.push("is-empty");
      if (hasConflict && !isRecording) keyBtnClasses.push("is-conflict");
      keyBtn.className = keyBtnClasses.join(" ");
      keyBtn.textContent = isRecording ? "请按键…" : item.combo || "未设置";
      keyBtn.title = isRecording
        ? "按下新组合键（Esc 取消，Backspace 清除）"
        : `点击录制（默认：${item.defaultKey || "无"}）`;
      keyBtn.addEventListener("click", () => startRecording(item));
      actions.appendChild(keyBtn);

      const resetBtn = ui.createButton({
        label: "重置",
        variant: "ghost",
        size: "sm",
        disabled: !isOverridden,
        title: `恢复默认：${item.defaultKey || "无"}`,
        onClick: () => {
          cancelRecording({ rerender: false });
          saveOverride(item, item.defaultKey);
          renderList();
          ctx.toast?.(`已将「${item.label}」恢复为 ${item.defaultKey || "未设置"}`, "info");
        },
      });
      actions.appendChild(resetBtn);

      row.append(meta, actions);
      listEl.appendChild(row);
    }

    countEl.textContent = `共 ${items.length} 项快捷键${overriddenCount > 0 ? `（已自定义 ${overriddenCount} 项）` : ""}`;
    resetAllBtn.disabled = overriddenCount === 0;
  }

  renderList();

  ctx.onSettingChange?.((key) => {
    if (signal.aborted) return;
    if (
      key === "hotkeyOverrides" ||
      collectAllActiveHotkeys(ctx).some((it) => it.settingKey && it.settingKey === key)
    ) {
      renderList();
    }
  });
}
