import test from "node:test";
import assert from "node:assert/strict";
import {
  createStorage,
  createMemoryBackend,
  createLeaderElection,
  STORAGE_KEYS,
} from "../src/core/storage.js";

test("localStorage 非 GM 环境下的 dyex_settings -> v2 迁移与所有分片键初始化", () => {
  const legacy = {
    autoFull: true,
    autoWebFull: true, // 应自动消解为 autoFull=true, autoWebFull=false
    simpleRestore: { gift: false, lucky: true, effect: true },
    ballPos: { left: 32, top: 88 },
    dmFavorites: ["收藏A"],
    chatHistory: ["历史1"],
    shieldKeywords: "词1",
    loopLines: ["轮播1", "轮播2"],
  };

  const backend = createMemoryBackend(
    { [STORAGE_KEYS.LEGACY_LS]: legacy },
    { mode: "localStorage" }
  );
  const store = createStorage({ backend });
  const s = store.getSettings();

  assert.equal(s.autoFull, true);
  assert.equal(s.autoWebFull, false);
  assert.deepEqual(s.simpleRestore, { gift: false, lucky: true, effect: true });
  assert.deepEqual(s.ballPos, { left: 32, top: 88 });
  assert.deepEqual(store.getShard(STORAGE_KEYS.FAVORITES), ["收藏A"]);
  assert.deepEqual(store.getShard(STORAGE_KEYS.HISTORY), ["历史1"]);
  assert.deepEqual(store.getShard(STORAGE_KEYS.BLACKLIST), { users: [], rooms: {} });
  assert.equal(store.getShard(STORAGE_KEYS.LOOP_PRESETS).length, 1);
  assert.deepEqual(store.getShard(STORAGE_KEYS.LOOP_PRESETS)[0].lines, ["轮播1", "轮播2"]);
  assert.deepEqual(store.getShard(STORAGE_KEYS.FOLLOW_WATCH), []);
  assert.deepEqual(store.getShard(STORAGE_KEYS.ROOM_PREFS), {});

  // 旧 localStorage 备份原封不动
  assert.deepEqual(backend._dump()[STORAGE_KEYS.LEGACY_LS], legacy);
});

test("多标签页远端变更同步（设置键与分片键）", () => {
  const backend = createMemoryBackend();
  const store = createStorage({ backend });
  store.getSettings(); // 初始化并挂载 watcher

  const settingEvents = [];
  const shardEvents = [];
  store.onSettingChange((k, v, meta) => settingEvents.push([k, v, !!meta?.remote]));
  store.onShardChange(STORAGE_KEYS.FAVORITES, (v, meta) => shardEvents.push([v, !!meta?.remote]));

  backend.simulateRemoteChange(STORAGE_KEYS.SETTINGS, {
    schemaVersion: 2,
    autoQuality: false,
    hideGiftBar: true,
  });

  assert.equal(store.getSettings().autoQuality, false);
  assert.equal(store.getSettings().hideGiftBar, true);
  assert.ok(settingEvents.some(([k, v, r]) => k === "hideGiftBar" && v === true && r === true));

  backend.simulateRemoteChange(STORAGE_KEYS.FAVORITES, ["远端新收藏"]);
  assert.deepEqual(store.getSettings().dmFavorites, ["远端新收藏"]);
  assert.deepEqual(shardEvents, [[["远端新收藏"], true]]);

  store.destroy();
});

