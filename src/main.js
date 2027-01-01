/**
 * DouyinEX v0.2.6 双阶段引导入口（唯一允许静态导入 `virtual:dyex-modules` 的文件）：
 * - Stage 1（`@run-at document-start`，同步极轻层 < 2ms，严禁访问 `document.head` / `document.body`）
 * - Stage 2（`DOMContentLoaded` 或已就绪后）：聚合注册表、启动路由与生命周期、接入快捷键与油猴菜单
 */

import discoveredModules from "virtual:dyex-modules";
import { win } from "./common/env.js";
import { createRegistry } from "./core/registry.js";
import { storage } from "./core/storage.js";
import { createRouter, parseLiveRoute, isLiveActiveRoute } from "./core/router.js";
import { createLifecycle } from "./core/lifecycle.js";
import { earlyHooks } from "./core/earlyHooks.js";
import { eventBus, EVENTS } from "./core/eventBus.js";
import * as styles from "./core/styles.js";
import { hotkey } from "./core/hotkey.js";
import { player } from "./core/player.js";
import { chatSender } from "./core/chatSender.js";
import { danmakuBridge } from "./core/danmakuBridge.js";
import { chatObserver } from "./core/chatObserver.js";

const VERSION = typeof __DYEX_VERSION__ !== "undefined" ? __DYEX_VERSION__ : "0.2.6";

// ==================== Stage 1: document-start (<2ms, ZERO DOM head/body access) ====================
try {
  const initialHref =
    win?.location?.href ||
    (typeof location !== "undefined" ? location.href : "");
  const earlyRoute = parseLiveRoute(initialHref);
  if (isLiveActiveRoute(earlyRoute)) {
    earlyHooks.installEarlyHooks();
    if (storage.peekFlag("keepalive", false)) earlyHooks.enableKeepalive();
    if (storage.peekFlag("blockP2P", false)) earlyHooks.enableBlockP2P();
    if (storage.peekFlag("preserveDrawingBuffer", true) !== false) {
      earlyHooks.enablePreserveDrawingBuffer();
    }
  }
} catch {}

// ==================== Stage 2: DOM Ready Bootstrap ====================
let stage2Started = false;

function syncEarlyLiveHooks(route) {
  if (!isLiveActiveRoute(route)) {
    earlyHooks.disableKeepalive();
    earlyHooks.disableBlockP2P();
    earlyHooks.disablePreserveDrawingBuffer();
    return;
  }
  try {
    earlyHooks.installEarlyHooks();
    const s = storage.getSettings();
    if (s.keepalive) earlyHooks.enableKeepalive();
    else earlyHooks.disableKeepalive();
    if (s.blockP2P) earlyHooks.enableBlockP2P();
    else earlyHooks.disableBlockP2P();
    if (s.preserveDrawingBuffer !== false) {
      earlyHooks.enablePreserveDrawingBuffer();
    } else {
      earlyHooks.disablePreserveDrawingBuffer();
    }
  } catch {}
}

function connectMessageInstanceForRoom(signal) {
  let lastConnected = null;
  const tryConnect = () => {
    if (signal?.aborted) return false;
    const mi = win?.__MESSAGE_INSTANCE__;
    if (!mi || mi === lastConnected) return false;
    if (eventBus.connectMessageInstance(win, { signal })) {
      lastConnected = mi;
      return true;
    }
    return false;
  };

  tryConnect();
  let attempts = 0;
  const timer = setInterval(() => {
    attempts += 1;
    if (signal?.aborted || attempts > 40) {
      clearInterval(timer);
      return;
    }
    tryConnect();
  }, 500);
  signal?.addEventListener?.("abort", () => clearInterval(timer), { once: true });
}

