import test from "node:test";
import assert from "node:assert/strict";
import {
  parseKeywords,
  matchKeywords,
  parseLevelFromSrc,
  createRepeatFilter,
  isActionableChatText,
} from "../src/lib/filter.js";
import { createStorage, createMemoryBackend } from "../src/core/storage.js";
import { createChatSender } from "../src/core/chatSender.js";
import {
  clampLoopConfig,
  parseLoopTexts,
  LOOP_MIN_FLOOR_MS,
  mountLegacyChatLoop,
  startLoop,
  stopLoop,
  isLoopRunning,
} from "../src/packages/Chat/Loop.js";

test("parseKeywords 支持子串与正则，忽略空行与非法正则", () => {
  const rules = parseKeywords("刷屏\n\n/^6{3,}$/i\n/(/\n");
  assert.equal(rules.length, 3);
  assert.equal(rules[0].type, "str");
  assert.equal(rules[1].type, "re");
  assert.equal(rules[2].type, "str"); // 非法正则退化
});

test("matchKeywords 命中判断", () => {
  const rules = parseKeywords("刷屏\n/^6{3,}$/");
  assert.equal(matchKeywords("不要刷屏", rules), true);
  assert.equal(matchKeywords("6666", rules), true);
  assert.equal(matchKeywords("66", rules), false);
});

test("parseLevelFromSrc 提取用户等级", () => {
  const src = "https://p11.douyinpic.com/img/webcast/new_user_grade_level_v1_9.png~tplv-obj.image";
  assert.equal(parseLevelFromSrc(src), 9);
  assert.equal(parseLevelFromSrc("https://x/y.png"), null);
  assert.equal(parseLevelFromSrc(undefined), null);
});

test("isActionableChatText 只给正常聊天正文挂 +1 / 收藏", () => {
  assert.equal(isActionableChatText("小明：这波操作可以"), true);
  assert.equal(isActionableChatText("  来了 "), false); // 进场提示
  assert.equal(isActionableChatText("亚托狗史 来了"), false);
  assert.equal(isActionableChatText(""), false); // 空正文（系统占位条目）
  assert.equal(isActionableChatText("   "), false);
  assert.equal(isActionableChatText(null), false);
  assert.equal(isActionableChatText(undefined), false);
  assert.equal(isActionableChatText("来了就别走"), true); // 只在结尾判定进场
});

test("createRepeatFilter 窗口内重复判定，过期后重置", () => {
  const isRepeat = createRepeatFilter(1000);
  assert.equal(isRepeat("哈哈", 0), false);
  assert.equal(isRepeat("哈哈", 500), true);
  assert.equal(isRepeat("哈哈", 2000), false);
});

test("BUG-5：循环发送间隔强锁 loopMin >= 1000、loopMax >= loopMin、loopLimitMin >= 1", () => {
  const clampedZero = clampLoopConfig({
    loopTexts: "  666 \n\n  好听  \r\n",
    loopMin: 0,
    loopMax: 200,
    loopLimitMin: 0,
    loopRandom: true,
  });
  assert.deepEqual(clampedZero.texts, ["666", "好听"]);
  assert.equal(clampedZero.loopMin, LOOP_MIN_FLOOR_MS);
  assert.equal(clampedZero.loopMax, LOOP_MIN_FLOOR_MS);
  assert.equal(clampedZero.loopLimitMin, 1);
  assert.equal(clampedZero.loopRandom, true);

  const clampedInverted = clampLoopConfig({ loopMin: 4000, loopMax: 1500, loopLimitMin: -3 });
  assert.equal(clampedInverted.loopMin, 4000);
  assert.equal(clampedInverted.loopMax, 4000);
  assert.equal(clampedInverted.loopLimitMin, 1);

  assert.deepEqual(parseLoopTexts("  a \n\n b "), ["a", "b"]);

  const store = createStorage({ backend: createMemoryBackend() });
  assert.equal(store.setSetting("loopMin", 0), 1000);
  assert.equal(store.setSetting("loopMax", 200), 1000);
  assert.equal(store.setSetting("loopLimitMin", 0), 1);
});

test("legacy-chat-loop：面板关闭/切 Tab 触发 tabSignal abort 不终止循环，仅切房 roomSignal abort 停止", async () => {
  const store = createStorage({ backend: createMemoryBackend() });
  store.setSetting("loopTexts", "加油");
  store.setSetting("loopMin", 1000);
  store.setSetting("loopMax", 1000);

  const sent = [];
  const sender = createChatSender({ doc: null });
  sender.registerSenderTier(30, "mock", async (text) => {
    sent.push(text);
    return true;
  });

  const roomAc = new AbortController();
  const tabAc = new AbortController();
  const dispose = mountLegacyChatLoop({
    storage: store,
    chatSender: sender,
    signal: roomAc.signal,
  });

  try {
    // 即使传入带 tabSignal 的上下文，startLoop 也绝不用 tabSignal 覆盖房间生命周期
    startLoop({ storage: store, chatSender: sender, signal: tabAc.signal });
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(isLoopRunning(), true);
    assert.deepEqual(sent, ["加油"]);

    // 模拟关闭面板或切换 Tab：tabAc.abort() 后循环必须继续保持运行态
    tabAc.abort();
    await Promise.resolve();
    assert.equal(isLoopRunning(), true);

    // 模拟 SPA 切房：roomAc.abort() 后循环必须立即停止
    roomAc.abort();
    assert.equal(isLoopRunning(), false);
  } finally {
    stopLoop();
    dispose();
  }
});