test("exportAllConfig / importAllConfig 事务校验与 resetAllConfig 选择性保留", () => {
  const legacyBackup = { autoQuality: false };
  const backend = createMemoryBackend({ [STORAGE_KEYS.LEGACY_GM]: legacyBackup });
  const store = createStorage({ backend });

  store.setSetting("hideGiftBar", true);
  store.setSetting("dmFavorites", ["好家伙"]);
  store.setShard(STORAGE_KEYS.ROOM_PREFS, { "123": { quality: "origin" } });

  const exported = store.exportAllConfig();
  assert.equal(exported.app, "DouyinEX");
  assert.equal(exported.schemaVersion, 2);
  assert.equal(exported.settings.hideGiftBar, true);
  assert.deepEqual(exported.shards[STORAGE_KEYS.FAVORITES], ["好家伙"]);
  assert.deepEqual(exported.shards[STORAGE_KEYS.ROOM_PREFS], { "123": { quality: "origin" } });

  // 非法 JSON / 非法结构必须报错且不污染现有配置
  assert.throws(() => store.importAllConfig("{bad json"), /Invalid JSON/);
  assert.throws(() => store.importAllConfig({ app: "OtherApp", settings: {} }), /Unsupported/);
  assert.throws(() => store.importAllConfig({ settings: "nope" }), /settings must be an object/);
  assert.equal(store.getSettings().hideGiftBar, true);

  // 导入含越界值的 JSON 时自动走 Schema 清洗
  const res = store.importAllConfig(
    JSON.stringify({
      app: "DouyinEX",
      schemaVersion: 2,
      settings: { hideGiftBar: false, loopMin: 10, loopMax: 50, autoFull: true, autoWebFull: true },
      shards: { [STORAGE_KEYS.FAVORITES]: ["  导入1  ", "导入1"] },
    })
  );
  assert.equal(res.ok, true);
  assert.equal(store.getSettings().loopMin, 1000);
  assert.equal(store.getSettings().loopMax, 1000);
  assert.equal(store.getSettings().autoFull, true);
  assert.equal(store.getSettings().autoWebFull, false);
  assert.deepEqual(store.getSettings().dmFavorites, ["导入1"]);

  // resetAllConfig 支持 keepShards 与 keepKeys，且不删旧备份
  store.resetAllConfig({ keepShards: [STORAGE_KEYS.FAVORITES], keepKeys: ["autoFull"] });
  assert.equal(store.getSettings().autoFull, true);
  assert.equal(store.getSettings().loopMin, 3000);
  assert.deepEqual(store.getSettings().dmFavorites, ["导入1"]);
  assert.deepEqual(backend._dump()[STORAGE_KEYS.LEGACY_GM], legacyBackup);
  store.destroy();
});

test("registerSettingsSchema 动态注册并立即清洗已加载缓存", () => {
  const backend = createMemoryBackend({
    [STORAGE_KEYS.SETTINGS]: { schemaVersion: 2, audioGain: 99 },
  });
  const store = createStorage({ backend });
  assert.equal(store.getSettings().audioGain, 99);

  store.registerSettingsSchema({
    audioGain: { type: "number", min: 1, max: 4, integer: false, default: 1 },
    customFlag: { type: "boolean", default: true },
  });

  assert.equal(store.getSettings().audioGain, 4);
  assert.equal(store.getSettings().customFlag, true);
  store.setSetting("audioGain", 2.5);
  assert.equal(store.getSettings().audioGain, 2.5);
  store.destroy();
});

test("createLeaderElection 支持 BroadcastChannel + localStorage 租约切换与消息广播", () => {
  const kv = new Map();
  const mockStorage = {
    getItem: (k) => (kv.has(k) ? kv.get(k) : null),
    setItem: (k, v) => kv.set(k, String(v)),
    removeItem: (k) => kv.delete(k),
  };

  const channels = new Set();
  class MockBroadcastChannel {
    constructor(name) {
      this.name = name;
      this.onmessage = null;
      channels.add(this);
    }
    postMessage(data) {
      for (const ch of channels) {
        if (ch !== this && ch.name === this.name && typeof ch.onmessage === "function") {
          ch.onmessage({ data: structuredClone(data) });
        }
      }
    }
    close() {
      channels.delete(this);
    }
  }

  let clock = 1000;
  const tabA = createLeaderElection("follow", {
    tabId: "tab-a",
    leaseMs: 5000,
    heartbeatMs: 60000,
    storage: mockStorage,
    BroadcastChannelCtor: MockBroadcastChannel,
    now: () => clock,
  });
  const tabB = createLeaderElection("follow", {
    tabId: "tab-b",
    leaseMs: 5000,
    heartbeatMs: 60000,
    storage: mockStorage,
    BroadcastChannelCtor: MockBroadcastChannel,
    now: () => clock,
  });

  const received = [];
  tabB.onMessage((payload) => received.push(payload));

  try {
    assert.equal(tabA.start(), true);
    assert.equal(tabB.start(), false);
    assert.equal(tabA.isLeader(), true);
    assert.equal(tabB.isLeader(), false);

    tabA.broadcast({ liveCount: 3 });
    assert.deepEqual(received, [{ liveCount: 3 }]);

    // tabA 主动退出后广播 resign，tabB 立即接管为主
    tabA.stop();
    assert.equal(tabA.isLeader(), false);
    assert.equal(tabB.isLeader(), true);

    // 模拟租约过期后新 tab 接管
    clock += 10000;
    const tabC = createLeaderElection("follow", {
      tabId: "tab-c",
      leaseMs: 5000,
      heartbeatMs: 60000,
      storage: mockStorage,
      BroadcastChannelCtor: MockBroadcastChannel,
      now: () => clock,
    });
    assert.equal(tabC.start(), true);
    tabC.stop();
  } finally {
    tabA.stop();
    tabB.stop();
  }
});

