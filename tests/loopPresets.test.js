import test from "node:test";
import assert from "node:assert/strict";
import {
  DEFAULT_PRESET_ID,
  LOOP_CIRCUIT_BREAKER_LIMIT,
  LOOP_LIMIT_MIN_CEIL,
  LOOP_LIMIT_MIN_FLOOR,
  LOOP_MIN_FLOOR_MS,
  clampLoopTiming,
  createCircuitBreaker,
  createLoopPreset,
  createLoopRunner,
  deleteLoopPreset,
  normalizeLoopPresets,
  pickNextLoopLine,
  renameLoopPreset,
  resolveActivePreset,
  updateLoopPreset,
} from "../src/lib/loopPresets.js";
import { createMemoryBackend, createStorage, STORAGE_KEYS } from "../src/core/storage.js";
import { createRegistry, defineModule } from "../src/core/registry.js";
import { createChatSender, createTokenBucket } from "../src/core/chatSender.js";
import loopPresetsModule, {
  getLoopPresetState,
  isLoopPresetRunning,
  mountLoopPresets,
  stopLoopPreset,
} from "../src/packages/LoopPresets/module.js";

test("loopPresets: 预设 CRUD（新建 / 切换 / 重命名 / 编辑文案 / 删除）与分片存储", () => {
  const store = createStorage({ backend: createMemoryBackend() });

  let presets = normalizeLoopPresets(store.getShard(STORAGE_KEYS.LOOP_PRESETS, []), store.getSettings());
  assert.equal(presets.length, 1);
  assert.equal(presets[0].id, DEFAULT_PRESET_ID);

  // 新建预设
  const created = createLoopPreset(
    presets,
    { name: "暖场词", lines: ["666", "支持主播"], loopMin: 2000, loopMax: 3500 },
    { now: () => 1700000000000 }
  );
  presets = created.presets;
  assert.equal(presets.length, 2);
  assert.equal(created.preset.name, "暖场词");
  assert.deepEqual(created.preset.lines, ["666", "支持主播"]);

  // 切换 active
  assert.equal(resolveActivePreset(presets, created.preset.id).id, created.preset.id);

  // 重命名
  const renamed = renameLoopPreset(presets, created.preset.id, "铁粉暖场");
  presets = renamed.presets;
  assert.equal(renamed.changed, true);
  assert.equal(resolveActivePreset(presets, created.preset.id).name, "铁粉暖场");

  // 空白名称拒绝改名
  const badRename = renameLoopPreset(presets, created.preset.id, "   ");
  assert.equal(badRename.changed, false);

  // 编辑文案与参数
  const edited = updateLoopPreset(presets, created.preset.id, {
    lines: "第一条\n\n  第二条  \n第三条",
    loopRandom: true,
    loopLimitMin: 15,
  });
  presets = edited.presets;
  assert.deepEqual(edited.preset.lines, ["第一条", "第二条", "第三条"]);
  assert.equal(edited.preset.loopRandom, true);
  assert.equal(edited.preset.loopLimitMin, 15);

  // 持久化写入 dyex:loopPresets 分片并读回
  store.setShard(STORAGE_KEYS.LOOP_PRESETS, presets);
  const reloaded = normalizeLoopPresets(store.getShard(STORAGE_KEYS.LOOP_PRESETS, []));
  assert.equal(reloaded.length, 2);
  assert.deepEqual(reloaded[1].lines, ["第一条", "第二条", "第三条"]);

  // 删除第二个预设，自动切回首个
  const del1 = deleteLoopPreset(presets, created.preset.id);
  assert.equal(del1.deleted, true);
  assert.equal(del1.presets.length, 1);
  assert.equal(del1.nextActiveId, DEFAULT_PRESET_ID);

  // 删除最后一个预设时重建干净默认预设，列表永不为空
  const delLast = deleteLoopPreset(del1.presets, DEFAULT_PRESET_ID);
  assert.equal(delLast.deleted, true);
  assert.equal(delLast.presets.length, 1);
  assert.deepEqual(delLast.presets[0].lines, []);
});

