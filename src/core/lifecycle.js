/**
 * 路由与房间生命周期管理器：
 * - 单调递增 `roomEpoch`，每次切房/离房立即 `abort()` 旧路由的 `AbortController`
 * - 修复 BUG-6：进入直播间后先等待 `[data-e2e="living-container"]` 或 `#_douyin_live_scroll_container_` 挂载就绪，
 *   再挂载房间级模块，确保模块内的 `waitFor` 计时锚定在容器挂载之后
 * - 区分持久应用级模块（`persist: true`）与房间级模块，防止异步挂载竞态
 */

import { isLiveActiveRoute } from "./router.js";
import { error as logError } from "./log.js";

export const ROOM_READY_SELECTORS = Object.freeze([
  '[data-e2e="living-container"]',
  "#_douyin_live_scroll_container_",
  ".douyin-player",
  "#chatroom",
]);

function queryRoomContainer(doc) {
  if (!doc || typeof doc.querySelector !== "function") return null;
  for (const sel of ROOM_READY_SELECTORS) {
    const el = doc.querySelector(sel);
    if (el) return el;
  }
  return null;
}

/**
 * 等待直播间容器节点挂载（支持 AbortSignal 立即中断）。
 */
export function waitForRoomReady({
  doc = typeof document !== "undefined" ? document : null,
  signal = null,
  timeout = 20000,
  interval = 150,
} = {}) {
  if (signal?.aborted) return Promise.resolve(null);
  const existing = queryRoomContainer(doc);
  if (existing) return Promise.resolve(existing);
  if (!doc) return Promise.resolve(null);

  return new Promise((resolve) => {
    let settled = false;
    let observer = null;
    let pollTimer = null;
    let timeoutTimer = null;

    const finish = (el) => {
      if (settled) return;
      settled = true;
      observer?.disconnect();
      clearInterval(pollTimer);
      clearTimeout(timeoutTimer);
      signal?.removeEventListener?.("abort", onAbort);
      resolve(el);
    };

    const check = () => {
      if (signal?.aborted) return finish(null);
      const found = queryRoomContainer(doc);
      if (found) finish(found);
    };

    const onAbort = () => finish(null);
    signal?.addEventListener?.("abort", onAbort, { once: true });

    if (typeof MutationObserver === "function" && doc.documentElement) {
      try {
        observer = new MutationObserver(check);
        observer.observe(doc.documentElement, { childList: true, subtree: true });
      } catch {}
    }

    pollTimer = setInterval(check, interval);
    timeoutTimer = setTimeout(() => finish(queryRoomContainer(doc)), timeout);
  });
}

function createAbortableWaitFor(doc, signal) {
  return function waitFor(selector, timeout = 15000, interval = 250) {
    if (signal?.aborted || !doc || typeof doc.querySelector !== "function") {
      return Promise.resolve(null);
    }
    const first = doc.querySelector(selector);
    if (first) return Promise.resolve(first);

    return new Promise((resolve) => {
      let done = false;
      const finish = (val) => {
        if (done) return;
        done = true;
        clearInterval(t);
        clearTimeout(end);
        signal?.removeEventListener?.("abort", onAbort);
        resolve(val);
      };
      const onAbort = () => finish(null);
      signal?.addEventListener?.("abort", onAbort, { once: true });

      const t = setInterval(() => {
        if (signal?.aborted) return finish(null);
        const el = doc.querySelector(selector);
        if (el) finish(el);
      }, interval);

      const end = setTimeout(() => finish(doc.querySelector(selector) || null), timeout);
    });
  };
}

function invokeDisposer(disposer, ctx, entry) {
  if (!disposer) return;
  try {
    if (typeof disposer === "function") {
      if (entry?.disposedFns?.has(disposer)) return;
      entry?.disposedFns?.add(disposer);
      disposer(ctx);
    } else if (typeof disposer.dispose === "function") {
      if (entry?.disposedFns?.has(disposer)) return;
      entry?.disposedFns?.add(disposer);
      disposer.dispose(ctx);
    }
  } catch (err) {
    logError("lifecycle", `disposer failed (${entry?.mod?.id || "unknown"})`, err);
  }
}

function invokeModuleUnmount(mod, ctx, entry) {
  if (!mod || entry?.unmounted) return;
  if (entry) entry.unmounted = true;
  if (typeof mod.unmount === "function") {
    try {
      mod.unmount(ctx);
    } catch (err) {
      logError("lifecycle", `unmount failed (${mod.id})`, err);
    }
  } else if (typeof mod.dispose === "function") {
    try {
      mod.dispose(ctx);
    } catch (err) {
      logError("lifecycle", `dispose failed (${mod.id})`, err);
    }
  }
}

