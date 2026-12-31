import test from "node:test";
import assert from "node:assert/strict";
import { parseLiveRoute, isLiveActiveRoute, createRouter } from "../src/core/router.js";
import { createLifecycle, ROOM_READY_SELECTORS } from "../src/core/lifecycle.js";
import { createRegistry, defineModule } from "../src/core/registry.js";
import { createEventBus } from "../src/core/eventBus.js";

test("parseLiveRoute 精确区分直播间页与各类非房间路径", () => {
  const room1 = parseLiveRoute("https://live.douyin.com/80017709309");
  assert.equal(room1.isRoom, true);
  assert.equal(room1.type, "room");
  assert.equal(room1.webRid, "80017709309");

  const room2 = parseLiveRoute("https://live.douyin.com/80017709309/?enter_from=foo#top");
  assert.equal(room2.isRoom, true);
  assert.equal(room2.key, room1.key);

  const vanity = parseLiveRoute("https://live.douyin.com/cctv_13");
  assert.equal(vanity.isRoom, true);
  assert.equal(vanity.webRid, "cctv_13");

  const rel = parseLiveRoute("/123456");
  assert.equal(rel.isRoom, true);
  assert.equal(rel.webRid, "123456");

  for (const url of [
    "https://live.douyin.com/",
    "https://live.douyin.com/follow",
    "https://live.douyin.com/follow/live",
    "https://live.douyin.com/category",
    "https://live.douyin.com/categorynew/1_2",
    "https://live.douyin.com/search/game?type=live",
    "https://live.douyin.com/hot",
    "https://live.douyin.com/user/MS4wLjAB",
    "https://live.douyin.com/activity/spring",
    "https://www.douyin.com/80017709309",
    "",
  ]) {
    const r = parseLiveRoute(url);
    assert.equal(r.isRoom, false, `expected non-room for ${url}`);
    assert.equal(r.webRid, null, `expected null webRid for ${url}`);
  }
});