test("v0.2.3 回归：v1->v2 迁移绝不覆盖已存在新分片、Stage 1 保留 200 条历史、peekFlag 零迁移零监听", () => {
  const legacyHistory = Array.from({ length: 120 }, (_, i) => `old-${i}`);
  const backend = createMemoryBackend({
    [STORAGE_KEYS.LEGACY_GM]: {
      keepalive: true,
      dmFavorites: ["旧收藏"],
      chatHistory: legacyHistory,
    },
    // 预设已存在的新分片值，迁移不得覆盖
    [STORAGE_KEYS.FAVORITES]: ["保留的新收藏"],
  });

  const watchedKeys = [];
  const origAddListener = backend.addChangeListener.bind(backend);
  backend.addChangeListener = (key, fn) => {
    watchedKeys.push(key);
    return origAddListener(key, fn);
  };

  const store = createStorage({ backend });

  // peekFlag 读取核心开关不触发迁移也不挂载监听器
  assert.equal(store.peekFlag("keepalive", false), true);
  assert.equal(store.peekFlag("preserveDrawingBuffer", true), true);
  assert.equal(watchedKeys.length, 0, "peekFlag 不得挂载同步监听器");
  assert.equal(backend.has(STORAGE_KEYS.META), false, "peekFlag 不得触发迁移");

  // 触发加载与迁移
  const s = store.getSettings();
  assert.deepEqual(s.dmFavorites, ["保留的新收藏"], "已存在的新分片绝不可被迁移覆盖");
  assert.equal(s.chatHistory.length, 120, "Stage 1 迁移与加载不得把 120 条历史截断至 50 条");
  assert.equal(s.chatHistory[119], "old-119");

  // 不再急切监听未落地的 Plan B 分片
  assert.equal(watchedKeys.includes(STORAGE_KEYS.FOLLOW_WATCH), false);
  assert.equal(watchedKeys.includes(STORAGE_KEYS.ROOM_PREFS), false);
  assert.equal(watchedKeys.includes(STORAGE_KEYS.SETTINGS), true);
  assert.equal(watchedKeys.includes(STORAGE_KEYS.FAVORITES), true);
  store.destroy();
});

