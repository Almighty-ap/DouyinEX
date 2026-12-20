/**
 * 页面类型守卫与三层 SPA 路由监听总线：
 * 1. `window.onurlchange`（支持该 grant 的油猴管理器）
 * 2. 包装 `history.pushState` / `replaceState` + `popstate` / `hashchange`
 * 3. 500ms URL 轮询兜底
 */

const LIVE_HOST = "live.douyin.com";
const WWW_HOST = "www.douyin.com";
const WEB_RID_RE = /^[a-zA-Z0-9._-]+$/;

function isValidWebRid(val) {
  return typeof val === "string" && WEB_RID_RE.test(val.trim());
}

const NON_ROOM_TYPE_MAP = Object.freeze({
  follow: "follow",
  category: "category",
  categorynew: "category",
  search: "search",
});

const NON_ROOM_SEGMENTS = new Set([
  "follow",
  "category",
  "categorynew",
  "search",
  "hot",
  "user",
  "activity",
  "all",
  "recommend",
  "discover",
  "rank",
  "ranking",
  "download",
  "about",
  "agreement",
  "privacy",
  "cooperation",
  "anchor",
  "help",
  "feedback",
  "recharge",
  "wallet",
  "login",
  "passport",
  "channel",
  "webcast",
  "room",
  "video",
  "replay",
  "record",
  "settings",
  "setting",
  "message",
  "messages",
  "notice",
  "notification",
  "vs",
  "pk",
  "union",
  "guild",
  "open",
  "api",
  "static",
  "assets",
  "favicon.ico",
  "robots.txt",
]);

/**
 * 解析抖音直播 URL，精确区分独立直播间（`live.douyin.com/<web_rid>`）、
 * 主站内嵌直播间（`www.douyin.com` `?live_web_rid=<rid>` / `/follow/live/<rid>` / `/root/live/<rid>` / `/live/<rid>`）
 * 与非房间页。
 */