test("createRouter 分级零劫持 SPA 监听（Tier 1 urlchange 跳过 history/poll；无原生信号时降级 history 包装并卸载还原）", () => {
  let href = "https://live.douyin.com/111";
  const listeners = new Map();
  const origPush = function pushState(_state, _title, url) {
    href = new URL(url, "https://live.douyin.com").href;
  };
  const origReplace = function replaceState(_state, _title, url) {
    href = new URL(url, "https://live.douyin.com").href;
  };
  const mockWinWithUrlChange = {
    onurlchange: null,
    location: {
      get href() {
        return href;
      },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    dispatch(type, payload) {
      listeners.get(type)?.forEach((fn) => fn(payload));
    },
  };
  const mockHistory = {
    pushState: origPush,
    replaceState: origReplace,
  };
  let intervalCalls = 0;

  // Tier 1: 支持 window.onurlchange 时不得劫持 history 也不得启动轮询
  const r1 = createRouter({
    win: mockWinWithUrlChange,
    sandboxWin: null,
    history: mockHistory,
    pollMs: 500,
    setIntervalFn: () => {
      intervalCalls += 1;
      return 1;
    },
    clearIntervalFn: () => {},
  });
  const changes1 = [];
  r1.onRouteChange((next, prev) => changes1.push([prev.key, next.key]));
  r1.start();
  assert.equal(mockHistory.pushState, origPush, "有 onurlchange 时不得劫持 history.pushState");
  assert.equal(mockHistory.replaceState, origReplace, "有 onurlchange 时不得劫持 history.replaceState");
  assert.equal(intervalCalls, 0, "有 onurlchange 时不得启动 setInterval 轮询");

  href = "https://live.douyin.com/follow";
  mockWinWithUrlChange.dispatch("urlchange", { url: href });
  assert.deepEqual(changes1, [["room:111", "follow:/follow"]]);

  href = "https://live.douyin.com/333";
  mockWinWithUrlChange.dispatch("popstate", {});
  assert.deepEqual(changes1[1], ["follow:/follow", "room:333"]);
  r1.stop();

  // Tier 1b: 浏览器原生 Navigation API（无 onurlchange 时跳过 history 劫持与轮询）
  const navListeners = new Map();
  href = "https://live.douyin.com/111";
  const mockNavWin = {
    location: {
      get href() {
        return href;
      },
    },
    navigation: {
      addEventListener(type, fn) {
        if (!navListeners.has(type)) navListeners.set(type, new Set());
        navListeners.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        navListeners.get(type)?.delete(fn);
      },
      dispatch(type) {
        navListeners.get(type)?.forEach((fn) => fn({}));
      },
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const rNav = createRouter({
    win: mockNavWin,
    sandboxWin: null,
    history: mockHistory,
    pollMs: 500,
    setIntervalFn: () => {
      intervalCalls += 1;
      return 2;
    },
    clearIntervalFn: () => {},
  });
  const navChanges = [];
  rNav.onRouteChange((next, prev) => navChanges.push([prev.key, next.key]));
  rNav.start();
  assert.equal(mockHistory.pushState, origPush, "有 Navigation API 时不得劫持 history");
  assert.equal(intervalCalls, 0, "有 Navigation API 时不得启动轮询");
  href = "https://live.douyin.com/444";
  mockNavWin.navigation.dispatch("currententrychange");
  assert.deepEqual(navChanges, [["room:111", "room:444"]]);
  rNav.stop();

  // 兜底模式（无 onurlchange 且无 navigation）：包装 history 并保留原生 toString，stop() 后完整还原
  href = "https://live.douyin.com/111";
  const mockWinFallback = {
    location: {
      get href() {
        return href;
      },
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
  };
  const r2 = createRouter({
    win: mockWinFallback,
    sandboxWin: null,
    history: mockHistory,
    pollMs: 0,
  });
  const changes2 = [];
  r2.onRouteChange((next, prev) => changes2.push([prev.key, next.key]));
  r2.start();
  assert.notEqual(mockHistory.pushState, origPush);
  assert.equal(mockHistory.pushState.toString(), Function.prototype.toString.call(origPush));

  // 同房仅改 query 不应触发切房
  mockHistory.replaceState({}, "", "/111?enter_from=share");
  assert.equal(changes2.length, 0);

  // pushState 切房触发
  mockHistory.pushState({}, "", "/222");
  assert.deepEqual(changes2, [["room:111", "room:222"]]);

  r2.stop();
  assert.equal(mockHistory.pushState, origPush, "stop() 后必须恢复原始 history.pushState");
  assert.equal(mockHistory.replaceState, origReplace, "stop() 后必须恢复原始 history.replaceState");
});

test("createLifecycle 管理 roomEpoch、AbortController、BUG-6 容器门禁与异步切房竞态清理", async () => {
  const events = [];
  const bus = createEventBus();

  let currentUrl = "https://live.douyin.com/1001";
  const router = createRouter({
    win: null,
    getUrl: () => currentUrl,
    pollMs: 0,
  });

  let readyResolve = null;
  let readyCalls = 0;
  const waitForRoomReadyFn = ({ signal }) => {
    readyCalls += 1;
    return new Promise((resolve) => {
      readyResolve = (val) => resolve(val);
      signal.addEventListener("abort", () => resolve(null), { once: true });
    });
  };

  const appMod = defineModule({
    id: "app-panel",
    routes: ["all"],
    persist: true,
    mount(ctx) {
      events.push(`mount:app:${ctx.roomEpoch}`);
      return () => events.push("dispose:app");
    },
  });

  const roomMod = defineModule({
    id: "room-player",
    routes: ["room"],
    mount(ctx) {
      events.push(`mount:room:${ctx.webRid}:e${ctx.roomEpoch}`);
      ctx.signal.addEventListener("abort", () =>
        events.push(`abort:room:${ctx.webRid}:e${ctx.roomEpoch}`)
      );
      return () => events.push(`dispose:room:${ctx.webRid}:e${ctx.roomEpoch}`);
    },
  });

  const registry = createRegistry([appMod, roomMod]);
  const lifecycle = createLifecycle({
    registry,
    router,
    services: { eventBus: bus },
    waitForRoomReadyFn,
  });

  lifecycle.start();
  // 应用级 persist 模块立即挂载，房间模块等待容器就绪（BUG-6）
  assert.deepEqual(events, ["mount:app:1"]);
  assert.equal(readyCalls, 1);

  // 容器未就绪前即切到 2002：1001 的 signal 应被中止且绝不挂载 1001 房间模块
  currentUrl = "https://live.douyin.com/2002";
  router.checkNow();
  await Promise.resolve();
  assert.equal(lifecycle.getRoomEpoch(), 2);
  assert.equal(readyCalls, 2);

  // 2002 容器就绪，房间模块挂载，app 模块不重复挂载
  readyResolve({ id: "_douyin_live_scroll_container_" });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events, ["mount:app:1", "mount:room:2002:e2"]);

  // 离开直播间到 /follow：2002 房间模块 abort + dispose，app 模块依然常驻
  currentUrl = "https://live.douyin.com/follow";
  router.checkNow();
  await Promise.resolve();
  assert.deepEqual(events, [
    "mount:app:1",
    "mount:room:2002:e2",
    "abort:room:2002:e2",
    "dispose:room:2002:e2",
  ]);

  lifecycle.stop();
  assert.equal(events.at(-1), "dispose:app");
});

test("parseLiveRoute 与 isLiveActiveRoute 精确区分 www.douyin.com 内嵌直播间与普通短视频/搜索页", () => {
  // 1. ?live_web_rid=<rid> 浮层直播间（任意路径）
  const searchLive = parseLiveRoute(
    "https://www.douyin.com/search/CS?from_search=true&live_web_rid=269232552752&type=live"
  );
  assert.equal(searchLive.host, "www.douyin.com");
  assert.equal(searchLive.type, "room");
  assert.equal(searchLive.isRoom, true);
  assert.equal(searchLive.webRid, "269232552752");
  assert.equal(searchLive.key, "room:www:269232552752");
  assert.equal(isLiveActiveRoute(searchLive), true);

  // 同 live_web_rid 仅改变无关查询参数时 key 保持稳定（防重复重载）
  const discoverLive = parseLiveRoute("https://www.douyin.com/discover?live_web_rid=269232552752&tab=1");
  assert.equal(discoverLive.isRoom, true);
  assert.equal(discoverLive.key, searchLive.key);

  const rootQueryLive = parseLiveRoute("https://www.douyin.com/?live_web_rid=269232552752");
  assert.equal(rootQueryLive.isRoom, true);
  assert.equal(rootQueryLive.webRid, "269232552752");

  // 2. /follow/live/<rid>、/root/live/<rid>、/live/<rid> 路径型主站直播间
  for (const url of [
    "https://www.douyin.com/follow/live/123456?anchor_id=9",
    "https://www.douyin.com/root/live/123456",
    "https://www.douyin.com/live/123456/",
  ]) {
    const r = parseLiveRoute(url);
    assert.equal(r.host, "www.douyin.com", `host for ${url}`);
    assert.equal(r.type, "room", `type for ${url}`);
    assert.equal(r.isRoom, true, `isRoom for ${url}`);
    assert.equal(r.webRid, "123456", `webRid for ${url}`);
    assert.equal(r.key, "room:www:123456", `key for ${url}`);
    assert.equal(isLiveActiveRoute(r), true, `isLiveActiveRoute for ${url}`);
  }

  // 3. 普通 www.douyin.com 非直播页面：必须返回 non-room 且不激活直播底座
  for (const url of [
    "https://www.douyin.com/",
    "https://www.douyin.com/video/7400123456789012345",
    "https://www.douyin.com/search/CS?from_search=true&type=live",
    "https://www.douyin.com/search/CS?live_web_rid=&type=live",
    "https://www.douyin.com/search/CS?live_web_rid=bad%20rid",
    "https://www.douyin.com/follow/live",
    "https://www.douyin.com/root/live",
    "https://www.douyin.com/live",
    "https://www.douyin.com/80017709309",
  ]) {
    const r = parseLiveRoute(url);
    assert.equal(r.type, "non-room", `expected non-room for ${url}`);
    assert.equal(r.isRoom, false, `expected isRoom=false for ${url}`);
    assert.equal(r.webRid, null, `expected null webRid for ${url}`);
    assert.equal(isLiveActiveRoute(r), false, `expected isLiveActiveRoute=false for ${url}`);
  }

  // live.douyin.com 非房间页仍激活直播底座；外站域不激活
  assert.equal(isLiveActiveRoute(parseLiveRoute("https://live.douyin.com/")), true);
  assert.equal(isLiveActiveRoute(parseLiveRoute("https://live.douyin.com/follow")), true);
  assert.equal(isLiveActiveRoute(parseLiveRoute("https://example.com/123")), false);
});

test("createRouter 兼容 Tampermonkey 沙箱 window.onurlchange（沙箱 window 与 unsafeWindow 分离）", () => {
  let href = "https://www.douyin.com/search/CS?from_search=true&type=live";

  const makeEventTarget = (extra = {}) => {
    const map = new Map();
    return {
      ...extra,
      addEventListener(type, fn) {
        if (!map.has(type)) map.set(type, new Set());
        map.get(type).add(fn);
      },
      removeEventListener(type, fn) {
        map.get(type)?.delete(fn);
      },
      dispatch(type, payload) {
        map.get(type)?.forEach((fn) => fn(payload));
      },
      listenerCount(type) {
        return map.get(type)?.size || 0;
      },
    };
  };

  // 真实页面 unsafeWindow 上没有 onurlchange；Tampermonkey 仅在沙箱 window 上暴露 window.onurlchange
  const mockUnsafeWin = makeEventTarget({
    location: {
      get href() {
        return href;
      },
    },
  });
  const mockSandboxWin = makeEventTarget({
    onurlchange: null,
  });

  const router = createRouter({
    win: mockUnsafeWin,
    sandboxWin: mockSandboxWin,
    history: null,
    pollMs: 0,
  });

  const changes = [];
  router.onRouteChange((next, prev) => changes.push([prev.key, next.key, next.isRoom, next.webRid]));
  const init = router.start();
  assert.equal(init.isRoom, false);
  assert.equal(mockSandboxWin.listenerCount("urlchange"), 1);
  assert.equal(mockUnsafeWin.listenerCount("urlchange"), 0);

  // 普通主站短视频切换 pathname 时 key 恒为 non-room:www，零路由抖动
  href = "https://www.douyin.com/video/7400123456789012345";
  mockSandboxWin.dispatch("urlchange", { url: href });
  href = "https://www.douyin.com/discover";
  mockSandboxWin.dispatch("urlchange", { url: href });
  assert.equal(changes.length, 0, "普通 www.douyin.com 切换路径不得触发路由变更");

  // 点击搜索页直播卡片：Tampermonkey 在沙箱 window 派发 urlchange
  href = "https://www.douyin.com/search/CS?from_search=true&live_web_rid=269232552752&type=live";
  mockSandboxWin.dispatch("urlchange", { url: href });
  assert.deepEqual(changes[0], ["non-room:www", "room:www:269232552752", true, "269232552752"]);

  // 切换到另一个直播间浮层
  href = "https://www.douyin.com/search/CS?from_search=true&live_web_rid=998877&type=live";
  mockSandboxWin.dispatch("urlchange", { url: href });
  assert.deepEqual(changes[1], ["room:www:269232552752", "room:www:998877", true, "998877"]);

  // 关闭直播间浮层，回到搜索结果页
  href = "https://www.douyin.com/search/CS?from_search=true&type=live";
  mockSandboxWin.dispatch("urlchange", { url: href });
  assert.deepEqual(changes[2], ["room:www:998877", "non-room:www", false, null]);

  router.stop();
  assert.equal(mockSandboxWin.listenerCount("urlchange"), 0);
});

test("createLifecycle 在 www.douyin.com SPA 打开与关闭直播浮层时零残留挂载与卸载", async () => {
  const events = [];
  const bus = createEventBus();

  let currentUrl = "https://www.douyin.com/search/CS?from_search=true&type=live";
  const router = createRouter({
    win: null,
    getUrl: () => currentUrl,
    pollMs: 0,
  });

  let readyCalls = 0;
  const waitForRoomReadyFn = async () => {
    readyCalls += 1;
    return { className: "douyin-player" };
  };

  const roomMod = defineModule({
    id: "www-room-mod",
    routes: ["room"],
    mount(ctx) {
      events.push(`mount:${ctx.webRid}:e${ctx.roomEpoch}`);
      return () => events.push(`dispose:${ctx.webRid}:e${ctx.roomEpoch}`);
    },
  });

  const registry = createRegistry([roomMod]);
  const lifecycle = createLifecycle({
    registry,
    router,
    services: { eventBus: bus },
    waitForRoomReadyFn,
  });

  // 1. 初始处于搜索结果页（无 live_web_rid）：不等待房间容器，0 房间模块挂载
  lifecycle.start();
  await Promise.resolve();
  assert.equal(readyCalls, 0);
  assert.deepEqual(events, []);

  // 2. SPA 打开直播浮层 ?live_web_rid=269232552752：挂载房间模块
  currentUrl = "https://www.douyin.com/search/CS?from_search=true&live_web_rid=269232552752&type=live";
  router.checkNow();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(readyCalls, 1);
  assert.deepEqual(events, ["mount:269232552752:e2"]);

  // 3. SPA 关闭直播浮层：房间模块干净销毁
  currentUrl = "https://www.douyin.com/search/CS?from_search=true&type=live";
  router.checkNow();
  await Promise.resolve();
  assert.deepEqual(events, ["mount:269232552752:e2", "dispose:269232552752:e2"]);

  // ROOM_READY_SELECTORS 必须包含 .douyin-player 与 #chatroom 以兼容主站浮层 DOM
  assert.ok(ROOM_READY_SELECTORS.includes(".douyin-player"));
  assert.ok(ROOM_READY_SELECTORS.includes("#chatroom"));

  lifecycle.stop();
});

test("v0.2.3 回归：lifecycle 非直播主站页跳过 persist 模块挂载、支持按需 ensureModuleMounted、单次 unmount 防重、错误清理与定时器不泄漏", async () => {
  const events = [];
  const bus = createEventBus();
  const fakeChatObserver = { id: "shared-chat-observer" };

  let currentUrl = "https://www.douyin.com/video/111";
  const router = createRouter({
    win: null,
    getUrl: () => currentUrl,
    pollMs: 0,
  });

  let resolveAsyncMount = null;
  let unmountCalls = 0;
  let dupCleanupCalls = 0;
  let seenChatObserver = null;
  let mountAttempts = 0;
  let shouldThrow = true;

  const persistPanel = defineModule({
    id: "panel",
    routes: ["room", "non-room"],
    persist: true,
    mount(ctx) {
      seenChatObserver = ctx.chatObserver;
      events.push("mount:panel");
      return () => events.push("dispose:panel");
    },
  });

  const asyncRoomMod = defineModule({
    id: "async-room",
    routes: ["room"],
    mount(ctx) {
      const sharedCleanup = () => {
        dupCleanupCalls += 1;
      };
      ctx.onCleanup(sharedCleanup);
      // 验证 ctx.setTimeout / clearTimeout 可用且不会阻塞清理
      const tid = ctx.setTimeout(() => events.push("should-not-fire"), 5000);
      ctx.clearTimeout(tid);
      return new Promise((resolve) => {
        resolveAsyncMount = () => resolve(sharedCleanup);
      });
    },
    unmount() {
      unmountCalls += 1;
    },
  });

  const flakyMod = defineModule({
    id: "flaky-room",
    routes: ["room"],
    mount(ctx) {
      mountAttempts += 1;
      ctx.onCleanup(() => events.push(`partial-cleanup:${mountAttempts}`));
      if (shouldThrow) {
        shouldThrow = false;
        throw new Error("boom sync mount");
      }
      events.push(`mount:flaky:${mountAttempts}`);
    },
  });

  const registry = createRegistry([persistPanel, asyncRoomMod, flakyMod]);
  const lifecycle = createLifecycle({
    registry,
    router,
    services: { eventBus: bus, chatObserver: fakeChatObserver },
    waitForRoomReadyFn: async () => ({ id: "room" }),
  });

  // 1. 非直播 www.douyin.com 页不得挂载 persist:true 模块
  lifecycle.start();
  await Promise.resolve();
  assert.deepEqual(lifecycle.getMountedModuleIds(), []);
  assert.deepEqual(events, []);

  // 2. 点击油猴菜单触发 ensureModuleMounted("panel") 按需懒挂载，且透传 services.chatObserver
  assert.equal(lifecycle.ensureModuleMounted("panel"), true);
  assert.equal(seenChatObserver, fakeChatObserver);
  assert.deepEqual(events, ["mount:panel"]);

  // 3. 进入直播间：flakyMod 同步抛错时执行部分清理并移除僵尸项；asyncRoomMod 挂载挂起
  currentUrl = "https://www.douyin.com/live/555";
  router.checkNow();
  await Promise.resolve();
  await Promise.resolve();
  assert.ok(events.includes("partial-cleanup:1"));
  assert.equal(lifecycle.getMountedModuleIds().includes("flaky-room"), false);

  // 4. asyncRoomMod 未 resolve 前切房：disposeRouteModules 触发一次 unmount，
  //    随后旧 Promise resolve 时绝不得二次触发 unmount，且 sharedCleanup 仅执行一次
  currentUrl = "https://www.douyin.com/live/666";
  router.checkNow();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(unmountCalls, 1);
  assert.equal(dupCleanupCalls, 1);

  resolveAsyncMount();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(unmountCalls, 1, "异步 mount 竞态切房后 unmount 至多执行一次");
  assert.equal(dupCleanupCalls, 1, "onCleanup 与 return disposer 为同一函数时不得重复执行");
  assert.ok(events.includes("mount:flaky:2"), "上次 mount 失败被移除后，下次切房可重新挂载");

  lifecycle.stop();
});