test("loopPresets: 旧版 loopLines 与 loopTexts 自动迁移及回退", () => {
  // 1) 数组形式 legacy.loopLines
  const fromArray = normalizeLoopPresets([], {
    loopLines: ["老词1", "  ", "老词2"],
    loopMin: 2500,
    loopMax: 4500,
    loopLimitMin: 10,
    loopRandom: true,
  });
  assert.equal(fromArray.length, 1);
  assert.deepEqual(fromArray[0].lines, ["老词1", "老词2"]);
  assert.equal(fromArray[0].loopMin, 2500);
  assert.equal(fromArray[0].loopMax, 4500);
  assert.equal(fromArray[0].loopLimitMin, 10);
  assert.equal(fromArray[0].loopRandom, true);

  // 2) 字符串形式 legacy.loopLines
  const fromLineStr = normalizeLoopPresets(null, { loopLines: "A\r\nB\n\nC" });
  assert.deepEqual(fromLineStr[0].lines, ["A", "B", "C"]);

  // 3) 旧版 loopTexts 回退
  const fromLoopTexts = normalizeLoopPresets([], { loopTexts: "旧1\n旧2", loopMin: 100 });
  assert.deepEqual(fromLoopTexts[0].lines, ["旧1", "旧2"]);
  assert.equal(fromLoopTexts[0].loopMin, LOOP_MIN_FLOOR_MS);

  // 4) storage v1→v2 迁移后自动对接 dyex:loopPresets 分片
  const backend = createMemoryBackend({
    [STORAGE_KEYS.LEGACY_GM]: {
      loopLines: ["v1弹幕A", "v1弹幕B"],
      loopMin: 200,
      loopMax: 150,
      loopLimitMin: 0,
    },
  });
  const store = createStorage({ backend });
  const settings = store.getSettings();
  const shard = store.getShard(STORAGE_KEYS.LOOP_PRESETS, []);
  const presets = normalizeLoopPresets(shard, settings);
  assert.equal(presets.length, 1);
  assert.deepEqual(presets[0].lines, ["v1弹幕A", "v1弹幕B"]);
  assert.equal(presets[0].loopMin, LOOP_MIN_FLOOR_MS);
  assert.equal(presets[0].loopMax, LOOP_MIN_FLOOR_MS);
  assert.equal(presets[0].loopLimitMin, LOOP_LIMIT_MIN_FLOOR);
});

test("loopPresets: BUG-5 间隔硬性安全钳位（loopMin >= 1000, loopMax >= loopMin, loopLimitMin >= 1）", () => {
  const zeroClamp = clampLoopTiming({ loopMin: 0, loopMax: 0, loopLimitMin: 0 });
  assert.equal(zeroClamp.loopMin, LOOP_MIN_FLOOR_MS);
  assert.equal(zeroClamp.loopMax, LOOP_MIN_FLOOR_MS);
  assert.equal(zeroClamp.loopLimitMin, LOOP_LIMIT_MIN_FLOOR);

  const negClamp = clampLoopTiming({ loopMin: -999, loopMax: 500, loopLimitMin: -5 });
  assert.equal(negClamp.loopMin, LOOP_MIN_FLOOR_MS);
  assert.equal(negClamp.loopMax, LOOP_MIN_FLOOR_MS);
  assert.equal(negClamp.loopLimitMin, LOOP_LIMIT_MIN_FLOOR);

  const inverted = clampLoopTiming({ loopMin: 6000, loopMax: 2000, loopLimitMin: 9999 });
  assert.equal(inverted.loopMin, 6000);
  assert.equal(inverted.loopMax, 6000);
  assert.equal(inverted.loopLimitMin, LOOP_LIMIT_MIN_CEIL);

  // updateLoopPreset 更新单个预设时同样硬钳位
  const init = normalizeLoopPresets([]);
  const patched = updateLoopPreset(init, init[0].id, {
    loopMin: 250,
    loopMax: 100,
    loopLimitMin: 0,
  });
  assert.equal(patched.preset.loopMin, 1000);
  assert.equal(patched.preset.loopMax, 1000);
  assert.equal(patched.preset.loopLimitMin, 1);
});