export function parseLiveRoute(urlInput) {
  const raw = typeof urlInput === "string" ? urlInput.trim() : "";
  if (!raw) {
    return {
      url: "",
      host: "",
      pathname: "/",
      search: "",
      hash: "",
      type: "non-room",
      isRoom: false,
      webRid: null,
      key: "non-room:/",
    };
  }

  let parsed;
  try {
    parsed = raw.startsWith("/")
      ? new URL(raw, `https://${LIVE_HOST}`)
      : new URL(raw);
  } catch {
    return {
      url: raw,
      host: "",
      pathname: "/",
      search: "",
      hash: "",
      type: "non-room",
      isRoom: false,
      webRid: null,
      key: "non-room:/",
    };
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname.replace(/\/+$/, "") || "/";

  if (host === WWW_HOST) {
    const queryRid = (parsed.searchParams.get("live_web_rid") || "").trim();
    if (isValidWebRid(queryRid)) {
      return {
        url: parsed.href,
        host,
        pathname,
        search: parsed.search,
        hash: parsed.hash,
        type: "room",
        isRoom: true,
        webRid: queryRid,
        key: `room:www:${queryRid}`,
      };
    }

    const wwwSegments = pathname === "/" ? [] : pathname.slice(1).split("/").filter(Boolean);
    let pathRid = null;
    if (wwwSegments.length === 2 && wwwSegments[0].toLowerCase() === "live") {
      pathRid = wwwSegments[1];
    } else if (
      wwwSegments.length === 3 &&
      (wwwSegments[0].toLowerCase() === "follow" || wwwSegments[0].toLowerCase() === "root") &&
      wwwSegments[1].toLowerCase() === "live"
    ) {
      pathRid = wwwSegments[2];
    }

    if (isValidWebRid(pathRid)) {
      const rid = pathRid.trim();
      return {
        url: parsed.href,
        host,
        pathname,
        search: parsed.search,
        hash: parsed.hash,
        type: "room",
        isRoom: true,
        webRid: rid,
        key: `room:www:${rid}`,
      };
    }

    return {
      url: parsed.href,
      host,
      pathname,
      search: parsed.search,
      hash: parsed.hash,
      type: "non-room",
      isRoom: false,
      webRid: null,
      key: `non-room:www:${pathname}`,
    };
  }

  if (host !== LIVE_HOST) {
    return {
      url: parsed.href,
      host,
      pathname,
      search: parsed.search,
      hash: parsed.hash,
      type: "external",
      isRoom: false,
      webRid: null,
      key: `external:${host}${pathname}`,
    };
  }

  if (pathname === "/") {
    return {
      url: parsed.href,
      host,
      pathname: "/",
      search: parsed.search,
      hash: parsed.hash,
      type: "home",
      isRoom: false,
      webRid: null,
      key: "home:/",
    };
  }

  const segments = pathname.slice(1).split("/").filter(Boolean);
  const first = segments[0] || "";
  const firstLower = first.toLowerCase();

  // 非房间已知前缀或多段路径（如 /category/1_2、/user/MS4w...、/activity/xxx）
  if (NON_ROOM_SEGMENTS.has(firstLower) || segments.length > 1) {
    const type = NON_ROOM_TYPE_MAP[firstLower] || "non-room";
    return {
      url: parsed.href,
      host,
      pathname,
      search: parsed.search,
      hash: parsed.hash,
      type,
      isRoom: false,
      webRid: null,
      key: `${type}:${pathname}`,
    };
  }

  // 单段房间号（纯数字或合法自定义 web_rid）
  if (/^[a-zA-Z0-9._-]+$/.test(first)) {
    return {
      url: parsed.href,
      host,
      pathname,
      search: parsed.search,
      hash: parsed.hash,
      type: "room",
      isRoom: true,
      webRid: first,
      key: `room:${first}`,
    };
  }

  return {
    url: parsed.href,
    host,
    pathname,
    search: parsed.search,
    hash: parsed.hash,
    type: "non-room",
    isRoom: false,
    webRid: null,
    key: `non-room:${pathname}`,
  };
}

/** 判断当前路由是否属于应激活直播增强底座的页面（`live.douyin.com/*` 或 `www.douyin.com` 直播间路由） */
export function isLiveActiveRoute(route) {
  if (!route || typeof route !== "object") return false;
  return route.host === LIVE_HOST || !!route.isRoom;
}

/** DOM 侧双重校验：页面中是否已存在直播间根容器 */
export function isRoomDomPresent(doc = typeof document !== "undefined" ? document : null) {
  if (!doc || typeof doc.querySelector !== "function") return false;
  return !!(
    doc.querySelector('[data-e2e="living-container"]') ||
    doc.querySelector("#_douyin_live_scroll_container_") ||
    doc.querySelector("#chatroom") ||
    doc.querySelector(".douyin-player")
  );
}

// 每个 History 对象只包装一次，维护共享订阅集合，避免多实例叠加包装
const historySubscribers = new WeakMap();

function hookHistory(historyObj, onChange) {
  if (!historyObj || typeof historyObj.pushState !== "function") return () => {};
  let subs = historySubscribers.get(historyObj);
  if (!subs) {
    subs = new Set();
    historySubscribers.set(historyObj, subs);
    for (const method of ["pushState", "replaceState"]) {
      const orig = historyObj[method];
      if (typeof orig !== "function") continue;
      historyObj[method] = function (...args) {
        const ret = orig.apply(this, args);
        subs.forEach((fn) => {
          try {
            fn();
          } catch {}
        });
        return ret;
      };
    }
  }
  subs.add(onChange);
  return () => subs.delete(onChange);
}

function getDefaultSandboxWindow() {
  if (typeof window !== "undefined") return window;
  if (typeof globalThis !== "undefined") return globalThis;
  return null;
}

function supportsUrlChange(target) {
  if (!target || typeof target.addEventListener !== "function") return false;
  try {
    return (
      target.onurlchange === null ||
      typeof target.onurlchange === "function" ||
      "onurlchange" in target
    );
  } catch {
    return false;
  }
}

/**
 * 创建三层 SPA 路由器（所有全局依赖可注入，便于纯 Node 单测）。
 */
export function createRouter({
  win = typeof window !== "undefined" ? window : null,
  sandboxWin = win === null ? null : getDefaultSandboxWindow(),
  history = win?.history || null,
  getUrl = () => win?.location?.href || sandboxWin?.location?.href || "",
  pollMs = 500,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
} = {}) {
  const listeners = new Set();
  let current = parseLiveRoute(getUrl());
  let running = false;
  let pollTimer = null;
  const cleanups = [];

  function checkNow(explicitUrl) {
    const href = explicitUrl !== undefined ? explicitUrl : getUrl();
    const next = parseLiveRoute(href);
    if (next.key === current.key) {
      current = next;
      return false;
    }
    const prev = current;
    current = next;
    listeners.forEach((fn) => {
      try {
        fn(next, prev);
      } catch {}
    });
    return true;
  }

  function start() {
    if (running) return current;
    running = true;
    current = parseLiveRoute(getUrl());

    const onTrigger = () => checkNow();

    // Layer 1: Tampermonkey / Violentmonkey window.onurlchange
    // Tampermonkey 将 window.onurlchange 暴露在沙箱 window 上而非 unsafeWindow，需同时监听两者并去重
    const urlChangeTargets = [];
    if (sandboxWin) urlChangeTargets.push(sandboxWin);
    if (win && win !== sandboxWin) urlChangeTargets.push(win);
    for (const target of urlChangeTargets) {
      if (!supportsUrlChange(target)) continue;
      const urlChangeHandler = (info) => {
        checkNow(typeof info?.url === "string" ? info.url : undefined);
      };
      target.addEventListener("urlchange", urlChangeHandler);
      cleanups.push(() => target.removeEventListener("urlchange", urlChangeHandler));
    }

    // Layer 2a: popstate + hashchange
    const navWin = win || sandboxWin;
    if (navWin && typeof navWin.addEventListener === "function") {
      navWin.addEventListener("popstate", onTrigger);
      navWin.addEventListener("hashchange", onTrigger);
      cleanups.push(() => {
        navWin.removeEventListener("popstate", onTrigger);
        navWin.removeEventListener("hashchange", onTrigger);
      });
    }

    // Layer 2b: history.pushState / replaceState
    if (history) {
      cleanups.push(hookHistory(history, onTrigger));
    }

    // Layer 3: 500ms 巡检兜底
    if (pollMs > 0 && typeof setIntervalFn === "function") {
      pollTimer = setIntervalFn(onTrigger, pollMs);
      cleanups.push(() => {
        clearIntervalFn(pollTimer);
        pollTimer = null;
      });
    }

    return current;
  }

  function stop() {
    if (!running) return;
    running = false;
    while (cleanups.length) {
      const fn = cleanups.pop();
      try {
        fn();
      } catch {}
    }
  }

  return {
    start,
    stop,
    checkNow,
    getCurrentRoute: () => current,
    onRouteChange(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  };
}