/**
 * 创建生命周期调度器。
 */
export function createLifecycle({
  registry,
  router,
  services = {},
  doc = typeof document !== "undefined" ? document : null,
  waitForRoomReadyFn = waitForRoomReady,
  roomReadyTimeout = 20000,
} = {}) {
  let roomEpoch = 0;
  let routeController = null;
  let appController = null;
  let started = false;
  let unsubRoute = null;

  // 当前已挂载的房间/路由级模块：Map<moduleId, { mod, ctx, disposer, cleanups }>
  const routeMounted = new Map();
  // 持久应用级模块（persist: true）：跨切房常驻，仅在 stop() 时销毁
  const appMounted = new Map();

  function buildContext(mod, route, epoch, controller) {
    const signal = controller.signal;
    const cleanups = [];
    const activeTimeouts = new Set();
    const activeIntervals = new Set();
    const storageSvc = services.storage;

    const registerCleanup = (fn) => {
      if (typeof fn !== "function") return;
      if (signal.aborted) {
        try {
          fn();
        } catch (err) {
          logError("lifecycle", `late cleanup failed (${mod.id})`, err);
        }
        return;
      }
      cleanups.push(fn);
    };

    registerCleanup(() => {
      for (const id of activeTimeouts) clearTimeout(id);
      activeTimeouts.clear();
      for (const id of activeIntervals) clearInterval(id);
      activeIntervals.clear();
    });

    const managedSetInterval = (fn, ms) => {
      if (signal.aborted) return null;
      const id = setInterval(() => {
        if (signal.aborted) {
          activeIntervals.delete(id);
          clearInterval(id);
          return;
        }
        fn();
      }, ms);
      activeIntervals.add(id);
      return id;
    };

    const managedClearInterval = (id) => {
      if (id === null || id === undefined) return;
      activeIntervals.delete(id);
      clearInterval(id);
    };

    const managedSetTimeout = (fn, ms) => {
      if (signal.aborted) return null;
      const id = setTimeout(() => {
        activeTimeouts.delete(id);
        if (signal.aborted) return;
        fn();
      }, ms);
      activeTimeouts.add(id);
      return id;
    };

    const managedClearTimeout = (id) => {
      if (id === null || id === undefined) return;
      activeTimeouts.delete(id);
      clearTimeout(id);
    };

    const onSettingChange = (fn) => {
      if (!storageSvc?.onSettingChange) return () => {};
      const off = storageSvc.onSettingChange(fn);
      registerCleanup(off);
      return off;
    };

    const ctx = {
      ...services,
      moduleId: mod.id,
      registry,
      router,
      route,
      roomEpoch: epoch,
      webRid: route?.webRid || null,
      signal,
      getSettings: () => storageSvc?.getSettings?.() || {},
      setSetting: (k, v) => storageSvc?.setSetting?.(k, v),
      setSettings: (patch) => storageSvc?.setSettings?.(patch),
      onSettingChange,
      onCleanup: registerCleanup,
      waitFor: createAbortableWaitFor(doc, signal),
      setInterval: managedSetInterval,
      clearInterval: managedClearInterval,
      setTimeout: managedSetTimeout,
      clearTimeout: managedClearTimeout,
    };

    return { ctx, cleanups };
  }

  function drainCleanups(entry) {
    if (!entry) return;
    while (entry.cleanups.length) {
      const fn = entry.cleanups.pop();
      if (entry.disposedFns.has(fn)) continue;
      entry.disposedFns.add(fn);
      try {
        fn();
      } catch (err) {
        logError("lifecycle", `cleanup failed (${entry.mod?.id || "unknown"})`, err);
      }
    }
  }

  function runCleanupEntry(entry) {
    if (!entry) return;
    drainCleanups(entry);
    invokeDisposer(entry.disposer, entry.ctx, entry);
    invokeModuleUnmount(entry.mod, entry.ctx, entry);
  }

  function mountSingle(mod, targetMap, route, epoch, controller) {
    if (targetMap.has(mod.id)) return;
    const { ctx, cleanups } = buildContext(mod, route, epoch, controller);
    const entry = {
      mod,
      ctx,
      disposer: null,
      cleanups,
      unmounted: false,
      disposedFns: new Set(),
    };
    targetMap.set(mod.id, entry);

    if (typeof mod.mount !== "function") return;
    try {
      const ret = mod.mount(ctx);
      if (ret && typeof ret.then === "function") {
        ret
          .then((resolved) => {
            if (controller.signal.aborted || targetMap.get(mod.id) !== entry) {
              invokeDisposer(resolved, ctx, entry);
              invokeModuleUnmount(mod, ctx, entry);
            } else {
              entry.disposer = resolved;
            }
          })
          .catch((err) => {
            logError("lifecycle", `async mount failed (${mod.id})`, err);
            drainCleanups(entry);
            if (targetMap.get(mod.id) === entry) {
              targetMap.delete(mod.id);
            }
          });
      } else {
        entry.disposer = ret;
      }
    } catch (err) {
      logError("lifecycle", `mount failed (${mod.id})`, err);
      drainCleanups(entry);
      if (targetMap.get(mod.id) === entry) {
        targetMap.delete(mod.id);
      }
    }
  }

  function disposeRouteModules() {
    if (routeController) {
      try {
        routeController.abort();
      } catch {}
      routeController = null;
    }
    for (const entry of Array.from(routeMounted.values()).reverse()) {
      runCleanupEntry(entry);
    }
    routeMounted.clear();
  }

  async function applyRoute(route) {
    disposeRouteModules();

    roomEpoch += 1;
    const epoch = roomEpoch;
    const controller = new AbortController();
    routeController = controller;

    services.eventBus?.emit?.("routeChange", { route, roomEpoch: epoch });

    if (!registry) return;
    // 非直播主站页（www.douyin.com 普通页面）零模块挂载、零 DOM/监听注入
    if (!isLiveActiveRoute(route)) return;

    const candidates = registry.getActiveModules(route.type);

    // 1. 持久应用级模块立即挂载（跨切房保持常驻）
    if (!appController) appController = new AbortController();
    for (const mod of candidates) {
      if (mod.persist) {
        mountSingle(mod, appMounted, route, epoch, appController);
      }
    }

    // 2. 非房间页：只挂载非 persist 的匹配模块（如 follow/home 工具），不等待房间容器
    if (!route.isRoom) {
      for (const mod of candidates) {
        if (!mod.persist) {
          mountSingle(mod, routeMounted, route, epoch, controller);
        }
      }
      return;
    }

    // 3. 直播间页：先等待房间容器挂载就绪（BUG-6 重锚定），再挂载房间级模块
    const container = await waitForRoomReadyFn({
      doc,
      signal: controller.signal,
      timeout: roomReadyTimeout,
    });
    if (controller.signal.aborted || epoch !== roomEpoch || !container) {
      return;
    }

    for (const mod of candidates) {
      if (controller.signal.aborted || epoch !== roomEpoch) break;
      if (!mod.persist) {
        mountSingle(mod, routeMounted, route, epoch, controller);
      }
    }
  }

  function start() {
    if (started) return;
    started = true;
    const initialRoute = router?.start ? router.start() : router?.getCurrentRoute?.();
    if (router?.onRouteChange) {
      unsubRoute = router.onRouteChange((nextRoute) => {
        applyRoute(nextRoute);
      });
    }
    if (initialRoute) {
      applyRoute(initialRoute);
    }
  }

  function stop() {
    if (!started) return;
    started = false;
    unsubRoute?.();
    unsubRoute = null;
    router?.stop?.();
    disposeRouteModules();

    if (appController) {
      try {
        appController.abort();
      } catch {}
      appController = null;
    }
    for (const entry of Array.from(appMounted.values()).reverse()) {
      runCleanupEntry(entry);
    }
    appMounted.clear();
  }

  /** 按需强制挂载指定持久应用级模块（如非直播主站页点击油猴菜单打开面板） */
  function ensureModuleMounted(moduleId) {
    if (!registry || !moduleId) return false;
    if (appMounted.has(moduleId) || routeMounted.has(moduleId)) return true;
    const mod = registry.getModule?.(moduleId);
    if (!mod || !registry.isActive?.(moduleId)) return false;
    if (!appController) appController = new AbortController();
    const curRoute = router?.getCurrentRoute?.() || {
      type: "non-room",
      isRoom: false,
      webRid: null,
      key: "non-room:www",
    };
    const targetMap = mod.persist ? appMounted : routeMounted;
    const ctrl = mod.persist ? appController : routeController || (routeController = new AbortController());
    mountSingle(mod, targetMap, curRoute, roomEpoch || 1, ctrl);
    return targetMap.has(moduleId);
  }

  return {
    start,
    stop,
    applyRoute,
    ensureModuleMounted,
    getRoomEpoch: () => roomEpoch,
    getMountedModuleIds: () => [
      ...Array.from(appMounted.keys()),
      ...Array.from(routeMounted.keys()),
    ],
  };
}
