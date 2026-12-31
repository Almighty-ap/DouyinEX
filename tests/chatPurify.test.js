import test from "node:test";
import assert from "node:assert/strict";
import { createStorage, createMemoryBackend } from "../src/core/storage.js";
import { createChatObserver } from "../src/core/chatObserver.js";
import {
  mountChatPurify,
  PURIFY_STYLE_ID,
  SPAM_ATTR,
  BOTTOM_ENTRY_ATTR,
  SAFE_HIDE_ROOT_ATTR,
} from "../src/packages/ChatPurify/Purify.js";

function createFakeEl({ tagName = "DIV", textContent = "", matchesFn = () => false } = {}) {
  const attrs = new Map();
  const el = {
    nodeType: 1,
    tagName,
    isConnected: true,
    style: {},
    textContent,
    matches: matchesFn,
    closest: (sel) => (matchesFn(sel) ? el : null),
    querySelector: () => null,
    querySelectorAll: () => [],
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
    setAttribute: (k, v) => attrs.set(k, String(v)),
    hasAttribute: (k) => attrs.has(k),
    removeAttribute: (k) => attrs.delete(k),
  };
  return el;
}

function createFakeHarness({ items = [], listCount = 2 } = {}) {
  const observers = [];
  class FakeMO {
    constructor(cb) {
      this.cb = cb;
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
    emit(records) {
      if (!this.disconnected) this.cb(records);
    }
  }

  const lists = Array.from({ length: listCount }, (_, idx) => {
    const list = createFakeEl({
      matchesFn: (sel) => sel === ".webcast-chatroom___list",
    });
    list.querySelectorAll = (sel) => {
      if (idx === 0 && sel === ".webcast-chatroom___item") return items;
      return [];
    };
    return list;
  });

  const rootEl = { nodeType: 1, dataset: {} };
  const doc = {
    head: { nodeType: 1 },
    documentElement: rootEl,
    querySelector: (sel) => (sel === ".webcast-chatroom___list" ? lists[0] || null : null),
    querySelectorAll(sel) {
      if (sel === ".webcast-chatroom___list") return lists;
      if (sel === ".webcast-chatroom___item") return items;
      if (sel === `[${SPAM_ATTR}]`) return items.filter((el) => el.hasAttribute(SPAM_ATTR));
      if (sel === `[${BOTTOM_ENTRY_ATTR}]`) return lists.filter((el) => el.hasAttribute(BOTTOM_ENTRY_ATTR));
      return [];
    },
  };

  const applied = new Map();
  const styles = {
    applyStyle: (_head, id, css) => applied.set(id, css),
    removeStyle: (_head, id) => applied.delete(id),
  };

  const store = createStorage({ backend: createMemoryBackend() });
  const chatObserver = createChatObserver({
    doc,
    MutationObserverCtor: FakeMO,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });

  return { observers, lists, rootEl, doc, applied, styles, store, chatObserver };
}

function assertBalancedCss(css) {
  const count = (ch) => [...css].filter((c) => c === ch).length;
  assert.equal(count("{"), count("}"), "花括号须成对平衡");
  assert.equal(count("("), count(")"), "圆括号须成对平衡");
  assert.equal(count("["), count("]"), "方括号须成对平衡");
}

test("Issue #3 Bug 2: chatExpandHeight 注入不覆盖原生 height 的 flex 规则且关闭时干净移除", () => {
  const { doc, applied, styles, store, chatObserver } = createFakeHarness();
  const ac = new AbortController();
  const dispose = mountChatPurify({
    doc,
    storage: store,
    styles,
    chatObserver,
    signal: ac.signal,
  });

  // 默认全部关闭：不注入样式，不挂载观察器
  assert.equal(applied.has(PURIFY_STYLE_ID), false);
  assert.equal(chatObserver.getStats().observing, false);

  // 开启拉高公屏：保留 .webcast-chatroom 原生 height: 100%，禁用 height: auto / flex: 1 1 auto 塌缩回归
  store.setSetting("chatExpandHeight", true);
  const expandCss = applied.get(PURIFY_STYLE_ID) || "";
  assert.ok(expandCss.length > 0);
  assertBalancedCss(expandCss);
  assert.match(expandCss, /:has\(\[data-e2e="live-room-audience"\]\)/);
  assert.match(expandCss, /\.webcast-chatroom/);
  assert.match(expandCss, /\.webcast-chatroom___list:first-of-type/);
  assert.doesNotMatch(expandCss, /height:\s*auto\s*!important/, "不得用 height: auto !important 覆盖 position: absolute .webcast-chatroom 的原生 height: 100%");
  assert.doesNotMatch(expandCss, /flex:\s*1 1 auto\s*!important/, "不得把 flex: 1 1 0% 改成 flex: 1 1 auto");
  assert.match(expandCss, /flex:\s*1 1 0%\s*!important/);
  assert.match(expandCss, /min-height:\s*0\s*!important/);
  assert.match(expandCss, /max-height:\s*none\s*!important/);
  assert.equal(chatObserver.getStats().observing, false, "仅开启 chatExpandHeight 不应挂 MutationObserver");

  // 叠加开启隐藏底部进场条，再关闭拉高公屏：仅移除拉高规则，保留底部进场条规则
  store.setSetting("chatHideBottomEntryBar", true);
  assert.match(applied.get(PURIFY_STYLE_ID), /data-dyex-bottom-entry="1"/);
  store.setSetting("chatExpandHeight", false);
  const remainingCss = applied.get(PURIFY_STYLE_ID) || "";
  assert.doesNotMatch(remainingCss, /live-room-audience/);
  assert.match(remainingCss, /data-dyex-bottom-entry="1"/);

  // 全部关闭：完全移除样式节点
  store.setSetting("chatHideBottomEntryBar", false);
  assert.equal(applied.has(PURIFY_STYLE_ID), false);

  dispose();
  chatObserver.destroy();
});

test("chatHideBottomEntryBar: 仅标记次级列表 (idx >= 1)、零行内 display 且切换/卸载干净清理", () => {
  const { lists, doc, applied, styles, store, chatObserver } = createFakeHarness({ listCount: 2 });
  const ac = new AbortController();
  mountChatPurify({
    doc,
    storage: store,
    styles,
    chatObserver,
    signal: ac.signal,
  });

  store.setSetting("chatHideBottomEntryBar", true);
  assert.equal(lists[0].hasAttribute(BOTTOM_ENTRY_ATTR), false, "主公屏列表不得被标记隐藏");
  assert.equal(lists[1].getAttribute(BOTTOM_ENTRY_ATTR), "1", "底部独立进场条列表应被标记");
  assert.equal(lists[1].style.display, undefined, "不得写入行内 style.display");
  assert.match(applied.get(PURIFY_STYLE_ID), /\.webcast-chatroom___list ~ \.webcast-chatroom___list/);

  store.setSetting("chatHideBottomEntryBar", false);
  assert.equal(lists[1].hasAttribute(BOTTOM_ENTRY_ATTR), false);
  assert.equal(applied.has(PURIFY_STYLE_ID), false);

  // 再次开启后通过 AbortSignal 卸载，应彻底清理标记与样式
  store.setSetting("chatHideBottomEntryBar", true);
  assert.equal(lists[1].getAttribute(BOTTOM_ENTRY_ATTR), "1");
  ac.abort();
  assert.equal(lists[1].hasAttribute(BOTTOM_ENTRY_ATTR), false);
  assert.equal(applied.has(PURIFY_STYLE_ID), false);
  chatObserver.destroy();
});

test("chatHideLikeShare & chatSafeHideMode: 跨 realm 节点、复用安全、豁免系统公告与正文表情容器、零行内 display", () => {
  const likeItem = createFakeEl({
    textContent: "小明 点赞了直播间",
    matchesFn: (s) => s === ".webcast-chatroom___item",
  });
  const roomMsgItem = createFakeEl({
    textContent: "主播 关注了主播",
    matchesFn: (s) => s === ".webcast-chatroom___item" || s === ".webcast-chatroom__room-message",
  });
  const emojiChatItem = createFakeEl({
    textContent: "小红：点赞了直播间",
    matchesFn: (s) => s === ".webcast-chatroom___item",
  });
  emojiChatItem.querySelector = (s) =>
    s === ".webcast-chatroom___content-with-emoji-text" ? { nodeType: 1 } : null;

  const { observers, rootEl, doc, applied, styles, store, chatObserver } = createFakeHarness({
    items: [likeItem, roomMsgItem, emojiChatItem],
    listCount: 1,
  });

  const ac = new AbortController();
  const dispose = mountChatPurify({
    doc,
    storage: store,
    styles,
    chatObserver,
    signal: ac.signal,
  });

  store.setSetting("chatHideLikeShare", true);
  assert.equal(observers.length, 1);
  assert.equal(likeItem.getAttribute(SPAM_ATTR), "1");
  assert.equal(likeItem.style.display, undefined);
  assert.equal(roomMsgItem.hasAttribute(SPAM_ATTR), false, "系统公告容器豁免");
  assert.equal(emojiChatItem.hasAttribute(SPAM_ATTR), false, "含普通正文表情容器的消息豁免");

  // 虚拟列表复用同一节点为正常发言 -> 自动解除标记
  likeItem.textContent = "老王：今天操作很帅";
  observers[0].emit([{ type: "characterData", target: { nodeType: 3, parentElement: likeItem } }]);
  assert.equal(likeItem.hasAttribute(SPAM_ATTR), false);

  // 再次复用为关注流水 -> 重新标记
  likeItem.textContent = "张三 关注了主播";
  observers[0].emit([{ type: "characterData", target: { nodeType: 3, parentElement: likeItem } }]);
  assert.equal(likeItem.getAttribute(SPAM_ATTR), "1");

  // 切换占位模式 -> 同步 documentElement 属性且 CSS 不强写 display: block/none
  store.setSetting("chatSafeHideMode", "visibility");
  assert.equal(rootEl.dataset.dyexSafeHide, "visibility");
  const visCss = applied.get(PURIFY_STYLE_ID) || "";
  assert.match(visCss, /visibility:\s*hidden\s*!important/);
  assert.doesNotMatch(visCss, /display:\s*(?:none|block)/);

  // 关闭开关 & 卸载 -> 彻底恢复
  store.setSetting("chatHideLikeShare", false);
  assert.equal(likeItem.hasAttribute(SPAM_ATTR), false);
  dispose();
  chatObserver.destroy();
  assert.equal(rootEl.dataset.dyexSafeHide, undefined);
  assert.equal(SAFE_HIDE_ROOT_ATTR, "data-dyex-safe-hide");
  assert.equal(applied.has(PURIFY_STYLE_ID), false);
});
