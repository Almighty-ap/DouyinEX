import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULTS,
  normalizeSettings,
  resetSettingsCacheForTest,
  getSettings,
  setSetting,
  onSettingChange,
} from "../src/common/settings.js";
import { createStorage, createMemoryBackend, STORAGE_KEYS } from "../src/core/storage.js";

test("DEFAULTS 包含 autoFull 与 hideGiftBar 且默认关闭", () => {
  assert.equal(DEFAULTS.autoWebFull, false);
  assert.equal(DEFAULTS.autoFull, false);
  assert.equal(DEFAULTS.hideGiftBar, false);
  assert.equal(DEFAULTS.fullscreenFoldChat, true);
});

test("normalizeSettings 在同时开启 autoFull 与 autoWebFull 时自动消解冲突", () => {
  const s = normalizeSettings({ autoFull: true, autoWebFull: true });
  assert.equal(s.autoFull, true);
  assert.equal(s.autoWebFull, false);
});

test("DEFAULTS 含弹幕显示与收藏默认值，normalizeSettings 夹取非法值", () => {
  assert.equal(DEFAULTS.dmFontSize, 20);
  assert.equal(DEFAULTS.dmOpacity, 80);
  assert.equal(DEFAULTS.dmSpeed, 5);
  assert.equal(DEFAULTS.dmArea, "half");
  assert.equal(DEFAULTS.dmAvoidOverlap, false);
  assert.deepEqual(DEFAULTS.dmFavorites, []);

  const s = normalizeSettings({
    dmFontSize: 999,
    dmOpacity: 0,
    dmSpeed: 99,
    dmArea: "nope",
    dmAvoidOverlap: 1,
    dmFavorites: [" 收藏这条 ", "收藏这条", 3, ""],
  });
  assert.equal(s.dmFontSize, 40);
  assert.equal(s.dmOpacity, 20);
  assert.equal(s.dmSpeed, 10);
  assert.equal(s.dmArea, "half");
  assert.equal(s.dmAvoidOverlap, true);
  assert.deepEqual(s.dmFavorites, ["收藏这条"]);
  assert.deepEqual(DEFAULTS.dmFavorites, []);

  const d = normalizeSettings();
  assert.equal(d.dmFontSize, 20);
  assert.equal(d.dmOpacity, 80);
  assert.equal(d.dmSpeed, 5);
  assert.equal(d.dmArea, "half");
  assert.equal(d.dmAvoidOverlap, false);
  assert.equal(normalizeSettings({ dmAvoidOverlap: "no" }).dmAvoidOverlap, true);
  assert.equal(normalizeSettings({ dmAvoidOverlap: null }).dmAvoidOverlap, false);
});

test("setSetting 保证 autoFull 与 autoWebFull 双向互斥并触发变更通知", () => {
  resetSettingsCacheForTest();
  const events = [];
  const off = onSettingChange((k, v) => events.push([k, v]));

  try {
    setSetting("autoWebFull", true);
    assert.equal(getSettings().autoWebFull, true);
    assert.equal(getSettings().autoFull, false);

    events.length = 0;
    setSetting("autoFull", true);
    assert.equal(getSettings().autoFull, true);
    assert.equal(getSettings().autoWebFull, false);
    assert.deepEqual(events, [
      ["autoWebFull", false],
      ["autoFull", true],
    ]);

    events.length = 0;
    setSetting("autoWebFull", true);
    assert.equal(getSettings().autoWebFull, true);
    assert.equal(getSettings().autoFull, false);
    assert.deepEqual(events, [
      ["autoFull", false],
      ["autoWebFull", true],
    ]);

    setSetting("hideGiftBar", true);
    assert.equal(getSettings().hideGiftBar, true);
  } finally {
    off();
  }
});