function bootStage2() {
  if (stage2Started) return;
  stage2Started = true;

  const registry = createRegistry(discoveredModules);
  storage.registerSettingsSchema(registry.getSettingsSchema());

  // 同步 Stage 1 捕获的 /webcast/room/web/enter/ 数据至统一事件总线
  earlyHooks.onRoomEnterPayload((entry) => {
    eventBus.emit(EVENTS.ROOM_ENTER, entry, { source: "earlyHooks" });
  });

  const router = createRouter({ win });
  const initialRoute = router.getCurrentRoute();
  const activeModules = registry.getActiveModules();

  // F007 简洁单行版本与路由诊断日志
  try {
    const ridTag = initialRoute.webRid ? ` (${initialRoute.webRid})` : "";
    console.info(
      `[DouyinEX] v${VERSION} | route=${initialRoute.type}${ridTag} | modules=${activeModules.length}`
    );
  } catch {}

  const services = {
    version: VERSION,
    win,
    registry,
    storage,
    router,
    earlyHooks,
    eventBus,
    styles,
    hotkey,
    player,
    chatSender,
    danmakuBridge,
    chatObserver,
  };

  // 懒注册活跃模块声明的全局快捷键（避免非直播 www.douyin.com 页面提前触发 storage.load()）
  let hotkeysRegistered = false;
  function ensureHotkeysRegistered() {
    if (hotkeysRegistered) return;
    hotkeysRegistered = true;
    const settings = storage.getSettings();
    for (const hk of registry.getHotkeys()) {
      const savedCombo = hk.settingKey ? settings[hk.settingKey] : undefined;
      hotkey.register({
        id: hk.id,
        combo: savedCombo !== undefined ? savedCombo : hk.defaultKey || hk.combo || "",
        defaultKey: hk.defaultKey || hk.combo || "",
        label: hk.label,
        description: hk.description,
        allowInInput: hk.allowInInput,
        allowUnfocused: hk.allowUnfocused,
        preventDefault: hk.preventDefault,
        stopPropagation: hk.stopPropagation,
        handler: (e, info) => {
          const fn = hk.handler || hk.onTrigger;
          if (typeof fn === "function") fn(services, e, info);
        },
      });
    }
  }
  services.ensureHotkeysRegistered = ensureHotkeysRegistered;

  // 按路由动态管理直播基础设施：非直播 www.douyin.com 页面零劫持、零热键拦截、零轮询、零模块挂载
  let imController = null;
  let stopFsMonitor = null;
  let hasHandledInitialRoute = false;

  eventBus.on(EVENTS.ROUTE_CHANGE, ({ route }) => {
    imController?.abort();
    imController = null;

    const liveActive = isLiveActiveRoute(route);
    syncEarlyLiveHooks(route);

    if (liveActive) {
      ensureHotkeysRegistered();
      if (!stopFsMonitor) {
        stopFsMonitor = player.startFullscreenMonitor({ eventBus });
      }
      if (typeof document !== "undefined") {
        hotkey.attach(document);
      }
    } else {
      stopFsMonitor?.();
      stopFsMonitor = null;
      hotkey.detach();
    }

    if (route?.isRoom) {
      imController = new AbortController();
      connectMessageInstanceForRoom(imController.signal);
    }

    if (hasHandledInitialRoute && route?.isRoom && route?.host === "www.douyin.com") {
      try {
        const ridTag = route.webRid ? ` (${route.webRid})` : "";
        console.info(
          `[DouyinEX] v${VERSION} | route=${route.type}${ridTag} | modules=${activeModules.length}`
        );
      } catch {}
    }
    hasHandledInitialRoute = true;
  });

  const lifecycle = createLifecycle({
    registry,
    router,
    services,
  });
  services.lifecycle = lifecycle;

  // 注册油猴菜单命令（在 lifecycle 就绪后注册，支持非直播主站页点击菜单按需懒挂载设置面板）
  if (typeof GM_registerMenuCommand === "function") {
    for (const item of registry.getMenuItems()) {
      const handler =
        typeof item.onClick === "function"
          ? item.onClick
          : typeof item.action === "function"
            ? item.action
            : null;
      if (!handler) continue;
      try {
        GM_registerMenuCommand(item.label || item.id, () => handler(services));
      } catch {}
    }
  }

  lifecycle.start();
}

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", bootStage2, { once: true });
  } else {
    bootStage2();
  }
}