test("loopPresets: 顺序 / 随机取词器与连续 3 次失败熔断器", () => {
  const lines = ["A", "B", "C"];

  // 顺序轮播
  let cursor = 0;
  const seqPicked = [];
  for (let i = 0; i < 5; i++) {
    const res = pickNextLoopLine(lines, { random: false, cursor });
    seqPicked.push(res.line);
    cursor = res.nextCursor;
  }
  assert.deepEqual(seqPicked, ["A", "B", "C", "A", "B"]);

  // 随机取词（可注入确定性 RNG）
  const rngSeq = [0.9, 0.0, 0.4];
  let rIdx = 0;
  const randPicked = [];
  for (let i = 0; i < 3; i++) {
    randPicked.push(
      pickNextLoopLine(lines, { random: true, rng: () => rngSeq[rIdx++] }).line
    );
  }
  assert.deepEqual(randPicked, ["C", "A", "B"]);

  // 熔断计数器：连续 2 次失败后成功会清零；连续 3 次失败触发熔断
  const breaker = createCircuitBreaker(LOOP_CIRCUIT_BREAKER_LIMIT);
  assert.deepEqual(breaker.recordFailure(), { failures: 1, tripped: false });
  assert.deepEqual(breaker.recordFailure(), { failures: 2, tripped: false });
  assert.deepEqual(breaker.recordSuccess(), { failures: 0, tripped: false });
  assert.deepEqual(breaker.recordFailure(), { failures: 1, tripped: false });
  assert.deepEqual(breaker.recordFailure(), { failures: 2, tripped: false });
  assert.deepEqual(breaker.recordFailure(), { failures: 3, tripped: true });
  assert.equal(breaker.isTripped(), true);
});

test("loopPresets: 调度器熔断（连续 3 次失败停机）、草稿礼让豁免与 BUG-7 契约", async () => {
  const timers = [];
  let nextId = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = nextId++;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  const fakeClearTimeout = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };
  let clock = 10000;
  let editorText = "";
  let tierShouldFail = false;

  const runNextTickTimer = async () => {
    // 跳过超长 stopTimer（>= 60000ms），推进虚拟时钟并执行下一次发送 tick 定时器
    const next = timers.find((t) => !t.cleared && t.ms < 60000);
    assert.ok(next, "expected a scheduled loop tick timer");
    assert.ok(next.ms >= LOOP_MIN_FLOOR_MS, `BUG-5 violation: delay ${next.ms} < 1000ms`);
    next.cleared = true;
    clock += next.ms;
    await next.fn();
    await flushMicrotasks();
  };

  const fakeDoc = {
    activeElement: null,
    querySelector(sel) {
      if (sel.includes("editor-kit-container")) {
        return {
          get innerText() {
            return editorText;
          },
          contains: () => false,
          getClientRects: () => [{}],
        };
      }
      return null;
    },
    getElementById: () => null,
  };

  const sender = createChatSender({
    doc: fakeDoc,
    now: () => clock,
    autoRateLimiter: createTokenBucket({
      capacity: 10,
      refillIntervalMs: 1000,
      minGapMs: 0,
      now: () => clock,
    }),
  });

  const recordedHistory = [];
  sender.registerHistoryRecorder((t) => recordedHistory.push(t));
  const sentTexts = [];
  sender.registerSenderTier(10, "mock", async (text) => {
    if (tierShouldFail) return false;
    sentTexts.push(text);
    return true;
  });

  const notifications = [];
  const roomAC = new AbortController();
  const runner = createLoopRunner({
    roomSignal: roomAC.signal,
    chatSender: sender,
    getPreset: () => ({
      id: "p1",
      name: "测试预设",
      lines: ["第一句", "第二句"],
      loopMin: 500, // 故意给非法小值，校验 BUG-5 强制 >= 1000ms
      loopMax: 800,
      loopLimitMin: 5,
      loopRandom: false,
    }),
    onNotify: (msg, type) => notifications.push({ msg, type }),
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout,
    rng: () => 0,
  });

  // Tick 1: 成功发送，且 BUG-7 不污染手动发送历史
  assert.equal(runner.start(), true);
  await flushMicrotasks();
  assert.deepEqual(sentTexts, ["第一句"]);
  assert.deepEqual(recordedHistory, []);
  assert.equal(runner.getState().consecutiveFailures, 0);

  // Tick 2: 草稿礼让（draft_active）顺延，绝不计入熔断失败
  editorText = "用户正在输入草稿";
  await runNextTickTimer();
  assert.equal(runner.isRunning(), true);
  assert.equal(runner.getState().consecutiveFailures, 0);
  editorText = "";

  // Tick 3, 4, 5: 连续 3 次真实发送失败 -> 自动熔断停止
  tierShouldFail = true;
  await runNextTickTimer(); // 失败 1/3
  assert.equal(runner.isRunning(), true);
  assert.equal(runner.getState().consecutiveFailures, 1);

  await runNextTickTimer(); // 失败 2/3
  assert.equal(runner.isRunning(), true);
  assert.equal(runner.getState().consecutiveFailures, 2);

  await runNextTickTimer(); // 失败 3/3 -> 熔断！
  assert.equal(runner.isRunning(), false);
  assert.equal(runner.getState().lastStopReason, "circuit_breaker");
  assert.ok(notifications.some((n) => n.type === "error" && n.msg.includes("熔断")));

  runner.dispose();
});

