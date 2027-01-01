import test from "node:test";
import assert from "node:assert/strict";
import { createStorage, createMemoryBackend } from "../src/core/storage.js";
import { createChatObserver } from "../src/core/chatObserver.js";
import { validateBackupPayload } from "../src/lib/configBackup.js";
import {
  CHAT_WIDTH_DEFAULT,
  CHAT_WIDTH_MIN,
  CHAT_WIDTH_MAX,
} from "../src/lib/chatFilterPro.js";
import chatPurifyModule from "../src/packages/ChatPurify/module.js";
import {
  mountChatPurify,
  getActiveChatPurify,
  PURIFY_STYLE_ID,
  SPAM_ATTR,
  BOTTOM_ENTRY_ATTR,
  SAFE_HIDE_ROOT_ATTR,
} from "../src/packages/ChatPurify/Purify.js";
import {
  mountChatResizer,
  RESIZER_HOST_ID,
  RESIZER_STYLE_ID,
  DRAG_GUARD_STYLE_ID,
  RESIZER_SHADOW_CSS,
} from "../src/packages/ChatPurify/Resizer.js";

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

function parseCssRules(css) {
  const stripped = String(css || "").replace(/\/\*[\s\S]*?\*\//g, "");
  const rules = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  let m;
  while ((m = re.exec(stripped)) !== null) {
    const selector = m[1].trim();
    const body = m[2].trim();
    if (selector) rules.push({ selector, body });
  }
  return rules;
}

function assertSpamVirtualCollapseCss(css) {
  assertBalancedCss(css);
  const rules = parseCssRules(css);
  const gate = ':root:not([data-dyex-safe-hide="visibility"])';
  const mainRule = rules.find(
    (r) => r.selector === `${gate} .webcast-chatroom___item[${SPAM_ATTR}="1"]`
  );
  assert.ok(mainRule, "collapse 模式下主列表应使用带 visibility 门控的 1px 折叠规则");
  assert.match(mainRule.body, /height:\s*1px\s*!important/);
  assert.match(mainRule.body, /overflow:\s*hidden\s*!important/);
  assert.match(mainRule.body, /visibility:\s*hidden\s*!important/);
  assert.doesNotMatch(
    mainRule.body,
    /\bdisplay:\s*(?:none|block)/i,
    "主列表虚拟槽位折叠规则不得使用 display: none 或 display: block"
  );

  const bottomRule = rules.find(
    (r) =>
      r.selector.includes(".webcast-chatroom___bottom-message") &&
      r.selector.includes(".webcast-chatroom___bottom_message") &&
      r.selector.includes(".webcast-chatroom___list ~ .webcast-chatroom___list")
  );
  assert.ok(bottomRule, "底部非虚拟化进场飘条应保留 0px display: none 折叠规则");
  assert.match(bottomRule.body, /display:\s*none\s*!important/);
  for (const sel of bottomRule.selector.split(",").map((s) => s.trim())) {
    assert.ok(sel.startsWith(`${gate} `));
  }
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
  assert.doesNotMatch(expandCss, /:first-of-type/, "不得使用脆弱的 :first-of-type 选择器");
  assert.ok(
    expandCss.includes(
      "#chatroom .webcast-chatroom :has(.webcast-chatroom___list):not(.webcast-chatroom___input-container):not(.webcast-chatroom___list)"
    ),
    "应覆盖 .webcast-chatroom 内多层 :has(.webcast-chatroom___list) 包裹"
  );
  assert.ok(
    expandCss.includes(
      '#chatroom .webcast-chatroom___list:not([data-dyex-bottom-entry="1"]):not(.webcast-chatroom___list ~ .webcast-chatroom___list)'
    ),
    "主列表选择器应排除 [data-dyex-bottom-entry=\"1\"] 与次级列表"
  );
  assert.doesNotMatch(expandCss, /height:\s*auto/i, "不得用 height: auto 覆盖 position: absolute .webcast-chatroom 的原生 height: 100%");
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
  assertSpamVirtualCollapseCss(applied.get(PURIFY_STYLE_ID) || "");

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

test("chatHideScoreIntimacy: 单开隐藏加分/亲密度（含 room-message 黄字节点）、零误杀、复用安全、与 chatHideLikeShare 独立共存及 visibility 兼容", () => {
  function makeDynamicItem(text, { isRoomMsg = false, hasRoomMsgChild = false, hasEmojiContent = false } = {}) {
    const state = { text, isRoomMsg, hasRoomMsgChild, hasEmojiContent };
    const attrs = new Map();
    const el = {
      nodeType: 1,
      tagName: "DIV",
      isConnected: true,
      style: {},
      get textContent() {
        return state.text;
      },
      set textContent(v) {
        state.text = v;
      },
      matches: (s) =>
        s === ".webcast-chatroom___item" ||
        (s === ".webcast-chatroom__room-message" && state.isRoomMsg),
      closest: (s) => (s === ".webcast-chatroom___item" ? el : null),
      querySelector(s) {
        if (s === ".webcast-chatroom__room-message") return state.hasRoomMsgChild ? { nodeType: 1 } : null;
        if (s === ".webcast-chatroom___content-with-emoji-text") {
          return state.hasEmojiContent ? { nodeType: 1 } : null;
        }
        return null;
      },
      querySelectorAll: () => [],
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      setState(next) {
        Object.assign(state, next);
      },
    };
    return el;
  }

  const scoreNormalItem = makeDynamicItem("莫尼嘎^ 为主播加了 10分");
  const scoreRoomMsgItem = makeDynamicItem("莫尼嘎^ 为主播加了 20分", { isRoomMsg: true });
  const intimacyRoomMsgItem = makeDynamicItem("烂尾.解锁新里程：总亲密度达 5200", {
    hasRoomMsgChild: true,
  });
  const intimacyPlainItem = makeDynamicItem("Auröra解锁新里程：总亲密度达 5200");
  const welcomeRoomMsgItem = makeDynamicItem("欢迎来到直播间！请文明发言，严禁违法违规信息", {
    isRoomMsg: true,
  });
  const emojiScoreChatItem = makeDynamicItem("小明：为主播加了 10分", { hasEmojiContent: true });
  const emojiIntimacyChatItem = makeDynamicItem("小红：解锁新里程：总亲密度达 5200", {
    hasEmojiContent: true,
  });
  const likeItem = makeDynamicItem("小明 点赞了直播间");
  const roomFollowItem = makeDynamicItem("主播 关注了主播", { isRoomMsg: true });

  const items = [
    scoreNormalItem,
    scoreRoomMsgItem,
    intimacyRoomMsgItem,
    intimacyPlainItem,
    welcomeRoomMsgItem,
    emojiScoreChatItem,
    emojiIntimacyChatItem,
    likeItem,
    roomFollowItem,
  ];

  const { observers, rootEl, doc, applied, styles, store, chatObserver } = createFakeHarness({
    items,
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

  // 1. 默认全关：0 个观察器，无样式注入
  assert.equal(chatObserver.getStats().observing, false);
  assert.equal(applied.has(PURIFY_STYLE_ID), false);

  // 2. 单开 chatHideScoreIntimacy：隐藏全部加分/亲密度流水（含带 .webcast-chatroom__room-message 的黄字节点）
  store.setSetting("chatHideScoreIntimacy", true);
  assert.equal(chatObserver.getStats().observing, true);
  assert.equal(observers.length, 1);

  assert.equal(scoreNormalItem.getAttribute(SPAM_ATTR), "1");
  assert.equal(scoreRoomMsgItem.getAttribute(SPAM_ATTR), "1", "带 room-message 的黄字加分行应被隐藏");
  assert.equal(intimacyRoomMsgItem.getAttribute(SPAM_ATTR), "1", "含 room-message 子节点的亲密度行应被隐藏");
  assert.equal(intimacyPlainItem.getAttribute(SPAM_ATTR), "1");
  assert.equal(scoreNormalItem.style.display, undefined, "不得写行内 style.display");

  // 绝不误杀普通欢迎公告、含正文表情容器的发言与未开启的点赞行
  assert.equal(welcomeRoomMsgItem.hasAttribute(SPAM_ATTR), false, "普通欢迎公告必须保留");
  assert.equal(emojiScoreChatItem.hasAttribute(SPAM_ATTR), false, "含正文表情容器的加分文案发言豁免");
  assert.equal(emojiIntimacyChatItem.hasAttribute(SPAM_ATTR), false, "含正文表情容器的亲密度文案发言豁免");
  assert.equal(likeItem.hasAttribute(SPAM_ATTR), false, "未开 chatHideLikeShare 时不隐藏点赞行");
  assert.equal(roomFollowItem.hasAttribute(SPAM_ATTR), false);

  // collapse 模式样式校验：主列表使用 1px 虚拟列表安全折叠，底部非虚拟化飘条保留 display: none
  const collapseCss = applied.get(PURIFY_STYLE_ID) || "";
  assertSpamVirtualCollapseCss(collapseCss);

  // 3. 虚拟列表节点复用：加分节点复用为正常发言或变成含正文表情容器 -> 自动解除标记；反之重新打标
  scoreRoomMsgItem.setState({ text: "老王：今天这把稳了", isRoomMsg: false, hasEmojiContent: true });
  observers[0].emit([
    { type: "characterData", target: { nodeType: 3, parentElement: scoreRoomMsgItem } },
  ]);
  assert.equal(scoreRoomMsgItem.hasAttribute(SPAM_ATTR), false, "复用为正常发言后必须解除隐藏");

  scoreRoomMsgItem.setState({
    text: "莫尼嘎^ 为主播加了 20分",
    isRoomMsg: true,
    hasEmojiContent: false,
  });
  observers[0].emit([{ type: "childList", target: scoreRoomMsgItem, addedNodes: [] }]);
  assert.equal(scoreRoomMsgItem.getAttribute(SPAM_ATTR), "1", "再次复用为加分黄字行应重新打标");

  // 相同文案从系统行变为普通聊天正文容器 -> 因缓存签名含 hasChatContentNode 而立即解除标记
  scoreNormalItem.setState({ hasEmojiContent: true });
  observers[0].emit([{ type: "childList", target: scoreNormalItem, addedNodes: [] }]);
  assert.equal(scoreNormalItem.hasAttribute(SPAM_ATTR), false);
  scoreNormalItem.setState({ hasEmojiContent: false });
  observers[0].emit([{ type: "childList", target: scoreNormalItem, addedNodes: [] }]);
  assert.equal(scoreNormalItem.getAttribute(SPAM_ATTR), "1");

  // 4. 与 chatHideLikeShare 共存及各自独立开关互不干扰
  store.setSetting("chatHideLikeShare", true);
  assert.equal(likeItem.getAttribute(SPAM_ATTR), "1");
  assert.equal(roomFollowItem.hasAttribute(SPAM_ATTR), false, "chatHideLikeShare 仍须豁免 room-message");
  assert.equal(scoreRoomMsgItem.getAttribute(SPAM_ATTR), "1");
  assert.equal(intimacyRoomMsgItem.getAttribute(SPAM_ATTR), "1");

  // 仅关闭 chatHideLikeShare：仅恢复点赞行，加分/亲密度仍保持隐藏且观察器维持活跃
  store.setSetting("chatHideLikeShare", false);
  assert.equal(likeItem.hasAttribute(SPAM_ATTR), false);
  assert.equal(scoreNormalItem.getAttribute(SPAM_ATTR), "1");
  assert.equal(scoreRoomMsgItem.getAttribute(SPAM_ATTR), "1");
  assert.equal(intimacyRoomMsgItem.getAttribute(SPAM_ATTR), "1");
  assert.equal(chatObserver.getStats().observing, true);

  // 重新开启 chatHideLikeShare 并关闭 chatHideScoreIntimacy：仅恢复加分/亲密度行，点赞行保持隐藏
  store.setSetting("chatHideLikeShare", true);
  store.setSetting("chatHideScoreIntimacy", false);
  assert.equal(likeItem.getAttribute(SPAM_ATTR), "1");
  assert.equal(scoreNormalItem.hasAttribute(SPAM_ATTR), false);
  assert.equal(scoreRoomMsgItem.hasAttribute(SPAM_ATTR), false);
  assert.equal(intimacyRoomMsgItem.hasAttribute(SPAM_ATTR), false);
  assert.equal(intimacyPlainItem.hasAttribute(SPAM_ATTR), false);
  assert.equal(chatObserver.getStats().observing, true);

  // 5. 切回仅开 chatHideScoreIntimacy + visibility 占位模式
  store.setSetting("chatHideLikeShare", false);
  store.setSetting("chatHideScoreIntimacy", true);
  store.setSetting("chatSafeHideMode", "visibility");
  assert.equal(rootEl.dataset.dyexSafeHide, "visibility");
  const visCss = applied.get(PURIFY_STYLE_ID) || "";
  assertBalancedCss(visCss);
  assert.match(visCss, /visibility:\s*hidden\s*!important/);
  assert.match(visCss, /data-dyex-purify-spam="1"/);
  assert.doesNotMatch(visCss, /display:\s*(?:none|block)/);
  assert.equal(scoreRoomMsgItem.getAttribute(SPAM_ATTR), "1");

  // 两个开关全关后断开观察器并清空全部标记
  store.setSetting("chatHideScoreIntimacy", false);
  assert.equal(chatObserver.getStats().observing, false);
  assert.equal(scoreRoomMsgItem.hasAttribute(SPAM_ATTR), false);
  assert.equal(intimacyRoomMsgItem.hasAttribute(SPAM_ATTR), false);

  // 重新开启后卸载 -> 彻底恢复属性、根标记与样式
  store.setSetting("chatHideScoreIntimacy", true);
  assert.equal(scoreNormalItem.getAttribute(SPAM_ATTR), "1");
  dispose();
  chatObserver.destroy();
  assert.equal(scoreNormalItem.hasAttribute(SPAM_ATTR), false);
  assert.equal(scoreRoomMsgItem.hasAttribute(SPAM_ATTR), false);
  assert.equal(intimacyRoomMsgItem.hasAttribute(SPAM_ATTR), false);
  assert.equal(rootEl.dataset.dyexSafeHide, undefined);
  assert.equal(applied.has(PURIFY_STYLE_ID), false);
});

test("Issue #4 chatWidth 运行时：默认零注入、范围钳位、实时预览、resize 通知、备份导入与一键重置", () => {
  const { doc, applied, styles, store, chatObserver } = createFakeHarness();
  store.registerSettingsSchema(chatPurifyModule.settings);

  const rafQueue = [];
  let resizeEvents = 0;
  const fakeWin = {
    Event: class FakeEvent {
      constructor(type) {
        this.type = type;
      }
    },
    dispatchEvent(ev) {
      if (ev?.type === "resize") resizeEvents += 1;
    },
  };

  const ac = new AbortController();
  const dispose = mountChatPurify({
    doc,
    win: fakeWin,
    storage: store,
    styles,
    chatObserver,
    signal: ac.signal,
    requestAnimationFrame: (cb) => {
      rafQueue.push(cb);
      return rafQueue.length;
    },
    cancelAnimationFrame: () => {},
  });

  // 默认 0：零样式、零观察器、零 resize
  assert.equal(store.getSettings().chatWidth, CHAT_WIDTH_DEFAULT);
  assert.equal(applied.has(PURIFY_STYLE_ID), false);
  assert.equal(chatObserver.getStats().observing, false);
  assert.equal(rafQueue.length, 0);
  assert.equal(resizeEvents, 0);

  // 设置自定义宽度 280px：立即注入样式并调度单次 resize
  store.setSetting("chatWidth", 280);
  const css280 = applied.get(PURIFY_STYLE_ID) || "";
  assertBalancedCss(css280);
  assert.match(css280, /min\(280px,\s*45vw\)/);
  assert.equal(chatObserver.getStats().observing, false, "仅调节宽度不应挂 MutationObserver");
  assert.equal(rafQueue.length, 1);
  rafQueue.shift()();
  assert.equal(resizeEvents, 1);

  // 实时预览（不落盘）与取消预览回退已保存值
  const ctrl = getActiveChatPurify();
  assert.ok(ctrl);
  ctrl.setChatWidthPreview(340);
  assert.match(applied.get(PURIFY_STYLE_ID) || "", /min\(340px,\s*45vw\)/);
  assert.equal(store.getSettings().chatWidth, 280, "预览不应写入存储");
  ctrl.setChatWidthPreview(null);
  assert.match(applied.get(PURIFY_STYLE_ID) || "", /min\(280px,\s*45vw\)/);
  while (rafQueue.length) rafQueue.shift()();

  // 越界值归一化钳位
  assert.equal(store.setSetting("chatWidth", 120), CHAT_WIDTH_MIN);
  assert.match(applied.get(PURIFY_STYLE_ID) || "", /min\(240px,\s*45vw\)/);
  assert.equal(store.setSetting("chatWidth", 880), CHAT_WIDTH_MAX);
  assert.match(applied.get(PURIFY_STYLE_ID) || "", /min\(600px,\s*45vw\)/);

  // 导出备份 + 校验合法/非法载荷 + 导入 + 一键重置
  store.setSetting("chatWidth", 300);
  const exported = store.exportAllConfig();
  assert.equal(exported.settings.chatWidth, 300);

  const okCheck = validateBackupPayload(
    { ...exported, format: "douyinex-backup" },
    { knownSettingSchema: store.schema }
  );
  assert.equal(okCheck.ok, true);

  const badCheck = validateBackupPayload(
    {
      ...exported,
      format: "douyinex-backup",
      settings: { ...exported.settings, chatWidth: "wide" },
    },
    { knownSettingSchema: store.schema }
  );
  assert.equal(badCheck.ok, false);

  store.importAllConfig({
    ...exported,
    settings: { ...exported.settings, chatWidth: 999 },
  });
  assert.equal(store.getSettings().chatWidth, CHAT_WIDTH_MAX);

  // 重置全部配置 -> 自动回到 0 并干净移除样式
  store.resetAllConfig();
  assert.equal(store.getSettings().chatWidth, 0);
  assert.equal(applied.has(PURIFY_STYLE_ID), false);

  // 再次启用宽度后卸载 -> 清理样式、释放控制器并触发 resize 恢复布局
  store.setSetting("chatWidth", 310);
  while (rafQueue.length) rafQueue.shift()();
  const resizeBeforeDispose = resizeEvents;
  dispose();
  assert.equal(applied.has(PURIFY_STYLE_ID), false);
  assert.equal(getActiveChatPurify(), null);
  assert.equal(resizeEvents, resizeBeforeDispose + 1);
  chatObserver.destroy();
});

test("Issue #4 设置页宽度说明行：移除滑块与档位芯片，仅保留简明说明、读数与恢复默认并同步外部重置", () => {
  function makeMiniEl(tag) {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      children: [],
      dataset: {},
      style: {
        setProperty(k, v) {
          this[k] = String(v);
        },
      },
      disabled: false,
      value: "",
      textContent: "",
      title: "",
      get className() {
        return Array.from(classes).join(" ");
      },
      set className(v) {
        classes.clear();
        String(v || "")
          .split(/\s+/)
          .filter(Boolean)
          .forEach((c) => classes.add(c));
      },
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        toggle: (c, force) =>
          force === undefined
            ? classes.has(c)
              ? classes.delete(c)
              : classes.add(c)
            : force
              ? classes.add(c)
              : classes.delete(c),
        contains: (c) => classes.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      append(...nodes) {
        for (const n of nodes) if (n) this.children.push(n);
      },
      appendChild(n) {
        if (n) this.children.push(n);
        return n;
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type) {
        for (const fn of listeners.get(type) || []) fn({ target: el });
      },
    };
    return el;
  }

  function findAll(root, pred, out = []) {
    if (!root) return out;
    if (pred(root)) out.push(root);
    for (const c of root.children || []) findAll(c, pred, out);
    return out;
  }

  const fakeDoc = {
    head: { nodeType: 1 },
    documentElement: { nodeType: 1, dataset: {} },
    getElementById: (id) =>
      id === "chatroom"
        ? { nodeType: 1, tagName: "DIV", matches: () => false, getBoundingClientRect: () => ({ width: 538 }) }
        : null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };

  const applied = new Map();
  const styles = {
    applyStyle: (_head, id, css) => applied.set(id, css),
    removeStyle: (_head, id) => applied.delete(id),
  };

  const store = createStorage({ backend: createMemoryBackend() });
  store.registerSettingsSchema(chatPurifyModule.settings);
  const disposeRuntime = mountChatPurify({
    doc: fakeDoc,
    storage: store,
    styles,
    setInterval: () => 1,
    clearInterval: () => {},
  });

  const cleanups = [];
  const container = makeMiniEl("div");
  container.ownerDocument = fakeDoc;

  const ui = {
    el(tag, attrs = null, ...children) {
      const node = makeMiniEl(tag);
      if (attrs) {
        for (const [k, v] of Object.entries(attrs)) {
          if (v === undefined || v === null || v === false) continue;
          if (k === "className" || k === "class") node.className = v;
          else if (k === "text" || k === "textContent") node.textContent = String(v);
          else if (k === "dataset") Object.assign(node.dataset, v);
          else if (k === "style") Object.assign(node.style, v);
          else if (k.startsWith("on") && typeof v === "function")
            node.addEventListener(k.slice(2).toLowerCase(), v);
          else node.setAttribute(k, String(v));
        }
      }
      for (const c of children) if (c && typeof c === "object") node.appendChild(c);
      return node;
    },
    createSwitchRow: (cfg) => ({ nodeType: 1, key: cfg.key, children: [] }),
    createSelectRow: (cfg) => ({ nodeType: 1, key: cfg.key, children: [] }),
    createButton: ({ label, title, onClick }) => {
      const b = makeMiniEl("button");
      b.textContent = label;
      b.title = title || "";
      if (onClick) b.addEventListener("click", onClick);
      return b;
    },
  };

  chatPurifyModule.panel.render(container, {
    ui,
    storage: store,
    getSettings: () => store.getSettings(),
    setSetting: (k, v) => store.setSetting(k, v),
    onSettingChange: (fn) => {
      const off = store.onSettingChange(fn);
      cleanups.push(off);
      return off;
    },
    onCleanup: (fn) => cleanups.push(fn),
  });

  try {
    // 确认不再渲染滑块与档位芯片
    assert.equal(findAll(container, (n) => n.tagName === "INPUT").length, 0, "设置页不得残留滑块控件");
    assert.equal(
      findAll(container, (n) => n.dataset?.chatWidthPreset !== undefined).length,
      0,
      "设置页不得残留档位芯片"
    );

    const valEl = findAll(container, (n) => n.dataset?.role === "chat-width-value")[0];
    const resetBtn = findAll(container, (n) => n.tagName === "BUTTON" && n.textContent === "恢复默认")[0];
    const descEl = findAll(container, (n) => n.className?.includes("dyex-desc"))[0];
    assert.ok(valEl && resetBtn && descEl);
    assert.match(descEl.textContent, /左边缘.*拖动/);
    assert.equal(valEl.textContent, "默认");
    assert.match(valEl.title, /538px/);
    assert.equal(resetBtn.disabled, true);

    // 边缘拖拽写入精确值（如 317px）后，设置页同步显示并解锁恢复默认按钮
    store.setSetting("chatWidth", 317);
    assert.equal(valEl.textContent, "317px");
    assert.equal(resetBtn.disabled, false);

    // 点击恢复默认按钮回到 0 并移除宽度样式
    resetBtn.dispatch("click");
    assert.equal(store.getSettings().chatWidth, 0);
    assert.equal(valEl.textContent, "默认");
    assert.equal(resetBtn.disabled, true);
    assert.equal(applied.has(PURIFY_STYLE_ID), false);

    // 外部全局重置同步刷新
    store.setSetting("chatWidth", 342);
    assert.equal(valEl.textContent, "342px");
    store.resetAllConfig();
    assert.equal(valEl.textContent, "默认");
    assert.equal(resetBtn.disabled, true);

    cleanups.forEach((fn) => fn());
  } finally {
    disposeRuntime();
  }
});

test("Issue #4 Resizer 左边缘拖拽引擎：悬停高亮、连续 1px rAF 预览、松手落盘、防穿透 click、Esc/cancel/blur 回滚、折叠隐藏与彻底清理", () => {
  assertBalancedCss(RESIZER_SHADOW_CSS);
  assert.match(RESIZER_SHADOW_CSS, /cursor:\s*ew-resize/);
  assert.match(RESIZER_SHADOW_CSS, /cursor:\s*col-resize/);

  function createFakeNode(tag = "DIV") {
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const captured = new Set();
    let parent = null;
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id: "",
      isConnected: true,
      children: [],
      style: {},
      textContent: "",
      title: "",
      shadowRoot: null,
      get parentNode() {
        return parent;
      },
      get className() {
        return Array.from(classes).join(" ");
      },
      set className(v) {
        classes.clear();
        String(v || "")
          .split(/\s+/)
          .filter(Boolean)
          .forEach((c) => classes.add(c));
      },
      classList: {
        add: (...cs) => cs.forEach((c) => classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      matches: () => false,
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      removeAttribute: (k) => attrs.delete(k),
      append(...items) {
        for (const it of items) this.appendChild(it);
      },
      appendChild(child) {
        child._setParent(this);
        this.children.push(child);
        return child;
      },
      remove() {
        if (parent) {
          parent.children = parent.children.filter((c) => c !== this);
          parent = null;
        }
        this.isConnected = false;
      },
      _setParent(p) {
        parent = p;
        this.isConnected = true;
      },
      attachShadow() {
        this.shadowRoot = createFakeNode("SHADOW-ROOT");
        return this.shadowRoot;
      },
      setPointerCapture(pid) {
        captured.add(pid);
      },
      hasPointerCapture(pid) {
        return captured.has(pid);
      },
      releasePointerCapture(pid) {
        captured.delete(pid);
      },
      _captured: captured,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const arr = listeners.get(type);
        if (!arr) return;
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      },
      dispatch(type, ev = {}) {
        const fullEv = {
          preventDefault() {
            this.defaultPrevented = true;
          },
          stopPropagation() {
            this.stopped = true;
          },
          stopImmediatePropagation() {
            this.immediateStopped = true;
          },
          ...ev,
        };
        for (const fn of Array.from(listeners.get(type) || [])) fn(fullEv);
        return fullEv;
      },
      _listenerCount(type) {
        return (listeners.get(type) || []).length;
      },
    };
    return node;
  }

  let chatWidthPx = 538;
  let chatFolded = false;
  const chatroomEl = createFakeNode("DIV");
  chatroomEl.id = "chatroom";
  chatroomEl.getBoundingClientRect = () =>
    chatFolded
      ? { left: 2560, top: 0, right: 2560, bottom: 1440, width: 0, height: 1440 }
      : { left: 2560 - chatWidthPx, top: 0, right: 2560, bottom: 1440, width: chatWidthPx, height: 1440 };

  const rightBgEl = createFakeNode("DIV");
  rightBgEl.id = "RightBackgroundLayout";
  rightBgEl.getBoundingClientRect = () => chatroomEl.getBoundingClientRect();

  const leftBgEl = createFakeNode("DIV");
  leftBgEl.id = "LeftBackgroundLayout";

  const containerEl = createFakeNode("DIV");
  containerEl.id = "ContainerBackgroundLayout";
  containerEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 2560, bottom: 1440, width: 2560, height: 1440 });

  const bodyEl = createFakeNode("BODY");
  const headEl = createFakeNode("HEAD");
  const docListeners = new Map();
  const doc = {
    head: headEl,
    body: bodyEl,
    documentElement: { nodeType: 1, clientWidth: 2560, clientHeight: 1440 },
    createElement: (tag) => createFakeNode(tag),
    getElementById(id) {
      if (id === "chatroom") return chatroomEl;
      if (id === "RightBackgroundLayout") return rightBgEl;
      if (id === "LeftBackgroundLayout") return leftBgEl;
      if (id === "ContainerBackgroundLayout") return containerEl;
      if (id === RESIZER_HOST_ID) return bodyEl.children.find((c) => c.id === RESIZER_HOST_ID) || null;
      return null;
    },
    querySelector: (sel) => (chatFolded && sel.includes("chat_room_fold") ? { nodeType: 1 } : null),
    addEventListener(t, fn) {
      if (!docListeners.has(t)) docListeners.set(t, []);
      docListeners.get(t).push(fn);
    },
    removeEventListener(t, fn) {
      const arr = docListeners.get(t);
      if (arr) docListeners.set(t, arr.filter((f) => f !== fn));
    },
  };

  const winListeners = new Map();
  let selectionCleared = 0;
  const win = {
    innerWidth: 2560,
    innerHeight: 1440,
    getComputedStyle(el) {
      if (el === leftBgEl) return { minWidth: "736px", marginRight: "0px" };
      if (el === rightBgEl) return { getPropertyValue: () => "0px" };
      return {};
    },
    getSelection: () => ({ removeAllRanges: () => { selectionCleared += 1; } }),
    addEventListener(t, fn) {
      if (!winListeners.has(t)) winListeners.set(t, []);
      winListeners.get(t).push(fn);
    },
    removeEventListener(t, fn) {
      const arr = winListeners.get(t);
      if (arr) winListeners.set(t, arr.filter((f) => f !== fn));
    },
    dispatch(t, ev = {}) {
      const fullEv = {
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.stopped = true; },
        stopImmediatePropagation() { this.immediateStopped = true; },
        ...ev,
      };
      for (const fn of Array.from(winListeners.get(t) || [])) fn(fullEv);
      return fullEv;
    },
  };

  const applied = new Map();
  const styles = {
    applyStyle: (target, id, css) => applied.set(`${target.tagName}:${id}`, css),
    removeStyle: (target, id) => applied.delete(`${target.tagName}:${id}`),
  };

  const rafs = [];
  const timeouts = new Map();
  let tid = 1;
  const previews = [];
  const commits = [];
  let cancels = 0;
  let roDisconnected = false;
  let moDisconnected = false;
  let lastMo = null;

  class FakeRO {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() { roDisconnected = true; }
  }
  class FakeMO {
    constructor(cb) { this.cb = cb; lastMo = this; }
    observe() {}
    disconnect() { moDisconnected = true; }
  }

  const resizer = mountChatResizer({
    doc,
    win,
    styles,
    onPreviewWidth: (w) => {
      previews.push(w);
      chatWidthPx = w;
    },
    onCommitWidth: (w) => {
      commits.push(w);
      chatWidthPx = w;
    },
    onCancelPreview: () => {
      cancels += 1;
      chatWidthPx = commits.length ? commits[commits.length - 1] : 538;
    },
    requestAnimationFrameFn: (cb) => {
      rafs.push(cb);
      return rafs.length;
    },
    cancelAnimationFrameFn: () => {},
    setIntervalFn: () => 99,
    clearIntervalFn: () => {},
    setTimeoutFn: (fn) => {
      const id = tid++;
      timeouts.set(id, fn);
      return id;
    },
    clearTimeoutFn: (id) => timeouts.delete(id),
    ResizeObserverCtor: FakeRO,
    MutationObserverCtor: FakeMO,
  });

  const flushRafs = () => {
    while (rafs.length) rafs.shift()();
  };

  // 1. 挂载定位精确贴合聊天栏左边缘 (2560 - 538 - 5 = 2017)
  assert.equal(applied.has(`SHADOW-ROOT:${RESIZER_STYLE_ID}`), true);
  assert.equal(resizer.hitEl.classList.contains("is-hidden"), false);
  assert.equal(resizer.hitEl.style.left, "2017px");
  assert.equal(resizer.hitEl.style.height, "1440px");

  // 2. 悬停进入显示视觉提示，离开隐藏
  resizer.hitEl.dispatch("pointerenter", { clientY: 420 });
  assert.equal(resizer.hitEl.classList.contains("is-hover"), true);
  resizer.hitEl.dispatch("pointerleave");
  assert.equal(resizer.hitEl.classList.contains("is-hover"), false);

  // 3. 原地轻点（移动 < 2px）绝不误改宽度、不落盘
  resizer.hitEl.dispatch("pointerdown", { button: 0, isPrimary: true, pointerId: 1, clientX: 2022, clientY: 420 });
  assert.equal(resizer.isDragging(), true);
  assert.equal(resizer.hitEl._captured.has(1), true);
  assert.equal(applied.has(`HEAD:${DRAG_GUARD_STYLE_ID}`), true);
  assert.equal(selectionCleared, 1);
  win.dispatch("pointermove", { pointerId: 1, clientX: 2023, clientY: 420 });
  win.dispatch("pointerup", { pointerId: 1, clientX: 2023, clientY: 420 });
  assert.equal(resizer.isDragging(), false);
  assert.equal(resizer.hitEl._captured.has(1), false);
  assert.equal(applied.has(`HEAD:${DRAG_GUARD_STYLE_ID}`), false);
  assert.equal(commits.length, 0);

  // 4. 连续向右拖拽 221px (538 -> 317px，非档位精确像素)：按帧预览，松手一次性提交，吞掉幽灵 click
  resizer.hitEl.dispatch("pointerdown", { button: 0, isPrimary: true, pointerId: 2, clientX: 2022, clientY: 500 });
  win.dispatch("pointermove", { pointerId: 2, clientX: 2150, clientY: 505 });
  win.dispatch("pointermove", { pointerId: 2, clientX: 2243, clientY: 510 });
  assert.equal(previews.length, 0, "同帧多次 move 应合并至 rAF 批处理");
  assert.equal(commits.length, 0, "拖拽过程中不写入持久化存储");
  flushRafs();
  assert.deepEqual(previews, [317]);
  assert.equal(resizer.hitEl.style.left, "2238px", "手柄应随聊天栏左边缘实时跟移 (2560-317-5)");

  win.dispatch("pointerup", { pointerId: 2, clientX: 2243, clientY: 510 });
  assert.deepEqual(commits, [317]);
  assert.equal(resizer.isDragging(), false);
  assert.equal(applied.has(`HEAD:${DRAG_GUARD_STYLE_ID}`), false);
  // 紧随松手的幽灵 click 被拦截吞掉
  const ghostClick = win.dispatch("click");
  assert.equal(ghostClick.defaultPrevented, true);
  assert.equal(ghostClick.stopped, true);

  // 5. Escape 取消拖拽 -> 回滚至拖拽前宽度，且阻断同相传播防误退剧场/全屏
  resizer.hitEl.dispatch("pointerdown", { button: 0, isPrimary: true, pointerId: 3, clientX: 2243, clientY: 500 });
  win.dispatch("pointermove", { pointerId: 3, clientX: 2300, clientY: 500 });
  flushRafs();
  assert.equal(chatWidthPx, 260);
  const escEv = win.dispatch("keydown", { key: "Escape" });
  assert.equal(escEv.defaultPrevented, true);
  assert.equal(escEv.immediateStopped, true, "Esc 取消拖拽应阻断传播，避免误退剧场/全屏模式");
  assert.equal(resizer.isDragging(), false);
  assert.equal(chatWidthPx, 317, "Esc 应回滚到拖拽前宽度 317px");
  assert.equal(commits.length, 1, "取消拖拽不应写入存储");

  // 6. window.blur / pointercancel 异常中断 -> 回滚并释放全部捕获与守卫样式
  resizer.hitEl.dispatch("pointerdown", { button: 0, isPrimary: true, pointerId: 4, clientX: 2243, clientY: 500 });
  win.dispatch("pointermove", { pointerId: 4, clientX: 2290, clientY: 500 });
  flushRafs();
  win.dispatch("blur");
  assert.equal(resizer.isDragging(), false);
  assert.equal(resizer.hitEl._captured.size, 0);
  assert.equal(applied.has(`HEAD:${DRAG_GUARD_STYLE_ID}`), false);
  assert.equal(chatWidthPx, 317);

  resizer.hitEl.dispatch("pointerdown", { button: 0, isPrimary: true, pointerId: 5, clientX: 2243, clientY: 500 });
  win.dispatch("pointermove", { pointerId: 5, clientX: 2290, clientY: 500 });
  flushRafs();
  win.dispatch("pointercancel", { pointerId: 5 });
  assert.equal(resizer.isDragging(), false);
  assert.equal(chatWidthPx, 317);
  assert.equal(cancels >= 3, true);

  // 7. 聊天室折叠 -> 隐藏手柄；展开 -> 恢复显示
  chatFolded = true;
  chatroomEl.setAttribute("style", "position: relative; display: none;");
  lastMo.cb([]);
  flushRafs();
  assert.equal(resizer.hitEl.classList.contains("is-hidden"), true);

  chatFolded = false;
  chatroomEl.setAttribute("style", "position: relative;");
  lastMo.cb([]);
  flushRafs();
  assert.equal(resizer.hitEl.classList.contains("is-hidden"), false);

  // 8. 销毁清理（SPA 切房）-> 宿主移除、观察器断开、拖拽中也能安全收尾
  resizer.hitEl.dispatch("pointerdown", { button: 0, isPrimary: true, pointerId: 6, clientX: 2243, clientY: 500 });
  resizer.destroy();
  assert.equal(resizer.isDragging(), false);
  assert.equal(roDisconnected, true);
  assert.equal(moDisconnected, true);
  assert.equal(applied.has(`HEAD:${DRAG_GUARD_STYLE_ID}`), false);
  assert.equal(doc.getElementById(RESIZER_HOST_ID), null);
  assert.equal((winListeners.get("pointermove") || []).length, 0);
  assert.equal((winListeners.get("keydown") || []).length, 0);
  assert.equal((winListeners.get("resize") || []).length, 0);
});
