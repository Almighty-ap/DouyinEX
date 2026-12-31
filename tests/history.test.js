import test from "node:test";
import assert from "node:assert/strict";
import {
  HISTORY_MAX,
  HISTORY_CAPACITY_MAX as LIB_HISTORY_CAPACITY_MAX,
  normalizeHistory,
  pushHistory,
  nextHistoryIndex,
} from "../src/lib/history.js";
import { createStorage, createMemoryBackend, STORAGE_KEYS } from "../src/core/storage.js";
import { createChatSender } from "../src/core/chatSender.js";
import { createChatHistoryController } from "../src/packages/Chat/History.js";
import { HISTORY_CAPACITY_MAX, recordSent, getChatHistory } from "../src/packages/Chat/historyStore.js";

test("normalizeHistory 清洗非字符串与空串，压缩空白并保留顺序", () => {
  assert.deepEqual(normalizeHistory(null), []);
  assert.deepEqual(normalizeHistory("x"), []);
  assert.deepEqual(normalizeHistory(["a", "", "  ", 1, null, " b   c ", "\n6"]), ["a", "b c", "6"]);
});

test("normalizeHistory 超出上限时保留最新的", () => {
  const many = Array.from({ length: HISTORY_MAX + 10 }, (_, i) => `t${i}`);
  const out = normalizeHistory(many);
  assert.equal(out.length, HISTORY_MAX);
  assert.equal(out[out.length - 1], `t${HISTORY_MAX + 9}`);
  assert.equal(out.includes("t0"), false);
});

test("pushHistory 追加到末尾，空文本与连发同款不写入", () => {
  const base = ["a", "b"];
  assert.deepEqual(pushHistory(base, "c"), ["a", "b", "c"]);
  assert.deepEqual(pushHistory(base, "b"), ["a", "b"]);
  assert.deepEqual(pushHistory(base, "  "), ["a", "b"]);
  assert.deepEqual(pushHistory(base, null), ["a", "b"]);
  assert.deepEqual(base, ["a", "b"]);
});

test("pushHistory 超出上限时丢弃最旧的", () => {
  const full = Array.from({ length: HISTORY_MAX }, (_, i) => `t${i}`);
  const out = pushHistory(full, "new");
  assert.equal(out.length, HISTORY_MAX);
  assert.equal(out[out.length - 1], "new");
  assert.equal(out.includes("t0"), false);
});

test("nextHistoryIndex 向上翻到最旧后停在最旧一条", () => {
  assert.equal(nextHistoryIndex(null, 3, -1), 2);
  assert.equal(nextHistoryIndex(2, 3, -1), 1);
  assert.equal(nextHistoryIndex(1, 3, -1), 0);
  assert.equal(nextHistoryIndex(0, 3, -1), 0);
  assert.equal(nextHistoryIndex(null, 0, -1), null);
});

test("nextHistoryIndex 向下翻过最新一条后退出浏览", () => {
  assert.equal(nextHistoryIndex(0, 3, 1), 1);
  assert.equal(nextHistoryIndex(1, 3, 1), 2);
  assert.equal(nextHistoryIndex(2, 3, 1), null);
  assert.equal(nextHistoryIndex(null, 3, 1), null);
  assert.equal(nextHistoryIndex(0, 1, 1), null);
});

test("nextHistoryIndex 越界或非整数下标按未浏览处理", () => {
  assert.equal(nextHistoryIndex(5, 3, -1), 2);
  assert.equal(nextHistoryIndex(-1, 3, 1), null);
  assert.equal(nextHistoryIndex(NaN, 3, -1), 2);
});

test("F040：历史容量可扩展至 200 条并存入分片 dyex:history", () => {
  assert.equal(HISTORY_MAX, 50);
  assert.equal(LIB_HISTORY_CAPACITY_MAX, 200);
  assert.equal(HISTORY_CAPACITY_MAX, 200);
  const many = Array.from({ length: 220 }, (_, i) => `msg-${i}`);
  const out = normalizeHistory(many, HISTORY_CAPACITY_MAX);
  assert.equal(out.length, 200);
  assert.equal(out[0], "msg-20");
  assert.equal(out[199], "msg-219");

  const pushed = pushHistory(out, "msg-220", HISTORY_CAPACITY_MAX);
  assert.equal(pushed.length, 200);
  assert.equal(pushed[0], "msg-21");
  assert.equal(pushed[199], "msg-220");

  const store = createStorage({
    backend: createMemoryBackend(),
    schema: {
      chatHistoryMax: { type: "number", min: 10, max: 200, integer: true, default: 200 },
      chatHistory: {
        type: "array",
        default: () => [],
        storage: STORAGE_KEYS.HISTORY,
        normalize: (raw) => normalizeHistory(raw, 200),
      },
    },
  });
  for (let i = 0; i < 65; i++) recordSent(`line-${i}`, store);
  const saved = getChatHistory(store);
  assert.equal(saved.length, 65);
  assert.equal(saved[64], "line-64");
});