test("BUG-5 修复：setSetting 对循环发送间隔与限时强制走单键归一化夹取", () => {
  resetSettingsCacheForTest();
  const events = [];
  const off = onSettingChange((k, v) => events.push([k, v]));

  try {
    setSetting("loopMin", 0);
    assert.equal(getSettings().loopMin, 1000);

    setSetting("loopMin", -500);
    assert.equal(getSettings().loopMin, 1000);

    // loopMin 超过当前 loopMax 时自动同步拉高 loopMax，确保 loopMax >= loopMin
    events.length = 0;
    setSetting("loopMin", 8000);
    assert.equal(getSettings().loopMin, 8000);
    assert.equal(getSettings().loopMax, 8000);
    assert.deepEqual(events, [
      ["loopMin", 8000],
      ["loopMax", 8000],
    ]);

    // loopMax 低于当前 loopMin 时强制钳制至 loopMin
    setSetting("loopMax", 2000);
    assert.equal(getSettings().loopMax, 8000);

    setSetting("loopLimitMin", 0);
    assert.equal(getSettings().loopLimitMin, 1);

    setSetting("dmFontSize", 999);
    assert.equal(getSettings().dmFontSize, 40);

    setSetting("dmArea", "invalid-area");
    assert.equal(getSettings().dmArea, "half");
  } finally {
    off();
  }
});

test("v1 -> v2 存储迁移幂等、保留全部存量字段与只读旧键备份", () => {
  const legacySnapshot = {
    autoQuality: false,
    simpleMode: true,
    simpleRestore: { gift: true, lucky: true, effect: false },
    ballPos: { left: 120, top: 240 },
    dmFavorites: ["  666  ", "666", "打卡"],
    chatHistory: ["你好", "再见"],
    shieldKeywords: "广告\n/^刷屏$/",
    loopLines: ["第一句", "第二句"],
    loopMin: 0,
    loopLimitMin: 0,
  };

  const backend = createMemoryBackend({ [STORAGE_KEYS.LEGACY_GM]: legacySnapshot }, { mode: "gm" });
  const s1 = createStorage({ backend });
  const loaded = s1.getSettings();

  assert.equal(loaded.autoQuality, false);
  assert.equal(loaded.simpleMode, true);
  assert.deepEqual(loaded.simpleRestore, { gift: true, lucky: true, effect: false });
  assert.deepEqual(loaded.ballPos, { left: 120, top: 240 });
  assert.deepEqual(loaded.dmFavorites, ["666", "打卡"]);
  assert.deepEqual(loaded.chatHistory, ["你好", "再见"]);
  assert.equal(loaded.shieldKeywords, "广告\n/^刷屏$/");
  assert.equal(loaded.loopTexts, "第一句\n第二句");
  assert.equal(loaded.loopMin, 1000);
  assert.equal(loaded.loopLimitMin, 1);

  // 分片键与 schemaVersion 均已落盘，且旧键完好无损
  const dump = backend._dump();
  assert.equal(dump[STORAGE_KEYS.SETTINGS].schemaVersion, 2);
  assert.equal("dmFavorites" in dump[STORAGE_KEYS.SETTINGS], false);
  assert.deepEqual(dump[STORAGE_KEYS.FAVORITES], ["666", "打卡"]);
  assert.deepEqual(dump[STORAGE_KEYS.HISTORY], ["你好", "再见"]);
  assert.deepEqual(dump[STORAGE_KEYS.LEGACY_GM], legacySnapshot);

  // 修改 v2 数据后再次实例化存储，不得被旧键覆盖（幂等）
  s1.setSetting("simpleMode", false);
  const s2 = createStorage({ backend });
  assert.equal(s2.getSettings().simpleMode, false);
  assert.deepEqual(backend._dump()[STORAGE_KEYS.LEGACY_GM], legacySnapshot);

  // Stage 1 迁移与快照保护：getSettings() 返回冻结对象，且 >50 条历史不被截断
  assert.equal(Object.isFrozen(s2.getSettings()), true);
  const longHistory = Array.from({ length: 85 }, (_, i) => `h-${i}`);
  const bLong = createMemoryBackend({ [STORAGE_KEYS.LEGACY_GM]: { chatHistory: longHistory } }, { mode: "gm" });
  const sLong = createStorage({ backend: bLong });
  assert.equal(sLong.getSettings().chatHistory.length, 85);
});