test("v0.2.3 回归：跨标签页防 Lost-Update、setSettings 单次原子批量写、getSettings 不可变快照与监听器错误隔离", () => {
  const backend = createMemoryBackend();
  let settingsWriteCount = 0;
  const origSet = backend.set.bind(backend);
  backend.set = (key, value) => {
    if (key === STORAGE_KEYS.SETTINGS) settingsWriteCount += 1;
    return origSet(key, value);
  };

  const tabA = createStorage({ backend });
  const tabB = createStorage({ backend });
  tabA.getSettings();
  tabB.getSettings();

  // 跨标签页并发修改不同键：tabA 改 hideGiftBar，未收到同步事件的 tabB 改 autoQuality，两者都必须保留
  tabA.setSetting("hideGiftBar", true);
  tabB.setSetting("autoQuality", false);
  const onDisk = backend.get(STORAGE_KEYS.SETTINGS);
  assert.equal(onDisk.hideGiftBar, true, "Tab A 的 hideGiftBar 不得被 Tab B 覆写丢失");
  assert.equal(onDisk.autoQuality, false, "Tab B 的 autoQuality 必须正确落盘");

  // setSettings 批量写入仅触发 1 次主设置落盘，且强制互斥与 BUG-5 约束
  settingsWriteCount = 0;
  const events = [];
  tabA.onSettingChange(() => {
    throw new Error("bad listener");
  });
  tabA.onSettingChange((k, v) => events.push([k, v]));

  const snap = tabA.setSettings({
    autoWebFull: true,
    autoFull: true,
    loopMin: 6000,
    loopMax: 2000,
    dmFontSize: 26,
  });
  assert.equal(settingsWriteCount, 1, "setSettings 多键批量更新仅应触发 1 次主设置写入");
  assert.equal(snap.autoFull, true);
  assert.equal(snap.autoWebFull, false);
  assert.equal(snap.loopMin, 6000);
  assert.equal(snap.loopMax, 6000);
  assert.equal(snap.dmFontSize, 26);
  // 即使前一个监听器抛错，后续监听器仍正常收到通知
  assert.ok(events.some(([k, v]) => k === "dmFontSize" && v === 26));

  // getSettings 返回冻结不可变快照，外部误改不会污染内部缓存
  const frozen = tabA.getSettings();
  assert.equal(Object.isFrozen(frozen), true);
  assert.throws(() => {
    frozen.dmFontSize = 12;
  }, TypeError);
  assert.throws(() => {
    frozen.dmFavorites.push("injected");
  }, TypeError);
  assert.equal(tabA.getSettings().dmFontSize, 26);

  // 远端同步收到 undefined / 非对象不得把配置重置为默认
  backend.simulateRemoteChange(STORAGE_KEYS.SETTINGS, undefined);
  assert.equal(tabA.getSettings().dmFontSize, 26);

  tabA.destroy();
  tabB.destroy();
});

test("v0.2.3 回归：localStorage 后端收到损坏 JSON storage 事件时直接忽略，不以 undefined 覆盖设置；写入异常返回 false", async () => {
  const { createRuntimeBackend } = await import("../src/core/storage.js");
  const prevWin = globalThis.window;
  const prevLS = globalThis.localStorage;
  const prevGMGet = globalThis.GM_getValue;
  const prevGMSet = globalThis.GM_setValue;

  const kv = new Map();
  let throwOnSet = false;
  const storageListeners = new Set();

  globalThis.GM_getValue = undefined;
  globalThis.GM_setValue = undefined;
  globalThis.localStorage = {
    getItem: (k) => (kv.has(k) ? kv.get(k) : null),
    setItem: (k, v) => {
      if (throwOnSet) throw new Error("QuotaExceededError");
      kv.set(k, String(v));
    },
    removeItem: (k) => kv.delete(k),
  };
  globalThis.window = {
    addEventListener(type, fn) {
      if (type === "storage") storageListeners.add(fn);
    },
    removeEventListener(type, fn) {
      if (type === "storage") storageListeners.delete(fn);
    },
  };

  try {
    const lsBackend = createRuntimeBackend();
    assert.equal(lsBackend.mode, "localStorage");
    const store = createStorage({ backend: lsBackend });
    store.setSetting("dmFontSize", 30);
    assert.equal(store.getSettings().dmFontSize, 30);

    // 派发损坏 JSON 的 storage 事件：必须直接忽略，不得重置 dmFontSize 回默认值 20
    for (const fn of storageListeners) {
      fn({ key: STORAGE_KEYS.SETTINGS, oldValue: null, newValue: "{broken-json" });
    }
    assert.equal(store.getSettings().dmFontSize, 30);

    // 写入抛 QuotaExceededError 时返回 false 而非抛出未捕获异常
    throwOnSet = true;
    assert.equal(lsBackend.set(STORAGE_KEYS.SETTINGS, { a: 1 }), false);

    store.destroy();
    assert.equal(storageListeners.size, 0);
  } finally {
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevLS === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevLS;
    if (prevGMGet === undefined) delete globalThis.GM_getValue;
    else globalThis.GM_getValue = prevGMGet;
    if (prevGMSet === undefined) delete globalThis.GM_setValue;
    else globalThis.GM_setValue = prevGMSet;
  }
});