test("loopPresets: replaces legacy-chat-loop 且面板启动后 tabSignal.abort() 绝不中断房间级循环（#28 回归）", async () => {
  // 1) 验证 registry 互斥取代 legacy-chat-loop
  const legacyLoopStub = defineModule({
    id: "legacy-chat-loop",
    name: "旧循环发送",
    tab: "interact",
    order: 30,
    routes: ["room"],
  });
  const reg = createRegistry([legacyLoopStub, loopPresetsModule]);
  assert.equal(reg.isActive("loop-presets"), true);
  assert.equal(reg.isPreempted("legacy-chat-loop"), true);
  assert.equal(reg.isActive("legacy-chat-loop"), false);

  // 2) 验证 #28 教训：经 panel.render 点击「开始发送」后立刻关闭面板（tabSignal.abort()），
  //    房间级循环定时器继续正常运行并发送后续轮次，直到 roomSignal.abort()（SPA 切房）才停止。
  const store = createStorage({ backend: createMemoryBackend() });
  store.setShard(STORAGE_KEYS.LOOP_PRESETS, [
    {
      id: "room-test",
      name: "房内测试",
      lines: ["666", "支持"],
      loopMin: 1000,
      loopMax: 1000,
      loopLimitMin: 5,
      loopRandom: false,
    },
  ]);
  store.setSetting("loopActivePresetId", "room-test");

  const timers = [];
  let tid = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = tid++;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  const fakeClearTimeout = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  };

  const calls = [];
  const mockSender = {
    async sendChat(line, opts) {
      calls.push({ line, opts });
      return true;
    },
  };

  const roomAC = new AbortController();
  const roomCleanups = [];
  mountLoopPresets({
    signal: roomAC.signal,
    storage: store,
    chatSender: mockSender,
    onCleanup: (fn) => roomCleanups.push(fn),
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout,
    rng: () => 0,
  });

  // 构造极简内存 DOM 以真实运行 panel.render 并点击「开始发送」按钮
  function createFakeNode(tag, ownerDocument) {
    const listeners = new Map();
    const children = [];
    const node = {
      tagName: tag.toUpperCase(),
      ownerDocument,
      children,
      className: "",
      textContent: "",
      value: "",
      checked: false,
      disabled: false,
      style: {},
      attributes: {},
      setAttribute(k, v) {
        this.attributes[k] = String(v);
      },
      append(...items) {
        children.push(...items);
      },
      appendChild(item) {
        children.push(item);
        return item;
      },
      replaceChildren(...items) {
        children.length = 0;
        children.push(...items);
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, evt = {}) {
        for (const fn of listeners.get(type) || []) fn(evt);
      },
    };
    return node;
  }
  const fakeDoc = {
    activeElement: null,
    createElement(tag) {
      return createFakeNode(tag, fakeDoc);
    },
  };
  const container = createFakeNode("div", fakeDoc);

  const tabAC = new AbortController();
  const tabCleanups = [];
  tabAC.signal.addEventListener("abort", () => {
    while (tabCleanups.length) tabCleanups.pop()();
  });

  loopPresetsModule.panel.render(container, {
    signal: tabAC.signal,
    storage: store,
    chatSender: mockSender,
    onCleanup: (fn) => tabCleanups.push(fn),
  });

  // 找到「开始发送」按钮并点击
  function findBtnByText(root, label) {
    if (root.tagName === "BUTTON" && root.textContent === label) return root;
    for (const c of root.children || []) {
      const hit = findBtnByText(c, label);
      if (hit) return hit;
    }
    return null;
  }
  const startBtn = findBtnByText(container, "开始发送");
  assert.ok(startBtn, "expected Start button rendered in LoopPresets panel");
  startBtn.dispatch("click");

  // 立即模拟关闭面板 / 切换 Tab（tabSignal.abort）
  tabAC.abort();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(isLoopPresetRunning(), true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    line: "666",
    opts: {
      record: false,
      source: "loop",
      allowExpand: false,
      respectDraft: true,
      minGapMs: 1000,
    },
  });

  // 推进下一轮定时器（发生在 tabAC.abort() 之后！），验证第 2 条弹幕依然正常发送
  const nextTick = timers.find((t) => !t.cleared && t.ms < 60000);
  assert.ok(nextTick, "loop tick timer must stay alive after tabSignal.abort()");
  assert.equal(nextTick.ms, 1000);
  nextTick.cleared = true;
  await nextTick.fn();
  await Promise.resolve();
  assert.equal(isLoopPresetRunning(), true);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].line, "支持");

  // 模拟 SPA 切房（roomAC.abort()）-> 此时循环立即停止且全部定时器清除
  roomAC.abort();
  roomCleanups.forEach((fn) => fn());
  assert.equal(isLoopPresetRunning(), false);
  assert.equal(getLoopPresetState().running, false);
  assert.equal(timers.every((t) => t.cleared), true);

  stopLoopPreset();
});

