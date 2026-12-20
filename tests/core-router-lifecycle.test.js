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

test("createRouter 三层 SPA 监听（urlchange / pushState / popstate / 同房去重）", () => {
  let href = "https://live.douyin.com/111";
  const listeners = new Map();
  const mockWin = {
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
    pushState(_state, _title, url) {
      href = new URL(url, "https://live.douyin.com").href;
    },
    replaceState(_state, _title, url) {
      href = new URL(url, "https://live.douyin.com").href;
    },
  };

  const router = createRouter({
    win: mockWin,
    history: mockHistory,
    pollMs: 0,
  });

  const changes = [];
  router.onRouteChange((next, prev) => changes.push([prev.key, next.key]));
  router.start();

  // 同房仅改 query 不应触发切房
  mockHistory.replaceState({}, "", "/111?enter_from=share");
  assert.equal(changes.length, 0);

  // pushState 切房触发
  mockHistory.pushState({}, "", "/222");
  assert.deepEqual(changes, [["room:111", "room:222"]]);

  // urlchange 切去非房间页触发
  href = "https://live.douyin.com/follow";
  mockWin.dispatch("urlchange", { url: href });
  assert.deepEqual(changes[1], ["room:222", "follow:/follow"]);

  // popstate 切回房间页
  href = "https://live.douyin.com/333";
  mockWin.dispatch("popstate", {});
  assert.deepEqual(changes[2], ["follow:/follow", "room:333"]);

  router.stop();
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

  // 点击搜索页直播卡片：Tampermonkey 在沙箱 window 派发 urlchange
  href = "https://www.douyin.com/search/CS?from_search=true&live_web_rid=269232552752&type=live";
  mockSandboxWin.dispatch("urlchange", { url: href });
  assert.deepEqual(changes[0], ["non-room:www:/search/CS", "room:www:269232552752", true, "269232552752"]);

  // 切换到另一个直播间浮层
  href = "https://www.douyin.com/search/CS?from_search=true&live_web_rid=998877&type=live";
  mockSandboxWin.dispatch("urlchange", { url: href });
  assert.deepEqual(changes[1], ["room:www:269232552752", "room:www:998877", true, "998877"]);

  // 关闭直播间浮层，回到搜索结果页
  href = "https://www.douyin.com/search/CS?from_search=true&type=live";
  mockSandboxWin.dispatch("urlchange", { url: href });
  assert.deepEqual(changes[2], ["room:www:998877", "non-room:www:/search/CS", false, null]);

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
