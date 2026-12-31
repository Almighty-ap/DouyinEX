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