test("BUG-3：评论区折叠重建或 SPA 切房后自动重绑观察者，且卸载草稿不误记历史", () => {
  const observers = [];
  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) {
      this.target = target;
      this.disconnected = false;
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      if (!this.disconnected) this.cb([]);
    }
  }

  let currentBox = { id: "box1", isConnected: true };
  let currentEditor = { id: "ed1", isConnected: true, innerText: "" };
  const chatroomRoot = { id: "chatroom", isConnected: true };
  const listeners = new Map();
  let intervalCb = null;

  const fakeDoc = {
    querySelector(sel) {
      if (sel.includes("input-container")) return currentBox;
      if (sel.includes("editor-kit-container")) return currentEditor;
      if (sel === ".webcast-chatroom" || sel === "#chatroom") return chatroomRoot;
      return null;
    },
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    removeEventListener(type) {
      listeners.delete(type);
    },
  };

  const recorded = [];
  const ac = new AbortController();
  const ctrl = createChatHistoryController({
    doc: fakeDoc,
    signal: ac.signal,
    getHistory: () => recorded,
    isKeysEnabled: () => true,
    recordSentFn: (t) => recorded.push(t),
    isSelfSendRecentFn: () => false,
    findInputFn: () => currentEditor,
    MutationObserverCtor: FakeMutationObserver,
    setIntervalFn: (fn) => {
      intervalCb = fn;
      return 1;
    },
    clearIntervalFn: () => {
      intervalCb = null;
    },
  });

  ctrl.start();
  assert.equal(ctrl.getAttachCount(), 1);
  assert.equal(ctrl.getObservedBox(), currentBox);

  const box1Obs = observers.find((o) => o.target === currentBox);
  assert.ok(box1Obs);

  // 正常手动发送：非空 -> 空
  currentEditor.innerText = "第一条手动弹幕";
  box1Obs.trigger();
  currentEditor.innerText = "";
  box1Obs.trigger();
  assert.deepEqual(recorded, ["第一条手动弹幕"]);

  // 模拟全屏折叠评论区：用户输入草稿但未发送，DOM 被卸载
  currentEditor.innerText = "未发送的草稿";
  box1Obs.trigger();
  currentBox.isConnected = false;
  currentEditor.isConnected = false;
  box1Obs.trigger();
  assert.deepEqual(recorded, ["第一条手动弹幕"]);

  // 模拟重新展开 / SPA 切房后挂载新容器与新编辑框
  currentBox = { id: "box2", isConnected: true };
  currentEditor = { id: "ed2", isConnected: true, innerText: "" };
  intervalCb();

  assert.equal(box1Obs.disconnected, true);
  assert.equal(ctrl.getAttachCount(), 2);
  assert.equal(ctrl.getObservedBox(), currentBox);

  const box2Obs = observers.find((o) => o.target === currentBox);
  assert.ok(box2Obs && !box2Obs.disconnected);

  // 重建后手动发送依然能被捕获
  currentEditor.innerText = "重建后的弹幕";
  box2Obs.trigger();
  currentEditor.innerText = "";
  box2Obs.trigger();
  assert.deepEqual(recorded, ["第一条手动弹幕", "重建后的弹幕"]);

  // SPA 切房 abort 后彻底断开全部观察者
  ac.abort();
  assert.equal(box2Obs.disconnected, true);
});

test("BUG-7：+1 / 收藏 / 循环默认 record: false 不写入历史，仅显式 record: true 入库", async () => {
  const store = createStorage({ backend: createMemoryBackend() });
  const sender = createChatSender({ doc: null });
  sender.registerSenderTier(30, "mock-editor", async () => true);
  sender.registerHistoryRecorder((text) => recordSent(text, store));

  // 默认 record=false（+1 / 收藏 / 循环）
  assert.equal(await sender.sendChat("跟发内容", { source: "plus1" }), true);
  assert.equal(await sender.sendChat("收藏内容", { source: "favorite" }), true);
  assert.equal(await sender.sendChat("循环内容", { source: "loop", automated: true }), true);
  assert.deepEqual(getChatHistory(store), []);

  // 显式 record=true（手动发送）
  assert.equal(await sender.sendChat("我手打的", { record: true, source: "manual" }), true);
  assert.deepEqual(getChatHistory(store), ["我手打的"]);
});
