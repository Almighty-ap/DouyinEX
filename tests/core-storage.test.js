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