test("loopPresets: 缺陷 #7 回归 — rate_limited / draft_active 软跳过不推进 cursor，下一轮重试同一行并透传 minGapMs", async () => {
  const timers = [];
  let nextId = 1;
  const fakeSetTimeout = (fn, ms) => {
    const id = nextId++;
    timers.push({ id, fn, ms, cleared: false });
    return id;
  };
  const fakeClearTimeout = (id) => {
    const t = timers.find((x) => x.id === id);
    if (t) t.cleared = true;
  };
  const flushMicrotasks = async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  };

  let clock = 10000;
  let editorText = "";

  const fakeDoc = {
    activeElement: null,
    querySelector(sel) {
      if (sel.includes("editor-kit-container")) {
        return {
          get innerText() {
            return editorText;
          },
          contains: () => false,
          getClientRects: () => [{}],
        };
      }
      return null;
    },
    getElementById: () => null,
  };

  const sender = createChatSender({
    doc: fakeDoc,
    now: () => clock,
  });

  const sentTexts = [];
  sender.registerSenderTier(10, "mock", async (text) => {
    sentTexts.push(text);
    return true;
  });

  const observedOpts = [];
  const origSendChat = sender.sendChat.bind(sender);
  const spySender = {
    ...sender,
    async sendChat(line, opts) {
      observedOpts.push({ line, opts: { ...opts } });
      return origSendChat(line, opts);
    },
  };

  const roomAC = new AbortController();
  const runner = createLoopRunner({
    roomSignal: roomAC.signal,
    chatSender: spySender,
    getPreset: () => ({
      id: "p-soft-skip",
      name: "软跳过不漏行",
      lines: ["第一句", "第二句", "第三句"],
      loopMin: 1500,
      loopMax: 1500,
      loopLimitMin: 5,
      loopRandom: false,
    }),
    setTimeoutFn: fakeSetTimeout,
    clearTimeoutFn: fakeClearTimeout,
    rng: () => 0,
  });

  const runTickWithClock = async (nextClock) => {
    const next = timers.find((t) => !t.cleared && t.ms < 60000);
    assert.ok(next, "expected scheduled tick timer");
    assert.equal(next.ms, 1500);
    next.cleared = true;
    clock = nextClock;
    await next.fn();
    await flushMicrotasks();
  };

  // Tick 1 (t=10000): 成功发出 "第一句"，透传 minGapMs: 1500
  assert.equal(runner.start(), true);
  await flushMicrotasks();
  assert.deepEqual(sentTexts, ["第一句"]);
  assert.equal(observedOpts[0].opts.minGapMs, 1500);

  // Tick 2 (t=10500, 间隔仅 500ms < 1500ms -> rate_limited 软跳过):
  // cursor 严禁推进，不计熔断失败，"第二句" 不得丢失！
  await runTickWithClock(10500);
  assert.equal(observedOpts[1].line, "第二句");
  assert.deepEqual(sentTexts, ["第一句"]);
  assert.equal(runner.getState().consecutiveFailures, 0);
  assert.equal(runner.isRunning(), true);

  // Tick 3 (t=12000, 距上次成功已 2000ms >= 1500ms): 重试同一行 "第二句" 并成功！
  await runTickWithClock(12000);
  assert.equal(observedOpts[2].line, "第二句");
  assert.deepEqual(sentTexts, ["第一句", "第二句"]);
  assert.equal(runner.getState().consecutiveFailures, 0);

  // Tick 4 (t=13500, 用户正在输入草稿 -> draft_active 软跳过):
  // cursor 严禁推进，"第三句" 不得丢失！
  editorText = "手打草稿中";
  await runTickWithClock(13500);
  assert.equal(observedOpts[3].line, "第三句");
  assert.deepEqual(sentTexts, ["第一句", "第二句"]);
  assert.equal(runner.getState().consecutiveFailures, 0);
  editorText = "";

  // Tick 5 (t=15000, 草稿清空): 重试同一行 "第三句" 并成功！
  await runTickWithClock(15000);
  assert.equal(observedOpts[4].line, "第三句");
  assert.deepEqual(sentTexts, ["第一句", "第二句", "第三句"]);

  // Tick 6 (t=16500): 完整顺序轮回至 "第一句"
  await runTickWithClock(16500);
  assert.deepEqual(sentTexts, ["第一句", "第二句", "第三句", "第一句"]);

  runner.dispose();

  // 额外校验：1000ms 持续高频间隔（<3000ms）+ 非法小值 400ms 自动钳位为 minGapMs: 1000，连续 5 轮均正常发出不限频、不丢行
  const timers2 = [];
  let nextId2 = 1;
  let clock2 = 20000;
  const sender2 = createChatSender({ doc: fakeDoc, now: () => clock2 });
  const sent2 = [];
  sender2.registerSenderTier(10, "mock", async (text) => {
    sent2.push(text);
    return true;
  });
  const opts2 = [];
  const origSend2 = sender2.sendChat.bind(sender2);
  const spySender2 = {
    ...sender2,
    async sendChat(line, opts) {
      opts2.push({ line, opts: { ...opts } });
      return origSend2(line, opts);
    },
  };
  const roomAC2 = new AbortController();
  const runner2 = createLoopRunner({
    roomSignal: roomAC2.signal,
    chatSender: spySender2,
    getPreset: () => ({
      id: "p-1000ms",
      name: "1000ms持续发送",
      lines: ["A", "B", "C"],
      loopMin: 400, // BUG-5 钳位至 1000ms
      loopMax: 1000,
      loopLimitMin: 5,
      loopRandom: false,
    }),
    setTimeoutFn: (fn, ms) => {
      const id = nextId2++;
      timers2.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeoutFn: (id) => {
      const t = timers2.find((x) => x.id === id);
      if (t) t.cleared = true;
    },
    rng: () => 0,
  });

  assert.equal(runner2.start(), true);
  await flushMicrotasks();
  for (let i = 0; i < 4; i++) {
    const next = timers2.find((t) => !t.cleared && t.ms < 60000);
    assert.ok(next, `expected tick timer #${i + 2}`);
    assert.equal(next.ms, 1000);
    next.cleared = true;
    clock2 += next.ms;
    await next.fn();
    await flushMicrotasks();
  }
  assert.deepEqual(sent2, ["A", "B", "C", "A", "B"]);
  assert.ok(opts2.every((x) => x.opts.minGapMs === 1000));
  runner2.dispose();
});

test("loopPresets: 通道瞬时失败（all_tiers_failed）绝不提前消耗 loopBucket，下轮 1000ms 重试不误触 3s 限频", async () => {
  let clock = 80000;
  let attempt = 0;
  const sender = createChatSender({ doc: null, now: () => clock });
  sender.registerSenderTier(10, "flaky", async () => {
    attempt += 1;
    return attempt >= 2;
  });

  const first = await sender.sendChatDetailed("第一句", { source: "loop", minGapMs: 1000 });
  assert.equal(first.ok, false);
  assert.equal(first.reason, "all_tiers_failed");

  // 立即重试（即使 clock 未推进）也不得报 rate_limited
  const second = await sender.sendChatDetailed("第一句", { source: "loop", minGapMs: 1000 });
  assert.equal(second.ok, true);
});
