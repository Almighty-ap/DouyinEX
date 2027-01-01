import test from "node:test";
import assert from "node:assert/strict";
import {
  PLUS1_COOLDOWN_MS,
  normalizeChatText,
  normalizeUsername,
  parseChatRowText,
  extractUsername,
  extractMessageContent,
  formatMention,
  detectSystemSpamKind,
  isLikeShareFollowSpam,
  detectScoreIntimacyKind,
  isScoreOrIntimacySpam,
  isEnterRowText,
  isGiftRowText,
  isOverlayActionableRow,
  normalizeBlacklist,
  addBlockedUser,
  removeBlockedUser,
  getBlockMatch,
  isUserBlocked,
  listBlockedUsers,
  clearBlacklist,
  countBlacklist,
  appendShieldKeyword,
  createCooldownGate,
  computeOverlayBarPosition,
  buildStripBadgesCss,
  buildExpandChatHeightCss,
  buildChatWidthCss,
  buildHideBottomEntryBarCss,
  buildVirtualSafeCollapseCss,
  buildSafeHideModeCss,
  buildChatPurifyCss,
  CHAT_WIDTH_DEFAULT,
  CHAT_WIDTH_MIN,
  CHAT_WIDTH_MAX,
  CHAT_RESIZER_HANDLE_WIDTH,
  normalizeChatWidth,
  computeChatWidthDragBounds,
  computeDraggedChatWidth,
  computeResizerHandleRect,
} from "../src/lib/chatFilterPro.js";
import { createStorage, createMemoryBackend, STORAGE_KEYS } from "../src/core/storage.js";
import { createRegistry } from "../src/core/registry.js";
import { createChatObserver } from "../src/core/chatObserver.js";
import {
  mountChatShield,
  getItemText,
  getRepeatContent,
  HIDDEN_ATTR,
  SHIELD_STYLE_ID,
  SHIELD_HIDE_CSS,
  SHIELD_ENTER_BANNER_CSS,
  CONTENT_EMOJI_SEL,
} from "../src/packages/Chat/Shield.js";
import { mountChatPurify, SAFE_HIDE_ROOT_ATTR, SPAM_ATTR } from "../src/packages/ChatPurify/Purify.js";
import {
  mountDisableCloseJump,
  isExcludedSubtree,
} from "../src/packages/DisableCloseJump/DisableCloseJump.js";
import chatPurifyModule from "../src/packages/ChatPurify/module.js";

/* ==================== 1. 用户名与公屏行解析 ==================== */

test("parseChatRowText / extractUsername / extractMessageContent：支持全角/半角冒号、正文含冒号与零宽字符", () => {
  const full = parseChatRowText("小明：这波操作666");
  assert.equal(full.username, "小明");
  assert.equal(full.content, "这波操作666");
  assert.equal(full.hasSeparator, true);

  const half = parseChatRowText("Alice: nice play");
  assert.equal(half.username, "Alice");
  assert.equal(half.content, "nice play");

  // 正文中含时间冒号不能错切用户名
  const timeInContent = parseChatRowText("小明：12:30 准时开播");
  assert.equal(timeInContent.username, "小明");
  assert.equal(timeInContent.content, "12:30 准时开播");

  // 清理零宽字符与多余空白
  assert.equal(extractUsername("\u200b  小明\u200e ： 哈哈哈 "), "小明");
  assert.equal(extractMessageContent("\u200b  小明\u200e ： 哈哈哈 "), "哈哈哈");
  assert.equal(normalizeChatText("  a\u200b   b  "), "a b");
  assert.equal(normalizeUsername("＠测试用户"), "测试用户");

  // 系统行为无冒号行提取前缀用户名
  assert.equal(extractUsername("张三 来了"), "张三");
  assert.equal(extractUsername("张三 点赞了直播间"), "张三");
  assert.equal(extractUsername("张三点赞了直播间"), "张三");
  assert.equal(extractUsername("张三 分享了直播间"), "张三");
  assert.equal(extractUsername("张三 关注了主播"), "张三");
  assert.equal(extractUsername("张三 送出了 玫瑰 ×1"), "张三");

  // 纯公告/无分隔符正文不误猜用户名
  assert.equal(extractUsername("欢迎来到直播间，禁止发布违法违规信息"), "");
  assert.equal(extractUsername(""), "");
  assert.equal(extractUsername(null), "");

  // @回复格式化
  assert.equal(formatMention("小明"), "@小明 ");
  assert.equal(formatMention("@小明"), "@小明 ");
  assert.equal(formatMention("   "), "");
});

/* ==================== 2. 点赞 / 分享 / 关注系统流水识别 (F051) ==================== */

test("detectSystemSpamKind / isLikeShareFollowSpam：精准识别点赞/分享/关注且不误伤正常聊天", () => {
  assert.equal(detectSystemSpamKind("小明 点赞了直播间"), "like");
  assert.equal(detectSystemSpamKind("小明点赞了直播间"), "like");
  assert.equal(detectSystemSpamKind("小明 为主播点赞了"), "like");
  assert.equal(detectSystemSpamKind("小明 给主播点了赞"), "like");
  assert.equal(detectSystemSpamKind("小明：点赞了直播间"), "like");

  assert.equal(detectSystemSpamKind("小红 分享了直播间"), "share");
  assert.equal(detectSystemSpamKind("小红分享了本场直播"), "share");
  assert.equal(detectSystemSpamKind("t 推荐了直播"), "share");
  assert.equal(detectSystemSpamKind("t 推荐了直播间"), "share");
  assert.equal(detectSystemSpamKind("t推荐了本场直播"), "share");
  assert.equal(detectSystemSpamKind("t：推荐了这场直播"), "share");
  assert.equal(extractUsername("t 推荐了直播"), "t");

  assert.equal(detectSystemSpamKind("老王 关注了主播"), "follow");
  assert.equal(detectSystemSpamKind("老王关注了主播"), "follow");
  assert.equal(detectSystemSpamKind("老王：关注了主播"), "follow");

  assert.equal(isLikeShareFollowSpam("小明 点赞了直播间"), true);
  assert.equal(isLikeShareFollowSpam("小红 分享了直播间"), true);
  assert.equal(isLikeShareFollowSpam("t 推荐了直播"), true);
  assert.equal(isLikeShareFollowSpam("老王 关注了主播"), true);

  // 正常发言中包含同类词语绝不误伤
  assert.equal(isLikeShareFollowSpam("小明：大家快点赞了直播间支持一下"), false);
  assert.equal(isLikeShareFollowSpam("小红：我早就关注了主播哈哈"), false);
  assert.equal(isLikeShareFollowSpam("张三：他推荐了直播"), false);
  assert.equal(isLikeShareFollowSpam("老王：666666"), false);

  // DOM 明确标记为普通聊天正文容器（.webcast-chatroom___content-with-emoji-text）时豁免
  assert.equal(isLikeShareFollowSpam("小明：点赞了直播间", { hasChatContentNode: true }), false);
  assert.equal(isLikeShareFollowSpam("小明 点赞了直播间", { hasChatContentNode: true }), false);
  assert.equal(isLikeShareFollowSpam("t 推荐了直播", { hasChatContentNode: true }), false);
  assert.equal(isLikeShareFollowSpam("t：推荐了直播", { hasChatContentNode: true }), false);
});

test("isEnterRowText / isGiftRowText / isOverlayActionableRow：准确过滤不可操作行", () => {
  assert.equal(isEnterRowText("张三 来了"), true);
  assert.equal(isEnterRowText("张三 进入了直播间"), true);
  assert.equal(isEnterRowText("张三 进入直播间"), true);
  assert.equal(isEnterRowText("44 言覃三金 加入了直播间"), true);
  assert.equal(isEnterRowText("凌晨， 加入了直播间"), true);
  assert.equal(isEnterRowText("张三 加入直播间"), true);
  assert.equal(isEnterRowText("\u200b张三 加入了直播间\u200e"), true);
  assert.equal(isEnterRowText("张三 踏着七彩祥云来了"), true);
  assert.equal(isEnterRowText("张三 骑着电驴来了"), true);
  assert.equal(isEnterRowText("小明：他来了"), false);
  assert.equal(isEnterRowText("小明：我刚加入了直播间"), false);
  assert.equal(isEnterRowText("张三 加入了直播间", { hasChatContentNode: true }), false);

  assert.equal(isGiftRowText("小明：送出了 鲜花 ×1"), true);
  assert.equal(isGiftRowText("小明 送出了 玫瑰"), true);
  assert.equal(isGiftRowText("小明：送出了祝福", { hasChatContentNode: true }), false);

  assert.equal(isOverlayActionableRow("小明：这波太秀了"), true);
  assert.equal(isOverlayActionableRow("张三 来了"), false);
  assert.equal(isOverlayActionableRow("张三 点赞了直播间"), false);
  assert.equal(isOverlayActionableRow("张三 分享了直播间"), false);
  assert.equal(isOverlayActionableRow("张三 关注了主播"), false);
  assert.equal(isOverlayActionableRow("莫尼嘎^ 为主播加了 10分"), false);
  assert.equal(isOverlayActionableRow("烂尾.解锁新里程：总亲密度达 5200"), false);
  assert.equal(isOverlayActionableRow("Auröra解锁新里程：总亲密度达 5200"), false);
  assert.equal(isOverlayActionableRow("张三 亲密度 +10"), false);
  assert.equal(isOverlayActionableRow("A:B 为主播加了 10分"), false);
  assert.equal(isOverlayActionableRow("A：B 为主播加了 10分"), false);
  assert.equal(isOverlayActionableRow("12:30 为主播加了 20分"), false);
  assert.equal(isOverlayActionableRow("A:B:C 为主播加了 10分"), false);
  assert.equal(isOverlayActionableRow("A:B 解锁新里程：总亲密度达 5200"), false);
  assert.equal(isOverlayActionableRow("A：B解锁新里程：总亲密度达 5200"), false);
  assert.equal(isOverlayActionableRow("A:B:C 解锁新里程：总亲密度达 5200"), false);
  assert.equal(isOverlayActionableRow("A:B 总亲密度达 5200"), false);
  assert.equal(isOverlayActionableRow("A:B 亲密度 +10"), false);
  assert.equal(isOverlayActionableRow("小明：为主播加了 10分", { hasChatContentNode: true }), true);
  assert.equal(
    isOverlayActionableRow("小明：解锁新里程：总亲密度达 5200", { hasChatContentNode: true }),
    true
  );
  assert.equal(isOverlayActionableRow("张三：送出了 玫瑰"), false);
  assert.equal(isOverlayActionableRow("系统公告", { isSystemNode: true }), false);
  assert.equal(isOverlayActionableRow("   "), false);
});

test("detectScoreIntimacyKind / isScoreOrIntimacySpam：精准命中加分/亲密度里程真实样本与变体，严防误杀", () => {
  // 截图真实样本（加分 / 亲密度里程）
  assert.equal(detectScoreIntimacyKind("莫尼嘎^ 为主播加了 10分"), "score");
  assert.equal(detectScoreIntimacyKind("莫尼嘎^ 为主播加了 20分"), "score");
  assert.equal(detectScoreIntimacyKind("烂尾.解锁新里程：总亲密度达 5200"), "intimacy");
  assert.equal(detectScoreIntimacyKind("Auröra解锁新里程：总亲密度达 5200"), "intimacy");

  // 加分常见变体：有无空格、有无冒号、含冒号用户名、小数/万/W、千分位、给/增加/贡献、零宽字符
  assert.equal(detectScoreIntimacyKind("莫尼嘎^为主播加了20分"), "score");
  assert.equal(detectScoreIntimacyKind("xxx：为主播加了 10 分"), "score");
  assert.equal(detectScoreIntimacyKind("xxx 为主播增加了 1.5万分"), "score");
  assert.equal(detectScoreIntimacyKind("xxx 给主播加了 50分"), "score");
  assert.equal(detectScoreIntimacyKind("xxx 为主播贡献了 100分"), "score");
  assert.equal(detectScoreIntimacyKind("xxx 为主播加了 1,000分！"), "score");
  assert.equal(detectScoreIntimacyKind("\u200b莫尼嘎^ 为主播加了 10分\u200e"), "score");
  assert.equal(detectScoreIntimacyKind("A:B 为主播加了 10分"), "score");
  assert.equal(detectScoreIntimacyKind("A:B为主播加了10分"), "score");
  assert.equal(detectScoreIntimacyKind("A：B 为主播加了 10分"), "score");
  assert.equal(detectScoreIntimacyKind("12:30 为主播加了 20分"), "score");
  assert.equal(detectScoreIntimacyKind("A:B:C 为主播加了 10分"), "score");
  assert.equal(isScoreOrIntimacySpam("莫尼嘎^ 为主播加了 10分"), true);

  // 亲密度里程与增长变体：半角/全角冒号、含冒号用户名、独立里程/等级/提升/+N、万/W、零宽字符
  assert.equal(detectScoreIntimacyKind("张三 解锁新里程: 亲密度达1.2万"), "intimacy");
  assert.equal(detectScoreIntimacyKind("张三：解锁新里程：总亲密度达 5200"), "intimacy");
  assert.equal(detectScoreIntimacyKind("张三 解锁新里程：亲密度等级提升至 10级"), "intimacy");
  assert.equal(detectScoreIntimacyKind("张三 总亲密度达 5200"), "intimacy");
  assert.equal(detectScoreIntimacyKind("张三 亲密度提升至 5200"), "intimacy");
  assert.equal(detectScoreIntimacyKind("张三 亲密度 +10"), "intimacy");
  assert.equal(detectScoreIntimacyKind("张三 亲密度达到 1.5W分"), "intimacy");
  assert.equal(detectScoreIntimacyKind("\u200b烂尾.解锁新里程：总亲密度达 5200\u200e"), "intimacy");
  assert.equal(detectScoreIntimacyKind("A:B 解锁新里程：总亲密度达 5200"), "intimacy");
  assert.equal(detectScoreIntimacyKind("A:B解锁新里程：总亲密度达 5200"), "intimacy");
  assert.equal(detectScoreIntimacyKind("A：B解锁新里程：总亲密度达 5200"), "intimacy");
  assert.equal(detectScoreIntimacyKind("A:B:C 解锁新里程：总亲密度达 5200"), "intimacy");
  assert.equal(detectScoreIntimacyKind("A:B 总亲密度达 5200"), "intimacy");
  assert.equal(detectScoreIntimacyKind("A:B 亲密度 +10"), "intimacy");
  assert.equal(detectScoreIntimacyKind("A:B 亲密度提升至 5200"), "intimacy");
  assert.equal(isScoreOrIntimacySpam("Auröra解锁新里程：总亲密度达 5200"), true);

  // DOM 明确含正文表情容器时必须严格豁免（防止误杀手动复读或闲聊的正常弹幕）
  assert.equal(
    detectScoreIntimacyKind("莫尼嘎^ 为主播加了 10分", { hasChatContentNode: true }),
    null
  );
  assert.equal(
    isScoreOrIntimacySpam("小明：为主播加了 10分", { hasChatContentNode: true }),
    false
  );
  assert.equal(
    isScoreOrIntimacySpam("小明：听说有人为主播加了 10分", { hasChatContentNode: true }),
    false
  );
  assert.equal(
    detectScoreIntimacyKind("烂尾.解锁新里程：总亲密度达 5200", { hasChatContentNode: true }),
    null
  );
  assert.equal(
    isScoreOrIntimacySpam("小明：解锁新里程：总亲密度达 5200", { hasChatContentNode: true }),
    false
  );
  assert.equal(
    isScoreOrIntimacySpam("小明：听说他解锁新里程：总亲密度达 5200", { hasChatContentNode: true }),
    false
  );
  assert.equal(
    isScoreOrIntimacySpam("小明：他总亲密度达 5200", { hasChatContentNode: true }),
    false
  );
  assert.equal(
    isScoreOrIntimacySpam("张三 亲密度 +10", { hasChatContentNode: true }),
    false
  );

  // 普通房间公告、含「解锁新里程/亲密度」的活动公告、普通发言及空值绝不误杀
  assert.equal(
    detectScoreIntimacyKind("欢迎来到直播间！抖音严禁未成年人直播或打赏，请理性消费。"),
    null
  );
  assert.equal(detectScoreIntimacyKind("系统消息：直播间已开启保护模式"), null);
  assert.equal(detectScoreIntimacyKind("系统公告：直播间亲密度活动开启，详情请点击"), null);
  assert.equal(detectScoreIntimacyKind("系统公告：解锁新里程：参与亲密度互动赢好礼"), null);
  assert.equal(detectScoreIntimacyKind("系统公告：解锁新里程：活动规则请查看亲密度说明"), null);
  assert.equal(detectScoreIntimacyKind("系统公告：解锁新里程：总亲密度达 5200 可领福利"), null);
  assert.equal(detectScoreIntimacyKind("张三：主播今天状态真好"), null);
  assert.equal(detectScoreIntimacyKind("小明：大家快为主播加了 10分加油"), null);
  assert.equal(detectScoreIntimacyKind("小明：我的亲密度才 100"), null);
  assert.equal(detectScoreIntimacyKind(""), null);
  assert.equal(detectScoreIntimacyKind("   "), null);
  assert.equal(detectScoreIntimacyKind(null), null);
});

/* ==================== 3. 单房 vs 全局用户黑名单 CRUD 与匹配 (`dyex:blacklist`) ==================== */

test("blacklist：单房作用域与全局作用域隔离、大小写不敏感匹配与 userId 跨改名命中", () => {
  let bl = normalizeBlacklist(null);
  assert.deepEqual(bl, { users: [], rooms: {} });

  // 单房拉黑仅在 room 1001 生效，不波及 room 2002
  bl = addBlockedUser(bl, { nickname: "刷屏哥", userId: "u_100" }, { scope: "room", webRid: "1001", now: 1000 });
  assert.equal(isUserBlocked(bl, "刷屏哥", { webRid: "1001" }), true);
  assert.equal(isUserBlocked(bl, "刷屏哥", { webRid: "2002" }), false);
  assert.equal(isUserBlocked(bl, "刷屏哥", { webRid: null }), false);

  // 即使对方改了昵称，凭 userId 仍精准命中
  assert.equal(isUserBlocked(bl, { nickname: "改名后的号", userId: "u_100" }, { webRid: "1001" }), true);
  assert.equal(getBlockMatch(bl, { nickname: "刷屏哥" }, { webRid: "1001" }).scope, "room");

  // 全局拉黑跨房间生效且优先级高于单房
  bl = addBlockedUser(bl, { nickname: "GlobalTroll" }, { scope: "global", now: 2000 });
  assert.equal(isUserBlocked(bl, "globaltroll", { webRid: "1001" }), true);
  assert.equal(isUserBlocked(bl, "GLOBALTROLL", { webRid: "9999" }), true);
  assert.equal(isUserBlocked(bl, "globaltroll"), true);
  assert.equal(getBlockMatch(bl, "globaltroll", { webRid: "1001" }).scope, "global");

  // 重复拉黑同一用户时自动去重并补全 userId
  bl = addBlockedUser(bl, { nickname: "GlobalTroll", userId: "u_999" }, { scope: "global", now: 3000 });
  assert.equal(bl.users.length, 1);
  assert.equal(bl.users[0].userId, "u_999");

  // 未提供 webRid 时以 room 作用域添加不会误污染全局
  const beforeNoRid = countBlacklist(bl, "1001");
  bl = addBlockedUser(bl, { nickname: "不应误加全局" }, { scope: "room", webRid: null });
  assert.deepEqual(countBlacklist(bl, "1001"), beforeNoRid);
});

test("blacklist：移除、搜索过滤、清空、分片同步与 appendShieldKeyword", () => {
  let bl = normalizeBlacklist({
    users: ["全局一号", { nickname: "全局二号", userId: "200" }],
    rooms: {
      "1001": ["房内一号", "房内二号"],
      "2002": ["他房一号"],
    },
  });

  // listBlockedUsers 按作用域与关键词检索
  assert.equal(listBlockedUsers(bl, { scope: "global" }).length, 2);
  assert.equal(listBlockedUsers(bl, { scope: "room", webRid: "1001" }).length, 2);
  assert.equal(listBlockedUsers(bl, { scope: "all", webRid: "1001" }).length, 4);
  assert.equal(listBlockedUsers(bl, { scope: "all", webRid: "1001", query: "200" }).length, 1);
  assert.equal(listBlockedUsers(bl, { scope: "allRooms" }).length, 3);

  // 仅移除房间内条目，不影响全局
  bl = removeBlockedUser(bl, "房内一号", { scope: "room", webRid: "1001" });
  assert.equal(isUserBlocked(bl, "房内一号", { webRid: "1001" }), false);
  assert.equal(isUserBlocked(bl, "房内二号", { webRid: "1001" }), true);

  // 清空单房后删除空房间键
  bl = clearBlacklist(bl, { scope: "room", webRid: "1001" });
  assert.equal(bl.rooms["1001"], undefined);
  assert.equal(bl.rooms["2002"].length, 1);
  assert.equal(bl.users.length, 2);

  // 与 core/storage.js dyex:blacklist 分片读写及跨标签页同步
  const backend = createMemoryBackend();
  const store = createStorage({ backend });
  const events = [];
  const off = store.onShardChange(STORAGE_KEYS.BLACKLIST, (val, meta) => {
    events.push({ val, remote: meta.remote });
  });
  store.setShard(STORAGE_KEYS.BLACKLIST, bl);
  assert.equal(isUserBlocked(store.getShard(STORAGE_KEYS.BLACKLIST), "全局一号"), true);
  backend.simulateRemoteChange(STORAGE_KEYS.BLACKLIST, { users: ["远端拉黑"], rooms: {} });
  assert.equal(events.length, 2);
  assert.equal(events[1].remote, true);
  assert.equal(isUserBlocked(events[1].val, "远端拉黑"), true);
  off();

  // 关键词追加去重
  assert.equal(appendShieldKeyword("广告\n刷屏", "代练"), "广告\n刷屏\n代练");
  assert.equal(appendShieldKeyword("广告\n刷屏", "刷屏"), "广告\n刷屏");
  assert.equal(appendShieldKeyword("", "  测试词 "), "测试词");
});

/* ==================== 4. 800ms `+1` 冷却门控 ==================== */

test("createCooldownGate：默认 800ms 冷却门控精准放行与拦截", () => {
  assert.equal(PLUS1_COOLDOWN_MS, 800);
  let now = 1000;
  const gate = createCooldownGate(PLUS1_COOLDOWN_MS, { now: () => now });

  assert.equal(gate.canTrigger(), true);
  assert.equal(gate.remainingMs(), 0);

  const first = gate.tryTrigger();
  assert.deepEqual(first, { allowed: true, remainingMs: 0 });

  // 冷却窗口内拦截
  now = 1000;
  assert.deepEqual(gate.tryTrigger(), { allowed: false, remainingMs: 800 });

  now = 1350;
  assert.equal(gate.canTrigger(), false);
  assert.equal(gate.remainingMs(), 450);
  assert.deepEqual(gate.tryTrigger(), { allowed: false, remainingMs: 450 });

  now = 1799;
  assert.deepEqual(gate.tryTrigger(), { allowed: false, remainingMs: 1 });

  // 满 800ms 精准放行
  now = 1800;
  assert.equal(gate.canTrigger(), true);
  assert.deepEqual(gate.tryTrigger(), { allowed: true, remainingMs: 0 });

  // 再次进入冷却并支持 reset 立即重置
  now = 1900;
  assert.equal(gate.canTrigger(), false);
  gate.reset();
  assert.equal(gate.canTrigger(), true);
});

/* ==================== 5. 悬浮操作条容器/视口双重钳位几何 (F044) ==================== */

test("computeOverlayBarPosition：严格钳位在聊天容器与浏览器视口交集内", () => {
  const containerRect = { left: 920, top: 100, right: 1260, bottom: 660, width: 340, height: 560 };
  const viewport = { width: 1280, height: 720 };
  const barSize = { width: 240, height: 28 };

  // 1. 常规居中条目：右对齐于条目内且垂直居中
  const normal = computeOverlayBarPosition({
    itemRect: { left: 928, top: 300, right: 1252, bottom: 340, width: 324, height: 40 },
    containerRect,
    barSize,
    viewport,
    margin: 4,
  });
  assert.equal(normal.visible, true);
  assert.equal(normal.left, 1252 - 240 - 4);
  assert.equal(normal.top, Math.round((300 + 340 - 28) / 2));
  assert.equal(normal.clampedX, false);
  assert.equal(normal.clampedY, false);

  // 2. 顶部半截滚出容器的条目：严禁溢出 containerRect.top + margin
  const nearTop = computeOverlayBarPosition({
    itemRect: { left: 928, top: 82, right: 1252, bottom: 112, width: 324, height: 30 },
    containerRect,
    barSize,
    viewport,
    margin: 4,
  });
  assert.equal(nearTop.visible, true);
  assert.ok(nearTop.top >= containerRect.top + 4);
  assert.equal(nearTop.top, 104);
  assert.equal(nearTop.clampedY, true);

  // 3. 底部半截滚出容器的条目：严禁溢出 containerRect.bottom - margin
  const nearBottom = computeOverlayBarPosition({
    itemRect: { left: 928, top: 646, right: 1252, bottom: 678, width: 324, height: 32 },
    containerRect,
    barSize,
    viewport,
    margin: 4,
  });
  assert.equal(nearBottom.visible, true);
  assert.ok(nearBottom.top + barSize.height <= containerRect.bottom - 4);
  assert.equal(nearBottom.top, 660 - 4 - 28);
  assert.equal(nearBottom.clampedY, true);

  // 4. 容器右侧/底部超出视口时，按容器 ∩ 视口双重钳位
  const clippedByViewport = computeOverlayBarPosition({
    itemRect: { left: 1000, top: 680, right: 1360, bottom: 730, width: 360, height: 50 },
    containerRect: { left: 980, top: 100, right: 1380, bottom: 760, width: 400, height: 660 },
    barSize,
    viewport,
    margin: 4,
  });
  assert.equal(clippedByViewport.visible, true);
  assert.ok(clippedByViewport.left + barSize.width <= viewport.width - 4);
  assert.ok(clippedByViewport.top + barSize.height <= viewport.height - 4);
  assert.equal(clippedByViewport.clampedX, true);
  assert.equal(clippedByViewport.clampedY, true);

  // 5. 完全滚出可视区或容器折叠时返回 visible: false
  const scrolledOut = computeOverlayBarPosition({
    itemRect: { left: 928, top: 40, right: 1252, bottom: 90, width: 324, height: 50 },
    containerRect,
    barSize,
    viewport,
  });
  assert.equal(scrolledOut.visible, false);

  const collapsed = computeOverlayBarPosition({
    itemRect: { left: 0, top: 300, right: 300, bottom: 330, width: 300, height: 30 },
    containerRect: { left: 0, top: 0, right: 0, bottom: 500, width: 0, height: 500 },
    barSize,
    viewport,
  });
  assert.equal(collapsed.visible, false);
});

/* ==================== 6. F046 / F047 / F051 CSS 生成器与模块声明检查 ==================== */

function countBraces(css) {
  let open = 0;
  let close = 0;
  for (const ch of css) {
    if (ch === "{") open += 1;
    else if (ch === "}") close += 1;
  }
  return { open, close };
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

function assertVirtualSafeCollapseRules(css, attrName) {
  const braces = countBraces(css);
  assert.equal(braces.open, braces.close);
  assert.equal((css.match(/\(/g) || []).length, (css.match(/\)/g) || []).length);
  assert.equal((css.match(/\[/g) || []).length, (css.match(/\]/g) || []).length);

  const rules = parseCssRules(css);
  const gate = ':root:not([data-dyex-safe-hide="visibility"])';
  const mainSelector = `${gate} .webcast-chatroom___item[${attrName}="1"]`;

  const mainRule = rules.find((r) => r.selector === mainSelector);
  assert.ok(mainRule, `缺少带 visibility 门控的主列表 1px 折叠规则: ${mainSelector}`);
  assert.match(mainRule.body, /height:\s*1px\s*!important/);
  assert.match(mainRule.body, /min-height:\s*0\s*!important/);
  assert.match(mainRule.body, /max-height:\s*1px\s*!important/);
  assert.match(mainRule.body, /box-sizing:\s*border-box\s*!important/);
  assert.match(mainRule.body, /padding:\s*0\s*!important/);
  assert.match(mainRule.body, /margin:\s*0\s*!important/);
  assert.match(mainRule.body, /border:\s*0\s*!important/);
  assert.match(mainRule.body, /overflow:\s*hidden\s*!important/);
  assert.match(mainRule.body, /line-height:\s*0\s*!important/);
  assert.match(mainRule.body, /font-size:\s*0\s*!important/);
  assert.match(mainRule.body, /opacity:\s*0\s*!important/);
  assert.match(mainRule.body, /visibility:\s*hidden\s*!important/);
  assert.match(mainRule.body, /pointer-events:\s*none\s*!important/);
  assert.match(mainRule.body, /user-select:\s*none\s*!important/);
  assert.match(mainRule.body, /background:\s*transparent\s*!important/);
  assert.match(mainRule.body, /box-shadow:\s*none\s*!important/);
  assert.doesNotMatch(
    mainRule.body,
    /\bdisplay:\s*(?:none|block)/i,
    "主列表虚拟槽位折叠规则严禁使用 display: none 或 display: block"
  );

  const bottomRule = rules.find(
    (r) =>
      r.selector.includes(".webcast-chatroom___bottom-message") &&
      r.selector.includes(".webcast-chatroom___bottom_message") &&
      r.selector.includes(".webcast-chatroom___list ~ .webcast-chatroom___list")
  );
  assert.ok(bottomRule, "缺少底部非虚拟化进场飘条 0px 折叠规则");
  const bottomSelectors = bottomRule.selector
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  assert.equal(bottomSelectors.length, 3);
  for (const sel of bottomSelectors) {
    assert.ok(sel.startsWith(`${gate} `), `底部飘条规则必须受 visibility 门控: ${sel}`);
    assert.ok(sel.includes(`[${attrName}="1"]`), `底部飘条规则必须匹配属性 ${attrName}: ${sel}`);
  }
  assert.match(bottomRule.body, /display:\s*none\s*!important/);
}

test("ChatPurify CSS 生成器：默认空串、F046 严格豁免正文表情 img、F051 虚拟列表安全折叠与 visibility 占位", () => {
  assert.equal(buildChatPurifyCss({}), "");

  const badgesCss = buildStripBadgesCss();
  assert.match(badgesCss, /user_grade_level/);
  assert.match(badgesCss, /fansclub/);
  assert.match(badgesCss, /\.webcast-chatroom___content-with-emoji-text img/);
  assert.doesNotMatch(badgesCss, /visibility:\s*visible/);
  const bBraces = countBraces(badgesCss);
  assert.equal(bBraces.open, bBraces.close);

  const expandCss = buildExpandChatHeightCss();
  assert.match(expandCss, /live-room-audience/);
  assert.doesNotMatch(expandCss, /:first-of-type/);
  assert.match(
    expandCss,
    /\.webcast-chatroom___list:not\(\[data-dyex-bottom-entry="1"\]\):not\(\.webcast-chatroom___list ~ \.webcast-chatroom___list\)/
  );
  const eBraces = countBraces(expandCss);
  assert.equal(eBraces.open, eBraces.close);

  const bottomCss = buildHideBottomEntryBarCss();
  assert.match(bottomCss, /\.webcast-chatroom___bottom-message/);
  assert.match(bottomCss, /data-dyex-bottom-entry="1"/);

  const visCss = buildSafeHideModeCss("visibility", { includeSpamRule: true });
  assert.match(visCss, /visibility:\s*hidden\s*!important/);
  assert.match(visCss, /data-dyex-purify-spam="1"/);
  assert.match(visCss, /data-dyex-blocked="1"/);
  assert.match(visCss, /data-dyex-hidden="1"/);
  assert.doesNotMatch(visCss, /display:\s*none/);
  assert.doesNotMatch(visCss, /display:\s*block/);
  assert.doesNotMatch(visCss, /height:\s*1px/);

  assert.equal(buildSafeHideModeCss("collapse", { includeSpamRule: false }), "");
  const collapseCss = buildSafeHideModeCss("collapse", { includeSpamRule: true });
  assertVirtualSafeCollapseRules(collapseCss, "data-dyex-purify-spam");

  const allCss = buildChatPurifyCss({
    chatStripBadges: true,
    chatExpandHeight: true,
    chatHideBottomEntryBar: true,
    chatHideLikeShare: true,
    chatHideScoreIntimacy: true,
    chatSafeHideMode: "visibility",
  });
  const allBraces = countBraces(allCss);
  assert.ok(allBraces.open > 0);
  assert.equal(allBraces.open, allBraces.close);

  // 单独开启 chatHideScoreIntimacy 在 collapse 与 visibility 模式下均正确生成隐藏 CSS
  const scoreCollapseCss = buildChatPurifyCss({ chatHideScoreIntimacy: true });
  assertVirtualSafeCollapseRules(scoreCollapseCss, "data-dyex-purify-spam");

  const scoreVisCss = buildChatPurifyCss({
    chatHideScoreIntimacy: true,
    chatSafeHideMode: "visibility",
  });
  assert.match(scoreVisCss, /visibility:\s*hidden\s*!important/);
  assert.match(scoreVisCss, /data-dyex-purify-spam="1"/);
  assert.doesNotMatch(scoreVisCss, /display:\s*(?:none|block)/);
  const svBraces = countBraces(scoreVisCss);
  assert.equal(svBraces.open, svBraces.close);
});

test("buildVirtualSafeCollapseCss：主列表 1px 折叠兼容 ResizeObserver、底部非虚拟化飘条保留 display:none 且 Shield/Purify 共享权威生成", () => {
  assert.equal(buildVirtualSafeCollapseCss(""), "");
  assert.equal(buildVirtualSafeCollapseCss("   "), "");

  const customCss = buildVirtualSafeCollapseCss("data-dyex-blocked", "黑名单虚拟列表安全折叠");
  assert.ok(customCss.startsWith("/* 黑名单虚拟列表安全折叠 */\n"));
  assertVirtualSafeCollapseRules(customCss, "data-dyex-blocked");

  const noCommentCss = buildVirtualSafeCollapseCss("data-dyex-custom");
  assert.equal(noCommentCss.includes("/*"), false);
  assertVirtualSafeCollapseRules(noCommentCss, "data-dyex-custom");

  // Shield.js 的 SHIELD_HIDE_CSS 与 buildSafeHideModeCss("collapse", { includeSpamRule: true }) 共享 buildVirtualSafeCollapseCss
  assert.equal(
    SHIELD_HIDE_CSS,
    buildVirtualSafeCollapseCss(
      HIDDEN_ATTR,
      "公屏屏蔽虚拟列表安全折叠隐藏（兼容 ResizeObserver 与 visibility 占位模式）"
    )
  );
  assertVirtualSafeCollapseRules(SHIELD_HIDE_CSS, HIDDEN_ATTR);

  const purifyCollapseCss = buildSafeHideModeCss("collapse", { includeSpamRule: true });
  assert.equal(
    purifyCollapseCss,
    buildVirtualSafeCollapseCss(
      "data-dyex-purify-spam",
      "F051: 点赞/分享/关注及加分/亲密度流水虚拟列表安全折叠隐藏（绝不调用 .remove()）"
    )
  );
  assertVirtualSafeCollapseRules(purifyCollapseCss, "data-dyex-purify-spam");
});

test("F047 buildExpandChatHeightCss：结构 :has() 精准折叠顶部观众/榜单容器、多层包裹覆盖、排除次级列表且零哈希类名", () => {
  const css = buildExpandChatHeightCss();

  // 1. 必须包含 #chatroom 顶层与嵌套一层的结构 :has([data-e2e="live-room-audience"]) 规则
  assert.match(css, /#chatroom\s*>\s*:has\(\[data-e2e="live-room-audience"\]\)/);
  assert.match(css, /#chatroom\s*>\s*\*\s*>\s*:has\(\[data-e2e="live-room-audience"\]\)/);
  assert.match(css, /#RightBackgroundLayout\s*>\s*:has\(\[data-e2e="live-room-audience"\]\)/);

  // 2. 所有 :has([data-e2e="live-room-audience"]) 规则均必须携带保护聊天区与输入框的 :not(:has(...)) 守卫
  const audienceHasLines = css
    .split(/\r?\n/)
    .filter((line) => line.includes(':has([data-e2e="live-room-audience"])'));
  assert.ok(audienceHasLines.length >= 4);
  for (const line of audienceHasLines) {
    assert.match(line, /:not\(:has\(\.webcast-chatroom___list\)\)/);
    assert.match(line, /:not\(:has\(\.webcast-chatroom\)\)/);
    assert.match(line, /:not\(:has\(\.webcast-chatroom___input-container\)\)/);
    assert.match(line, /:not\(:has\(\[contenteditable="true"\]\)\)/);
  }

  // 3. 覆盖 .webcast-chatroom 内部多层 :has(.webcast-chatroom___list) 中间包裹（后代选择器，排除输入框与列表本体）
  assert.ok(
    css.includes(
      "#RightBackgroundLayout .webcast-chatroom :has(.webcast-chatroom___list):not(.webcast-chatroom___input-container):not(.webcast-chatroom___list)"
    )
  );
  assert.ok(
    css.includes(
      "#chatroom .webcast-chatroom :has(.webcast-chatroom___list):not(.webcast-chatroom___input-container):not(.webcast-chatroom___list)"
    )
  );
  assert.doesNotMatch(css, /\.webcast-chatroom\s*>\s*:has\(\.webcast-chatroom___list\)/);

  // 4. 主列表选择器禁用脆弱的 :first-of-type，显式排除 [data-dyex-bottom-entry="1"] 与第二列表
  assert.doesNotMatch(css, /:first-of-type/);
  assert.ok(
    css.includes(
      '#RightBackgroundLayout .webcast-chatroom___list:not([data-dyex-bottom-entry="1"]):not(.webcast-chatroom___list ~ .webcast-chatroom___list)'
    )
  );
  assert.ok(
    css.includes(
      '#chatroom .webcast-chatroom___list:not([data-dyex-bottom-entry="1"]):not(.webcast-chatroom___list ~ .webcast-chatroom___list)'
    )
  );

  // 5. 必须保留原生 height: 100%（严禁 height: auto 导致 position: absolute 的 .webcast-chatroom 塌缩），并使用 flex: 1 1 0% / min-height: 0
  assert.match(css, /flex:\s*1 1 0%\s*!important/);
  assert.match(css, /min-height:\s*0\s*!important/);
  assert.match(css, /max-height:\s*none\s*!important/);
  assert.doesNotMatch(css, /height:\s*auto/i);
  assert.doesNotMatch(css, /flex:\s*1 1 auto/i);

  // 6. 严禁硬编码任何 Webpack 随机哈希类名（既检验实测类名，也校验全部 `.class` 令牌均为语义化命名）
  for (const observedHash of [
    "c9Poqbe4",
    "sDE_n_gz",
    "dmp0TnCf",
    "pZzS8QUV",
    "Y3jYZAlL",
    "XmdLH_WU",
    "uSRMlous",
    "i7snp7tt",
    "KH9DQgyz",
  ]) {
    assert.equal(css.includes(observedHash), false, `不应包含硬编码哈希类名 ${observedHash}`);
  }
  const allowedSemanticClasses = new Set([
    "webcast-chatroom",
    "webcast-chatroom___list",
    "webcast-chatroom___input-container",
    "webcast-chatroom___rank",
    "webcast-chatroom___top-banner",
  ]);
  const classMatches = css.match(/\.[A-Za-z_][A-Za-z0-9_-]*/g) || [];
  assert.ok(classMatches.length > 0);
  for (const token of classMatches) {
    const cls = token.slice(1);
    assert.equal(
      allowedSemanticClasses.has(cls),
      true,
      `发现非白名单/疑似哈希类名: .${cls}`
    );
  }

  // 7. 括号与花括号成对平衡
  const braces = countBraces(css);
  assert.equal(braces.open, braces.close);
  assert.equal((css.match(/\(/g) || []).length, (css.match(/\)/g) || []).length);
  assert.equal((css.match(/\[/g) || []).length, (css.match(/\]/g) || []).length);
});

test("ChatPurify 模块元数据与注册表声明校验", () => {
  const reg = createRegistry([chatPurifyModule]);
  const mod = reg.getModule("chat-purify");
  assert.ok(mod);
  assert.equal(mod.tab, "danmaku");
  assert.equal(mod.order, 28);
  assert.deepEqual(mod.routes, ["room"]);
  const schema = reg.getSettingsSchema();
  assert.equal(schema.chatStripBadges.default, false);
  assert.equal(schema.chatExpandHeight.default, false);
  assert.equal(schema.chatWidth.type, "number");
  assert.equal(schema.chatWidth.default, CHAT_WIDTH_DEFAULT);
  assert.equal(typeof schema.chatWidth.normalize, "function");
  assert.equal(schema.chatWidth.normalize(100), CHAT_WIDTH_MIN);
  assert.equal(schema.chatWidth.normalize(999), CHAT_WIDTH_MAX);
  assert.equal(schema.chatWidth.normalize(0), 0);
  assert.equal(schema.chatHideBottomEntryBar.default, false);
  assert.equal(schema.chatHideLikeShare.default, false);
  assert.equal(schema.chatHideScoreIntimacy.type, "boolean");
  assert.equal(schema.chatHideScoreIntimacy.default, false);
  assert.equal(schema.chatSafeHideMode.default, "collapse");

  // 面板渲染顺序校验：chatHideScoreIntimacy 紧跟在 chatHideLikeShare 下方
  const renderedKeys = [];
  const fakeContainer = {
    append(...rows) {
      renderedKeys.push(...rows.map((r) => r.key));
    },
  };
  mod.panel.render(fakeContainer, {
    ui: {
      createSwitchRow: (cfg) => cfg,
      createSelectRow: (cfg) => cfg,
    },
  });
  const likeIdx = renderedKeys.indexOf("chatHideLikeShare");
  const scoreIdx = renderedKeys.indexOf("chatHideScoreIntimacy");
  assert.ok(likeIdx >= 0);
  assert.equal(scoreIdx, likeIdx + 1);
});

test("Chat/Shield + ChatPurify: 零 cloneNode、虚拟列表节点复用双向切换、零行内 display 且共享 chatObserver 懒挂载", () => {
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

  let cloneCalls = 0;
  function makeChatItem(text) {
    const attrs = new Map();
    const el = {
      nodeType: 1,
      isConnected: true,
      style: {},
      textContent: text,
      childNodes: [{ nodeType: 3, nodeValue: text }],
      cloneNode() {
        cloneCalls += 1;
        throw new Error("Shield.js must NOT call item.cloneNode(true)");
      },
      matches: (s) => s === ".webcast-chatroom___item",
      closest: (s) => (s === ".webcast-chatroom___item" ? el : null),
      querySelector: () => null,
      querySelectorAll: () => [],
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
    };
    return el;
  }

  const row = makeChatItem("小明：刷屏广告");
  const listEl = {
    nodeType: 1,
    isConnected: true,
    querySelectorAll: (s) => (s === ".webcast-chatroom___item" ? [row] : []),
  };
  const rootEl = { nodeType: 1, dataset: {} };
  const fakeDoc = {
    head: { nodeType: 1 },
    documentElement: rootEl,
    querySelector: (s) => (s === ".webcast-chatroom___list" ? listEl : null),
    querySelectorAll(s) {
      if (s === ".webcast-chatroom___item") return [row];
      if (s === `[${HIDDEN_ATTR}]`) return row.hasAttribute(HIDDEN_ATTR) ? [row] : [];
      if (s === `[${SPAM_ATTR}]`) return row.hasAttribute(SPAM_ATTR) ? [row] : [];
      if (s === ".webcast-chatroom___list") return [listEl];
      return [];
    },
  };

  const appliedStyles = new Map();
  const fakeStyles = {
    applyStyle: (_h, id, css) => appliedStyles.set(id, css),
    removeStyle: (_h, id) => appliedStyles.delete(id),
  };

  const store = createStorage({ backend: createMemoryBackend() });
  const sharedObs = createChatObserver({
    doc: fakeDoc,
    MutationObserverCtor: FakeMO,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });

  const ac = new AbortController();
  const disposeShield = mountChatShield({
    doc: fakeDoc,
    storage: store,
    styles: fakeStyles,
    chatObserver: sharedObs,
    signal: ac.signal,
  });
  const disposePurify = mountChatPurify({
    doc: fakeDoc,
    storage: store,
    styles: fakeStyles,
    chatObserver: sharedObs,
    signal: ac.signal,
  });

  // 默认全部规则关闭时：0 个 MutationObserver 挂载
  assert.equal(sharedObs.getStats().observing, false);
  assert.equal(observers.length, 0);

  // 开启关键词屏蔽：只挂载 1 个共享 MutationObserver，无 cloneNode，无行内 style.display
  store.setSetting("shieldKeywords", "刷屏广告");
  assert.equal(sharedObs.getStats().observing, true);
  assert.equal(observers.length, 1);
  assert.equal(row.getAttribute(HIDDEN_ATTR), "1");
  assert.equal(row.style.display, undefined, "Shield 不得写行内 style.display");
  assert.equal(cloneCalls, 0);
  assert.ok(appliedStyles.get(SHIELD_STYLE_ID).includes(':root:not([data-dyex-safe-hide="visibility"])'));

  // 虚拟列表复用同一 DOM 节点承载正常消息：自动解除 data-dyex-hidden（零误杀！）
  row.textContent = "小红：主播真厉害";
  row.childNodes = [{ nodeType: 3, nodeValue: "小红：主播真厉害" }];
  observers[0].emit([{ type: "characterData", target: { nodeType: 3, parentElement: row } }]);
  assert.equal(row.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(cloneCalls, 0);

  // 再次复用同一 DOM 节点承载屏蔽消息：重新精准命中
  row.textContent = "坏人：刷屏广告";
  row.childNodes = [{ nodeType: 3, nodeValue: "坏人：刷屏广告" }];
  observers[0].emit([{ type: "characterData", target: { nodeType: 3, parentElement: row } }]);
  assert.equal(row.getAttribute(HIDDEN_ATTR), "1");

  // 切换 ChatPurify 占位模式：在 documentElement 写入 data-dyex-safe-hide="visibility"
  store.setSetting("chatSafeHideMode", "visibility");
  assert.equal(rootEl.dataset.dyexSafeHide, "visibility");

  // 校验 getItemText 遇到遗留 [data-dyex-btn] 时不走 cloneNode 且跳过按钮文本
  const btnNode = {
    nodeType: 1,
    matches: () => false,
    hasAttribute: (k) => k === "data-dyex-btn",
    childNodes: [{ nodeType: 3, nodeValue: "+1" }],
  };
  const itemWithLegacyBtn = {
    nodeType: 1,
    matches: () => true,
    querySelector: (s) => (s === "[data-dyex-btn]" ? btnNode : null),
    hasAttribute: () => false,
    childNodes: [{ nodeType: 3, nodeValue: "小明：测试正文" }, btnNode],
    cloneNode() {
      throw new Error("must not clone");
    },
  };
  assert.equal(getItemText(itemWithLegacyBtn), "小明：测试正文");

  // 卸载后彻底清理属性、样式与根标记
  disposeShield();
  disposePurify();
  sharedObs.destroy();
  assert.equal(row.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(appliedStyles.has(SHIELD_STYLE_ID), false);
  assert.equal(rootEl.dataset.dyexSafeHide, undefined);
  assert.equal(SAFE_HIDE_ROOT_ATTR, "data-dyex-safe-hide");
});

test("Issue #3 Bug 1: Chat/Shield 屏蔽全部进场文案、高光 VIP 横幅 CSS 动态开关、零误伤与虚拟列表复用", () => {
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

  function makeRow(text, { isRoomMsg = false, hasEmojiContent = false } = {}) {
    const attrs = new Map();
    const state = { text, isRoomMsg, hasEmojiContent };
    const el = {
      nodeType: 1,
      isConnected: true,
      style: {},
      get textContent() {
        return state.text;
      },
      set textContent(v) {
        state.text = v;
        state.childText = v;
      },
      childNodes: [{ nodeType: 3, nodeValue: text }],
      matches: (s) =>
        s === ".webcast-chatroom___item" ||
        (s === ".webcast-chatroom__room-message" && state.isRoomMsg),
      closest: (s) => (s === ".webcast-chatroom___item" ? el : null),
      querySelector(s) {
        if (s === ".webcast-chatroom__room-message") return state.isRoomMsg ? { nodeType: 1 } : null;
        if (s === CONTENT_EMOJI_SEL) return state.hasEmojiContent ? { nodeType: 1 } : null;
        return null;
      },
      querySelectorAll: () => [],
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
      setState(next) {
        Object.assign(state, next);
        if ("text" in next) {
          el.childNodes = [{ nodeType: 3, nodeValue: next.text }];
        }
      },
    };
    return el;
  }

  const rows = [
    makeRow("44 言覃三金 加入了直播间"),
    makeRow("凌晨， 加入了直播间"),
    makeRow("张三 进入了直播间"),
    makeRow("李四 踏着七彩祥云来了"),
    makeRow("发发 来了"),
    makeRow("\u200b王五 加入了直播间\u200e"),
    makeRow("小明：他来了"),
    makeRow("小明：我刚加入了直播间"),
    makeRow("Black、：这把赢了", { hasEmojiContent: true }),
    makeRow("欢迎来到直播间！", { isRoomMsg: true }),
  ];
  const recycledRow = makeRow("应龙随缘二创 来了");
  const list0 = {
    nodeType: 1,
    isConnected: true,
    querySelectorAll: (s) => (s === ".webcast-chatroom___item" ? rows : []),
  };
  const allRows = [...rows, recycledRow];
  const fakeDoc = {
    head: { nodeType: 1 },
    documentElement: { nodeType: 1, dataset: {} },
    querySelector: (s) => (s === ".webcast-chatroom___list" ? list0 : null),
    querySelectorAll(s) {
      if (s === ".webcast-chatroom___item") return allRows;
      if (s === `[${HIDDEN_ATTR}]`) return allRows.filter((r) => r.hasAttribute(HIDDEN_ATTR));
      return [];
    },
  };

  const appliedStyles = new Map();
  const fakeStyles = {
    applyStyle: (_h, id, css) => appliedStyles.set(id, css),
    removeStyle: (_h, id) => appliedStyles.delete(id),
  };

  const store = createStorage({ backend: createMemoryBackend() });
  const sharedObs = createChatObserver({
    doc: fakeDoc,
    MutationObserverCtor: FakeMO,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });

  const dispose = mountChatShield({
    doc: fakeDoc,
    storage: store,
    styles: fakeStyles,
    chatObserver: sharedObs,
  });

  // 开启 shieldEnter：全部进场变体被标记，且扫描 doc 覆盖第二条 list 中已挂载的进场条目（仅 1 个 MO）
  store.setSetting("shieldEnter", true);
  assert.equal(observers.length, 1);
  for (let i = 0; i <= 5; i += 1) {
    assert.equal(rows[i].getAttribute(HIDDEN_ATTR), "1", `进场行 #${i} 应被隐藏: ${rows[i].textContent}`);
    assert.equal(rows[i].style.display, undefined, "不得写入行内 style.display");
  }
  assert.equal(recycledRow.getAttribute(HIDDEN_ATTR), "1", "应覆盖第二条 list 已挂载的进场条目");
  for (let i = 6; i < rows.length; i += 1) {
    assert.equal(rows[i].hasAttribute(HIDDEN_ATTR), false, `正常行 #${i} 不应误隐藏: ${rows[i].textContent}`);
  }

  // 验证 VIP 横幅 CSS 注入、结构守卫与括号平衡（零哈希类名）
  const cssWithEnter = appliedStyles.get(SHIELD_STYLE_ID);
  assert.ok(cssWithEnter.includes(SHIELD_HIDE_CSS));
  assert.ok(cssWithEnter.includes(SHIELD_ENTER_BANNER_CSS));
  assert.match(SHIELD_ENTER_BANNER_CSS, /enter_honor_level/);
  assert.match(SHIELD_ENTER_BANNER_CSS, /webcast\/enter_/);
  assert.match(SHIELD_ENTER_BANNER_CSS, /:not\(:has\(\[data-e2e="live-room-audience"\]\)\)/);
  assert.match(SHIELD_ENTER_BANNER_CSS, /:not\(\.webcast-chatroom \*\)/);
  assert.equal(SHIELD_ENTER_BANNER_CSS.includes("LyAdeVIF"), false);
  assert.equal(SHIELD_ENTER_BANNER_CSS.includes("_2hlP5RT"), false);
  assert.equal(SHIELD_ENTER_BANNER_CSS.includes("MKbECvut"), false);
  const bannerBraces = countBraces(SHIELD_ENTER_BANNER_CSS);
  assert.equal(bannerBraces.open, bannerBraces.close);
  assert.equal(
    (SHIELD_ENTER_BANNER_CSS.match(/\(/g) || []).length,
    (SHIELD_ENTER_BANNER_CSS.match(/\)/g) || []).length
  );

  // 虚拟列表节点复用：原进场节点改为正常聊天（含/不含 emoji 容器）后自动解除隐藏
  recycledRow.setState({ text: "路人甲：刚才来了个大佬", hasEmojiContent: true });
  observers[0].emit([{ type: "characterData", target: { nodeType: 3, parentElement: recycledRow } }]);
  assert.equal(recycledRow.hasAttribute(HIDDEN_ATTR), false);

  // 即使没有 text 变化但 DOM 从非正文变成含正文容器，也应因缓存签名含 hasChatContentNode 而解除隐藏
  recycledRow.setState({ text: "无冒号进场样式来了", hasEmojiContent: false });
  observers[0].emit([{ type: "childList", target: recycledRow, addedNodes: [] }]);
  assert.equal(recycledRow.getAttribute(HIDDEN_ATTR), "1");
  recycledRow.setState({ text: "无冒号进场样式来了", hasEmojiContent: true });
  observers[0].emit([{ type: "childList", target: recycledRow, addedNodes: [] }]);
  assert.equal(recycledRow.hasAttribute(HIDDEN_ATTR), false);

  // 关闭 shieldEnter 但保留 shieldKeywords：应移除 VIP 横幅 CSS 且保留基础屏蔽 CSS，并恢复进场行
  store.setSetting("shieldKeywords", "刷屏广告");
  store.setSetting("shieldEnter", false);
  const cssWithoutEnter = appliedStyles.get(SHIELD_STYLE_ID);
  assert.ok(cssWithoutEnter.includes(SHIELD_HIDE_CSS));
  assert.equal(cssWithoutEnter.includes("enter_honor_level"), false);
  assert.equal(rows[0].hasAttribute(HIDDEN_ATTR), false);

  dispose();
  sharedObs.destroy();
  assert.equal(appliedStyles.has(SHIELD_STYLE_ID), false);
});

test("Issue #3 Bug 1 Round 2: Shield 动态屏蔽 list #1 进场飘条、默认订阅者不重复收到事件、且不污染 list #0 重复弹幕窗口", () => {
  const observers = [];
  class FakeMO {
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
    emit(records) {
      if (!this.disconnected) this.cb(records);
    }
  }

  let intervalCb = null;
  const list0 = {
    nodeType: 1,
    id: "list0",
    isConnected: true,
    querySelectorAll: () => [],
  };
  const list1 = {
    nodeType: 1,
    id: "list1",
    isConnected: true,
    querySelectorAll: () => [],
  };
  let lists = [list0];

  function makeRow(text, ownerList, { hasEmojiContent = false } = {}) {
    const attrs = new Map();
    const el = {
      nodeType: 1,
      isConnected: true,
      style: {},
      textContent: text,
      childNodes: [{ nodeType: 3, nodeValue: text }],
      matches: (s) => s === ".webcast-chatroom___item",
      closest(s) {
        if (s === ".webcast-chatroom___item") return el;
        if (s === ".webcast-chatroom___list") return ownerList;
        return null;
      },
      querySelector: (s) => (s === CONTENT_EMOJI_SEL && hasEmojiContent ? { nodeType: 1 } : null),
      querySelectorAll: () => [],
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => attrs.delete(k),
    };
    return el;
  }

  const fakeDoc = {
    head: { nodeType: 1 },
    documentElement: { nodeType: 1, dataset: {} },
    querySelector: (s) => (s === ".webcast-chatroom___list" ? lists[0] || null : null),
    querySelectorAll(s) {
      if (s === ".webcast-chatroom___list") return lists;
      return [];
    },
  };

  const appliedStyles = new Map();
  const fakeStyles = {
    applyStyle: (_h, id, css) => appliedStyles.set(id, css),
    removeStyle: (_h, id) => appliedStyles.delete(id),
  };
  const store = createStorage({ backend: createMemoryBackend() });
  const sharedObs = createChatObserver({
    doc: fakeDoc,
    MutationObserverCtor: FakeMO,
    setIntervalFn: (fn) => {
      intervalCb = fn;
      return 9;
    },
    clearIntervalFn: () => {
      intervalCb = null;
    },
  });

  const defaultSubEvents = [];
  const unsubDefault = sharedObs.subscribe({
    id: "other-module",
    isActive: () => true,
    onItems: (items, src) => defaultSubEvents.push({ src: src?.id, count: items.size }),
  });

  const dispose = mountChatShield({
    doc: fakeDoc,
    storage: store,
    styles: fakeStyles,
    chatObserver: sharedObs,
  });

  // 同时开启 shieldEnter 与 shieldRepeat，并让 list #1 晚挂载
  store.setSetting("shieldEnter", true);
  store.setSetting("shieldRepeat", true);
  lists = [list0, list1];
  intervalCb();
  assert.equal(sharedObs.getStats().secondaryObserverCount, 1);

  const list1Mo = observers.find((o) => o.target === list1);
  const list0Mo = observers.find((o) => o.target === list0);
  assert.ok(list1Mo && list0Mo);

  // 1. list #1 动态推入进场飘条「星云 来了」：必须隐藏，且默认订阅者零重复事件
  const secEnter = makeRow("星云 来了", list1);
  list1Mo.emit([{ type: "childList", target: list1, addedNodes: [secEnter] }]);
  assert.equal(secEnter.getAttribute(HIDDEN_ATTR), "1");
  assert.equal(secEnter.style.display, undefined);
  assert.deepEqual(defaultSubEvents, []);

  // 2. list #1 动态推入普通聊天预览「小明：主播真帅」：不触发 shieldRepeat，也不得污染 list #0 的 10s 重复窗口
  const secChatPreview = makeRow("小明：主播真帅", list1, { hasEmojiContent: true });
  const primChat = makeRow("小明：主播真帅", list0, { hasEmojiContent: true });
  list1Mo.emit([{ type: "childList", target: list1, addedNodes: [secChatPreview] }]);
  list0Mo.emit([{ type: "childList", target: list0, addedNodes: [primChat] }]);
  assert.equal(secChatPreview.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(primChat.hasAttribute(HIDDEN_ATTR), false, "list #1 预览不得污染 list #0 重复弹幕窗口");
  assert.equal(defaultSubEvents.length, 1);
  assert.equal(defaultSubEvents[0].src, "list0");

  // 3. list #1 中点赞流水在仅开启 shieldEnter 时不被误隐藏
  const secLike = makeRow("绪：为主播点赞了", list1);
  list1Mo.emit([{ type: "childList", target: list1, addedNodes: [secLike] }]);
  assert.equal(secLike.hasAttribute(HIDDEN_ATTR), false);

  // 4. 关闭 shieldEnter / shieldRepeat 后：次级 observer 立即断开且隐藏标记清理
  fakeDoc.querySelectorAll = (s) => {
    if (s === ".webcast-chatroom___list") return lists;
    if (s === `[${HIDDEN_ATTR}]`) return [secEnter];
    return [];
  };
  store.setSetting("shieldEnter", false);
  store.setSetting("shieldRepeat", false);
  assert.equal(list1Mo.disconnected, true);
  assert.equal(sharedObs.getStats().secondaryObserverCount, 0);
  assert.equal(secEnter.hasAttribute(HIDDEN_ATTR), false);

  dispose();
  unsubDefault();
  sharedObs.destroy();
});

test("DisableCloseJump: 不监听 characterData、排除弹幕/礼物子树、仅扫描新增子树", () => {
  const obsConfigs = [];
  class FakeMO {
    constructor(cb) {
      this.cb = cb;
      this.disconnected = false;
    }
    observe(target, opts) {
      obsConfigs.push({ target, opts, mo: this });
    }
    disconnect() {
      this.disconnected = true;
    }
  }

  let treeWalkerCalls = 0;
  const bodyEl = {
    nodeType: 1,
    tagName: "BODY",
    id: "",
    isConnected: true,
    textContent: "",
    querySelectorAll: () => [],
    closest: () => null,
  };
  const fakeDoc = {
    body: bodyEl,
    documentElement: bodyEl,
    createTreeWalker() {
      treeWalkerCalls += 1;
      return { nextNode: () => null };
    },
  };

  const dmLayerNode = {
    nodeType: 1,
    tagName: "DIV",
    id: "dyex-dm-layer",
    isConnected: true,
    closest: (s) => (s.includes("#dyex-dm-layer") ? dmLayerNode : null),
  };
  const giftTrayNode = {
    nodeType: 1,
    tagName: "DIV",
    id: "GiftTrayLayout",
    isConnected: true,
    closest: () => null,
  };
  assert.equal(isExcludedSubtree(dmLayerNode), true);
  assert.equal(isExcludedSubtree(giftTrayNode), true);

  const ac = new AbortController();
  const cleanups = [];
  mountDisableCloseJump({
    doc: fakeDoc,
    MutationObserverCtor: FakeMO,
    signal: ac.signal,
    getSettings: () => ({ disableCloseJump: true }),
    onSettingChange: () => () => {},
    onCleanup: (fn) => cleanups.push(fn),
  });

  assert.equal(obsConfigs.length, 1);
  assert.equal(obsConfigs[0].opts.childList, true);
  assert.equal(obsConfigs[0].opts.subtree, true);
  assert.equal(obsConfigs[0].opts.characterData, undefined, "不得在 document.body 开启 characterData");

  // 弹幕层节点变动必须被过滤，不触发任何 TreeWalker 扫描
  obsConfigs[0].mo.cb([{ type: "childList", target: dmLayerNode, addedNodes: [dmLayerNode] }]);
  assert.equal(treeWalkerCalls, 0);

  ac.abort();
  cleanups.forEach((fn) => fn());
  assert.equal(obsConfigs[0].mo.disconnected, true);
});

/* ==================== 7. Chat/Shield shieldRepeat 虚拟列表与防误杀清屏回归 ==================== */

function createShieldRepeatHarness({ initialSettings = { shieldRepeat: true } } = {}) {
  const observers = [];
  class FakeMO {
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
    emit(records) {
      if (!this.disconnected) this.cb(records);
    }
  }

  let now = 1000;
  let intervalCb = null;

  function makeEmojiContentNode(children) {
    return {
      nodeType: 1,
      tagName: "SPAN",
      childNodes: children,
      hasAttribute: () => false,
    };
  }

  function makeImgNode(alt) {
    return {
      nodeType: 1,
      tagName: "IMG",
      childNodes: [],
      hasAttribute: () => false,
      getAttribute: (k) => (k === "alt" ? alt : null),
    };
  }

  function makeRow(
    text,
    {
      ownerList = null,
      hasEmojiContent = false,
      emojiAlts = null,
      contentText = null,
      levelSrc = "",
      msgId = "",
      isConnected = true,
    } = {}
  ) {
    const attrs = new Map();
    if (msgId) attrs.set("data-msg-id", msgId);
    const state = {
      text,
      ownerList,
      hasEmojiContent,
      emojiAlts,
      contentText,
      levelSrc,
      isConnected,
    };

    const buildContentNode = () => {
      if (!state.hasEmojiContent && !state.emojiAlts && state.contentText === null) return null;
      if (state.emojiAlts || state.contentText !== null) {
        const kids = [];
        if (state.contentText) kids.push({ nodeType: 3, nodeValue: state.contentText });
        if (Array.isArray(state.emojiAlts)) {
          state.emojiAlts.forEach((alt) => kids.push(makeImgNode(alt)));
        }
        return makeEmojiContentNode(kids);
      }
      // 模拟单测空桩
      return { nodeType: 1 };
    };

    const el = {
      nodeType: 1,
      style: {},
      get isConnected() {
        return state.isConnected;
      },
      set isConnected(v) {
        state.isConnected = !!v;
      },
      get textContent() {
        return state.text;
      },
      set textContent(v) {
        state.text = v;
        el.childNodes = [{ nodeType: 3, nodeValue: v }];
      },
      childNodes: [{ nodeType: 3, nodeValue: text }],
      matches: (s) => s === ".webcast-chatroom___item",
      closest(s) {
        if (s === ".webcast-chatroom___item") return el;
        if (s === ".webcast-chatroom___list") return state.ownerList;
        return null;
      },
      querySelector(s) {
        if (s === CONTENT_EMOJI_SEL) return buildContentNode();
        if (s === 'img[src*="user_grade_level"]' && state.levelSrc) {
          return {
            nodeType: 1,
            getAttribute: (k) => (k === "src" ? state.levelSrc : null),
          };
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
        if ("text" in next) {
          el.childNodes = [{ nodeType: 3, nodeValue: next.text }];
        }
        if ("msgId" in next) {
          if (next.msgId) attrs.set("data-msg-id", next.msgId);
          else attrs.delete("data-msg-id");
        }
      },
    };
    return el;
  }

  let primaryRows = [];
  let listEl = {
    nodeType: 1,
    id: "list-primary-1",
    isConnected: true,
    querySelectorAll: (s) => (s === ".webcast-chatroom___item" ? primaryRows : []),
  };

  const fakeDoc = {
    head: { nodeType: 1 },
    documentElement: { nodeType: 1, dataset: {} },
    querySelector: (s) => (s === ".webcast-chatroom___list" ? listEl : null),
    querySelectorAll(s) {
      if (s === ".webcast-chatroom___list") return listEl ? [listEl] : [];
      if (s === ".webcast-chatroom___item") return primaryRows;
      if (s === `[${HIDDEN_ATTR}]`) return primaryRows.filter((r) => r.hasAttribute(HIDDEN_ATTR));
      return [];
    },
  };

  const appliedStyles = new Map();
  const fakeStyles = {
    applyStyle: (_h, id, css) => appliedStyles.set(id, css),
    removeStyle: (_h, id) => appliedStyles.delete(id),
  };

  const store = createStorage({ backend: createMemoryBackend() });
  for (const [k, v] of Object.entries(initialSettings)) {
    store.setSetting(k, v);
  }

  const sharedObs = createChatObserver({
    doc: fakeDoc,
    MutationObserverCtor: FakeMO,
    setIntervalFn: (fn) => {
      intervalCb = fn;
      return 1;
    },
    clearIntervalFn: () => {
      intervalCb = null;
    },
  });

  const dispose = mountChatShield({
    doc: fakeDoc,
    storage: store,
    styles: fakeStyles,
    chatObserver: sharedObs,
    getNow: () => now,
  });

  return {
    observers,
    store,
    sharedObs,
    makeRow: (text, opts = {}) => makeRow(text, { ownerList: listEl, ...opts }),
    getPrimaryMO: () => observers.find((o) => o.target === listEl && !o.disconnected),
    setRows(rows) {
      primaryRows = rows;
    },
    getRows: () => primaryRows,
    replaceList(nextList, nextRows) {
      listEl.isConnected = false;
      primaryRows.forEach((r) => {
        r.isConnected = false;
      });
      listEl = nextList;
      primaryRows = nextRows;
      nextList.querySelectorAll = (s) => (s === ".webcast-chatroom___item" ? primaryRows : []);
    },
    tickPoll() {
      intervalCb?.();
    },
    advanceNow(ms) {
      now += ms;
    },
    cleanup() {
      dispose();
      sharedObs.destroy();
    },
  };
}

test("shieldRepeat 回归 1：虚拟列表槽位复用平移（M1..M5 -> M2..M6）0 误杀清屏，真重复仅拦新条", () => {
  const h = createShieldRepeatHarness();
  const slots = [
    h.makeRow("用户1：消息1"),
    h.makeRow("用户2：消息2"),
    h.makeRow("用户3：消息3"),
    h.makeRow("用户4：消息4"),
    h.makeRow("用户5：消息5"),
  ];
  h.setRows(slots);
  const mo = h.getPrimaryMO();
  mo.emit([{ type: "childList", target: h.getPrimaryMO().target, addedNodes: slots }]);
  slots.forEach((el, idx) => {
    assert.equal(el.hasAttribute(HIDDEN_ATTR), false, `初始槽位 #${idx} 不应隐藏`);
  });

  // 10s 内槽位原地平移：M1..M5 -> M2..M6（全部不重复）
  h.advanceNow(1000);
  const shifted1 = ["用户2：消息2", "用户3：消息3", "用户4：消息4", "用户5：消息5", "用户6：消息6"];
  slots.forEach((el, i) => el.setState({ text: shifted1[i] }));
  mo.emit(
    slots.map((el) => ({ type: "characterData", target: { nodeType: 3, parentElement: el } }))
  );
  slots.forEach((el, idx) => {
    assert.equal(el.hasAttribute(HIDDEN_ATTR), false, `平移后不重复槽位 #${idx} (${el.textContent}) 严禁误杀`);
  });

  // 再次平移且新来的 M7 与 M5 正文相同：M3..M6 全部保持可见，仅隐藏最后一个重复槽位 M7
  h.advanceNow(1000);
  const shifted2 = ["用户3：消息3", "用户4：消息4", "用户5：消息5", "用户6：消息6", "用户7：消息5"];
  slots.forEach((el, i) => el.setState({ text: shifted2[i] }));
  mo.emit(
    slots.map((el) => ({ type: "childList", target: el, addedNodes: [] }))
  );
  for (let i = 0; i < 4; i += 1) {
    assert.equal(slots[i].hasAttribute(HIDDEN_ATTR), false, `已有消息槽位 #${i} 不应隐藏`);
  }
  assert.equal(slots[4].getAttribute(HIDDEN_ATTR), "1", "仅新增重复正文消息 M7 应被隐藏");

  h.cleanup();
});

test("shieldRepeat 回归 2：放行条 + 拦截条同时平移且乱序派发（[el0,el1,el2] 与 [el1,el0,el2]）均精确保持", () => {
  for (const order of [
    [0, 1, 2],
    [1, 0, 2],
  ]) {
    const h = createShieldRepeatHarness();
    const el0 = h.makeRow("赵一：a");
    const el1 = h.makeRow("张三：666");
    const el2 = h.makeRow("李四：666");
    const slots = [el0, el1, el2];
    h.setRows(slots);

    const mo = h.getPrimaryMO();
    mo.emit([{ type: "childList", target: mo.target, addedNodes: slots }]);
    assert.equal(el0.hasAttribute(HIDDEN_ATTR), false);
    assert.equal(el1.hasAttribute(HIDDEN_ATTR), false);
    assert.equal(el2.getAttribute(HIDDEN_ATTR), "1");

    // 同步平移槽位：el0=张三：666, el1=李四：666, el2=王五：hi
    h.advanceNow(500);
    el0.setState({ text: "张三：666" });
    el1.setState({ text: "李四：666" });
    el2.setState({ text: "王五：hi" });

    mo.emit(
      order.map((idx) => ({
        type: "characterData",
        target: { nodeType: 3, parentElement: slots[idx] },
      }))
    );

    assert.equal(el0.hasAttribute(HIDDEN_ATTR), false, `顺序 ${order.join(",")}: 张三：666 必须可见`);
    assert.equal(el1.getAttribute(HIDDEN_ATTR), "1", `顺序 ${order.join(",")}: 李四：666 必须保持隐藏`);
    assert.equal(el2.hasAttribute(HIDDEN_ATTR), false, `顺序 ${order.join(",")}: 王五：hi 必须可见`);
    h.cleanup();
  }
});

test("shieldRepeat 回归 3：虚拟列表卸载重挂载与 onListChange 容器重建 10s 内 0 误杀清屏", () => {
  const h = createShieldRepeatHarness();
  const old0 = h.makeRow("张三：666");
  const old1 = h.makeRow("李四：666");
  const old2 = h.makeRow("王五：hi");
  h.setRows([old0, old1, old2]);
  const mo1 = h.getPrimaryMO();
  mo1.emit([{ type: "childList", target: mo1.target, addedNodes: [old0, old1, old2] }]);
  assert.equal(old0.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(old1.getAttribute(HIDDEN_ATTR), "1");
  assert.equal(old2.hasAttribute(HIDDEN_ATTR), false);

  // 场景 A：同一 list 内节点卸载断开（isConnected=false）后重新挂载新 DOM 承载原消息
  h.advanceNow(1000);
  old0.isConnected = false;
  old1.isConnected = false;
  old2.isConnected = false;
  const remount0 = h.makeRow("张三：666");
  const remount1 = h.makeRow("李四：666");
  const remount2 = h.makeRow("王五：hi");
  h.setRows([remount0, remount1, remount2]);
  mo1.emit([{ type: "childList", target: mo1.target, addedNodes: [remount0, remount1, remount2] }]);
  assert.equal(remount0.hasAttribute(HIDDEN_ATTR), false, "重挂载后原放行消息张三：666 不应误杀");
  assert.equal(remount1.getAttribute(HIDDEN_ATTR), "1", "重挂载后原重复消息李四：666 仍应隐藏");
  assert.equal(remount2.hasAttribute(HIDDEN_ATTR), false, "重挂载后原放行消息王五：hi 不应误杀");

  // 场景 B：onListChange 列表容器整体重建（新 list + 全新 DOM 节点）
  h.advanceNow(1000);
  const newList = { nodeType: 1, id: "list-primary-2", isConnected: true };
  const rebuilt0 = h.makeRow("张三：666", { ownerList: newList });
  const rebuilt1 = h.makeRow("李四：666", { ownerList: newList });
  const rebuilt2 = h.makeRow("王五：hi", { ownerList: newList });
  h.replaceList(newList, [rebuilt0, rebuilt1, rebuilt2]);
  h.tickPoll();

  assert.equal(rebuilt0.hasAttribute(HIDDEN_ATTR), false, "onListChange 重建后张三：666 不应误杀");
  assert.equal(rebuilt1.getAttribute(HIDDEN_ATTR), "1", "onListChange 重建后李四：666 仍应隐藏");
  assert.equal(rebuilt2.hasAttribute(HIDDEN_ATTR), false, "onListChange 重建后王五：hi 不应误杀");
  h.cleanup();
});

test("shieldRepeat 回归 4：单节点非正文变化（levelSrc、hasChatContentNode、前缀粉丝牌、昵称补全）不自杀", () => {
  const h = createShieldRepeatHarness({
    initialSettings: { shieldRepeat: true, shieldLevelBelow: 5 },
  });
  const row = h.makeRow("张三：666", { hasEmojiContent: false, levelSrc: "" });
  const progRow = h.makeRow("777", { hasEmojiContent: false });
  h.setRows([row, progRow]);
  const mo = h.getPrimaryMO();
  mo.emit([{ type: "childList", target: mo.target, addedNodes: [row, progRow] }]);
  assert.equal(row.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(progRow.hasAttribute(HIDDEN_ATTR), false);

  // 1. 等级图标晚加载
  h.advanceNow(200);
  row.setState({
    levelSrc: "https://p11.douyinpic.com/img/webcast/new_user_grade_level_v1_12.png",
  });
  mo.emit([{ type: "childList", target: row, addedNodes: [] }]);
  assert.equal(row.hasAttribute(HIDDEN_ATTR), false, "levelSrc 更新不应自我判重");

  // 2. hasChatContentNode 从 false -> true
  h.advanceNow(200);
  row.setState({ hasEmojiContent: true });
  mo.emit([{ type: "childList", target: row, addedNodes: [] }]);
  assert.equal(row.hasAttribute(HIDDEN_ATTR), false, "hasChatContentNode 变化不应自我判重");

  // 3. 前缀粉丝牌文字晚加载（张三：666 -> 铁粉 张三：666）
  h.advanceNow(200);
  row.setState({ text: "铁粉 张三：666" });
  mo.emit([{ type: "characterData", target: { nodeType: 3, parentElement: row } }]);
  assert.equal(row.hasAttribute(HIDDEN_ATTR), false, "前缀新增粉丝牌文字不应自我判重");

  // 4. 无昵称正文补全为「用户名：正文」（777 -> 王五：777）
  h.advanceNow(200);
  progRow.setState({ text: "王五：777", hasEmojiContent: true });
  mo.emit([{ type: "characterData", target: { nodeType: 3, parentElement: progRow } }]);
  assert.equal(progRow.hasAttribute(HIDDEN_ATTR), false, "昵称补全不应自我判重");

  h.cleanup();
});

test("shieldRepeat 回归 5：rescanAll() 切换其他规则不清屏，关闭再开启 shieldRepeat 正确重置状态", () => {
  const h = createShieldRepeatHarness({ initialSettings: { shieldRepeat: true } });
  const r1 = h.makeRow("张三：666");
  const r2 = h.makeRow("李四：666");
  const r3 = h.makeRow("王五：正常聊天");
  const rEnter = h.makeRow("赵六 来了");
  const rAd = h.makeRow("坏人：刷屏广告");
  h.setRows([r1, r2, r3, rEnter, rAd]);
  const mo = h.getPrimaryMO();
  mo.emit([{ type: "childList", target: mo.target, addedNodes: [r1, r2, r3, rEnter, rAd] }]);

  assert.equal(r1.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(r2.getAttribute(HIDDEN_ATTR), "1");
  assert.equal(r3.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(rEnter.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(rAd.hasAttribute(HIDDEN_ATTR), false);

  // 10s 内切换 shieldEnter 与 shieldKeywords 触发 rescanAll()：已有正常弹幕绝不清屏
  h.advanceNow(1000);
  h.store.setSetting("shieldEnter", true);
  h.store.setSetting("shieldKeywords", "刷屏广告");
  assert.equal(r1.hasAttribute(HIDDEN_ATTR), false, "rescanAll 不得误杀 r1");
  assert.equal(r2.getAttribute(HIDDEN_ATTR), "1", "rescanAll 应维持 r2 原有重复隐藏状态");
  assert.equal(r3.hasAttribute(HIDDEN_ATTR), false, "rescanAll 不得误杀 r3");
  assert.equal(rEnter.getAttribute(HIDDEN_ATTR), "1", "shieldEnter 生效隐藏进场条");
  assert.equal(rAd.getAttribute(HIDDEN_ATTR), "1", "shieldKeywords 生效隐藏广告条");

  // 关闭 shieldRepeat：重复状态重置，r2 立即恢复可见，其他规则保持生效
  h.advanceNow(500);
  h.store.setSetting("shieldRepeat", false);
  assert.equal(r1.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(r2.hasAttribute(HIDDEN_ATTR), false, "关闭 shieldRepeat 后 r2 应恢复可见");
  assert.equal(r3.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(rEnter.getAttribute(HIDDEN_ATTR), "1");

  // 再次开启 shieldRepeat：以干净状态重扫，r1 放行、r2 精准拦截、r3 放行
  h.advanceNow(500);
  h.store.setSetting("shieldRepeat", true);
  assert.equal(r1.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(r2.getAttribute(HIDDEN_ATTR), "1");
  assert.equal(r3.hasAttribute(HIDDEN_ATTR), false);
  h.cleanup();
});

test("shieldRepeat 回归 6：同用户 10s 内真连发两条同时存在于 DOM 时放行第 1 条、隐藏第 2 条，过期后放行", () => {
  const h = createShieldRepeatHarness();
  const first = h.makeRow("张三：666");
  const second = h.makeRow("张三：666");
  h.setRows([first, second]);
  const mo = h.getPrimaryMO();

  mo.emit([{ type: "childList", target: mo.target, addedNodes: [first] }]);
  h.advanceNow(500);
  mo.emit([{ type: "childList", target: mo.target, addedNodes: [second] }]);

  assert.equal(first.hasAttribute(HIDDEN_ATTR), false, "同用户连发第 1 条应可见");
  assert.equal(second.getAttribute(HIDDEN_ATTR), "1", "同用户 10s 内并发连发第 2 条应被隐藏");

  // 超过 10s 后同用户再次发送应放行
  h.advanceNow(10500);
  const third = h.makeRow("张三：666");
  h.setRows([first, second, third]);
  mo.emit([{ type: "childList", target: mo.target, addedNodes: [third] }]);
  assert.equal(third.hasAttribute(HIDDEN_ATTR), false, "超过 10s 窗口后应放行");
  h.cleanup();
});

test("shieldRepeat 回归 7：空文本、仅用户名冒号与不同纯表情包 <img alt> 互不误杀，重复表情包精准拦截", () => {
  const h = createShieldRepeatHarness();
  const emptyA = h.makeRow("");
  const emptyB = h.makeRow("   ");
  const colonA = h.makeRow("张三：");
  const colonB = h.makeRow("张三：");
  const emojiThumbA = h.makeRow("张三：", { hasEmojiContent: true, emojiAlts: ["[赞]"] });
  const emojiDogA = h.makeRow("张三：", { hasEmojiContent: true, emojiAlts: ["[狗头]"] });
  const emojiThumbB = h.makeRow("李四：", { hasEmojiContent: true, emojiAlts: ["[赞]"] });
  const emojiThumbA2 = h.makeRow("张三：", { hasEmojiContent: true, emojiAlts: ["[赞]"] });

  assert.equal(getRepeatContent(colonA, "张三："), "");
  assert.equal(getRepeatContent(emojiThumbA, "张三："), "[赞]");
  assert.equal(getRepeatContent(emojiDogA, "张三："), "[狗头]");

  const rows = [emptyA, emptyB, colonA, colonB, emojiThumbA, emojiDogA, emojiThumbB, emojiThumbA2];
  h.setRows(rows);
  const mo = h.getPrimaryMO();
  mo.emit([{ type: "childList", target: mo.target, addedNodes: rows }]);

  assert.equal(emptyA.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(emptyB.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(colonA.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(colonB.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(emojiThumbA.hasAttribute(HIDDEN_ATTR), false, "首次 [赞] 应可见");
  assert.equal(emojiDogA.hasAttribute(HIDDEN_ATTR), false, "不同表情 [狗头] 绝不误杀");
  assert.equal(emojiThumbB.getAttribute(HIDDEN_ATTR), "1", "不同用户 10s 内重复 [赞] 应拦截");
  assert.equal(emojiThumbA2.getAttribute(HIDDEN_ATTR), "1", "同用户并发重复 [赞] 应拦截");

  // 槽位从被隐藏的 [赞] 复用为不同纯表情 [火箭] 时（rawText 仍为「李四：」），缓存签名必须感知并解除隐藏
  h.advanceNow(200);
  emojiThumbB.setState({ emojiAlts: ["[火箭]"] });
  mo.emit([{ type: "childList", target: emojiThumbB, addedNodes: [] }]);
  assert.equal(emojiThumbB.hasAttribute(HIDDEN_ATTR), false, "表情槽位复用为 [火箭] 后应解除隐藏");

  h.cleanup();
});

test("shieldRepeat 联动：仅开启 shieldRepeat 时不挂次级 list #1 观察者，开启 shieldEnter 后动态按需挂载与卸载", () => {
  const observers = [];
  class FakeMO {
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
  }

  const list0 = { nodeType: 1, id: "list0", isConnected: true, querySelectorAll: () => [] };
  const list1 = { nodeType: 1, id: "list1", isConnected: true, querySelectorAll: () => [] };
  const fakeDoc = {
    head: { nodeType: 1 },
    documentElement: { nodeType: 1, dataset: {} },
    querySelector: (s) => (s === ".webcast-chatroom___list" ? list0 : null),
    querySelectorAll: (s) => (s === ".webcast-chatroom___list" ? [list0, list1] : []),
  };
  const fakeStyles = { applyStyle: () => {}, removeStyle: () => {} };
  const store = createStorage({ backend: createMemoryBackend() });
  const sharedObs = createChatObserver({
    doc: fakeDoc,
    MutationObserverCtor: FakeMO,
    setIntervalFn: () => 1,
    clearIntervalFn: () => {},
  });

  const dispose = mountChatShield({
    doc: fakeDoc,
    storage: store,
    styles: fakeStyles,
    chatObserver: sharedObs,
  });

  store.setSetting("shieldRepeat", true);
  assert.equal(sharedObs.getStats().observing, true);
  assert.equal(sharedObs.getStats().secondaryObserverCount, 0, "仅开 shieldRepeat 不应挂次级观察者");

  store.setSetting("shieldEnter", true);
  assert.equal(sharedObs.getStats().secondaryObserverCount, 1, "开启 shieldEnter 后应动态挂次级观察者");

  store.setSetting("shieldEnter", false);
  assert.equal(sharedObs.getStats().secondaryObserverCount, 0, "关闭 shieldEnter 后仅剩 shieldRepeat 应断开次级观察者");
  assert.equal(sharedObs.getStats().observing, true, "主列表观察者仍保持活跃");

  dispose();
  sharedObs.destroy();
});

test("shieldRepeat 回归 8：真实 DOM 无空格徽章晚挂载/变更/移除与子元素边界回退不自杀，且不误放不同用户", () => {
  const h = createShieldRepeatHarness();

  function makeSpan(text, children = null, extra = {}) {
    return {
      nodeType: 1,
      tagName: extra.tagName || "SPAN",
      textContent: text,
      childNodes: children || [{ nodeType: 3, nodeValue: text }],
      children: children ? children.filter((c) => c.nodeType === 1) : [],
      hasAttribute: () => false,
      matches: () => false,
      ...extra,
    };
  }

  function makeStructuredRow(buildTree, opts = {}) {
    const row = h.makeRow("", opts);
    let tree = buildTree();
    const syncText = () => {
      const collect = (n) => {
        if (!n) return "";
        if (n.nodeType === 3) return String(n.nodeValue || "");
        if (n.childNodes && n.childNodes.length) return n.childNodes.map(collect).join("");
        return String(n.textContent || "");
      };
      row.setState({ text: tree.nodes.map(collect).join("") });
      row.childNodes = tree.nodes;
    };
    const origQuerySelector = row.querySelector.bind(row);
    row.querySelector = (s) => {
      if (s === CONTENT_EMOJI_SEL) return tree.contentEl || null;
      return origQuerySelector(s);
    };
    row.updateTree = (nextTree) => {
      tree = nextTree;
      syncText();
    };
    syncText();
    return row;
  }

  // 场景 8a：叶级 <span>张三：</span> + 无空格徽章晚挂载/数值变更/移除
  const emojiContent666 = makeSpan("666");
  const rowLeaf = makeStructuredRow(() => ({
    nodes: [makeSpan("张三："), emojiContent666],
    contentEl: emojiContent666,
  }));
  const rowOtherUser = makeStructuredRow(() => {
    const c = makeSpan("666");
    return { nodes: [makeSpan("小张三："), c], contentEl: c };
  });

  // 场景 8b：无独立用户名 span，仅有子元素边界（<div>12铁粉</div> + 裸文本/<span>张三：666</span>）
  const rowBoundary = makeStructuredRow(() => ({
    nodes: [{ nodeType: 3, nodeValue: "李四：999" }],
    contentEl: null,
  }));
  const rowSimilarSingleText = h.makeRow("小李四：999");

  // 场景 8c：超长徽章+昵称空正文（>40 字）跳过判重
  const longEmptyPrefix = `${"勋章".repeat(25)}张三：`;
  const rowLongEmpty1 = h.makeRow(longEmptyPrefix);
  const rowLongEmpty2 = h.makeRow(longEmptyPrefix);
  assert.equal(getRepeatContent(rowLongEmpty1, longEmptyPrefix), "");

  const all = [rowLeaf, rowOtherUser, rowBoundary, rowSimilarSingleText, rowLongEmpty1, rowLongEmpty2];
  h.setRows(all);
  const mo = h.getPrimaryMO();
  mo.emit([{ type: "childList", target: mo.target, addedNodes: [rowLeaf, rowBoundary, rowLongEmpty1, rowLongEmpty2] }]);
  assert.equal(rowLeaf.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(rowBoundary.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(rowLongEmpty1.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(rowLongEmpty2.hasAttribute(HIDDEN_ATTR), false);

  // 100ms 后同节点前插无空格 <span>12</span><span>铁粉</span> -> textContent="12铁粉张三：666"
  h.advanceNow(100);
  rowLeaf.updateTree({
    nodes: [makeSpan("12"), makeSpan("铁粉"), makeSpan("张三："), emojiContent666],
    contentEl: emojiContent666,
  });
  assert.equal(rowLeaf.textContent, "12铁粉张三：666");
  mo.emit([{ type: "childList", target: rowLeaf, addedNodes: [] }]);
  assert.equal(rowLeaf.hasAttribute(HIDDEN_ATTR), false, "无空格前缀徽章晚挂载严禁自杀");

  // 徽章数值变更 12 -> 13 与移除均不自杀
  h.advanceNow(100);
  rowLeaf.updateTree({
    nodes: [makeSpan("13"), makeSpan("铁粉"), makeSpan("张三："), emojiContent666],
    contentEl: emojiContent666,
  });
  mo.emit([{ type: "characterData", target: { nodeType: 3, parentElement: rowLeaf } }]);
  assert.equal(rowLeaf.hasAttribute(HIDDEN_ATTR), false, "无空格徽章数值变更严禁自杀");

  h.advanceNow(100);
  rowLeaf.updateTree({
    nodes: [makeSpan("张三："), emojiContent666],
    contentEl: emojiContent666,
  });
  mo.emit([{ type: "childList", target: rowLeaf, addedNodes: [] }]);
  assert.equal(rowLeaf.hasAttribute(HIDDEN_ATTR), false, "无空格徽章移除严禁自杀");

  // 子元素边界无空格前插 <div>12铁粉</div> + 裸文本 "李四：999" -> textContent="12铁粉李四：999"
  h.advanceNow(100);
  rowBoundary.updateTree({
    nodes: [makeSpan("12铁粉", null, { tagName: "DIV" }), { nodeType: 3, nodeValue: "李四：999" }],
    contentEl: null,
  });
  assert.equal(rowBoundary.textContent, "12铁粉李四：999");
  mo.emit([{ type: "childList", target: rowBoundary, addedNodes: [] }]);
  assert.equal(rowBoundary.hasAttribute(HIDDEN_ATTR), false, "子元素边界无空格徽章前插严禁自杀");

  // 同窗不同用户（小张三 / 小李四）必须精准拦截
  h.advanceNow(100);
  mo.emit([{ type: "childList", target: mo.target, addedNodes: [rowOtherUser, rowSimilarSingleText] }]);
  assert.equal(rowOtherUser.getAttribute(HIDDEN_ATTR), "1", "不同用户 小张三：666 必须拦截");
  assert.equal(rowSimilarSingleText.getAttribute(HIDDEN_ATTR), "1", "不同用户 小李四：999 必须拦截");

  h.cleanup();
});

test("shieldRepeat 回归 9：槽位复用为空行或被无状态规则短路拦截后清理 itemState，超 10s 不永久误杀", () => {
  const h = createShieldRepeatHarness({
    initialSettings: { shieldRepeat: true, shieldEnter: true },
  });
  const e1 = h.makeRow("张三：666");
  const e2 = h.makeRow("李四：666");
  const rA = h.makeRow("甲：888");
  const rB = h.makeRow("乙：888");
  h.setRows([e1, e2, rA, rB]);
  const mo = h.getPrimaryMO();
  mo.emit([{ type: "childList", target: mo.target, addedNodes: [e1, e2, rA, rB] }]);
  assert.equal(e1.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(e2.getAttribute(HIDDEN_ATTR), "1");
  assert.equal(rA.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(rB.getAttribute(HIDDEN_ATTR), "1");

  // 复现 A：e2 复用为空正文「王五：」
  h.advanceNow(1000);
  e2.setState({ text: "王五：" });
  mo.emit([{ type: "characterData", target: { nodeType: 3, parentElement: e2 } }]);
  assert.equal(e2.hasAttribute(HIDDEN_ATTR), false);

  // 复现 B：rB 复用为进场行「丙 来了」（被 shieldEnter 短路隐藏）
  rB.setState({ text: "丙 来了" });
  mo.emit([{ type: "characterData", target: { nodeType: 3, parentElement: rB } }]);
  assert.equal(rB.getAttribute(HIDDEN_ATTR), "1");

  // 15s 后（超 10s 重复窗口），e2 再次承载「李四：666」、rB 再次承载「乙：888」：必须正常放行
  h.advanceNow(15000);
  e2.setState({ text: "李四：666" });
  rB.setState({ text: "乙：888" });
  mo.emit([
    { type: "characterData", target: { nodeType: 3, parentElement: e2 } },
    { type: "characterData", target: { nodeType: 3, parentElement: rB } },
  ]);
  assert.equal(e2.hasAttribute(HIDDEN_ATTR), false, "空行复用后超窗再现李四：666 不应永久误杀");
  assert.equal(rB.hasAttribute(HIDDEN_ATTR), false, "无状态规则短路后超窗再现乙：888 不应永久误杀");

  // 临时开启 shieldKeywords 拦下后再取消（10s 内）：首条仍放行、重复条仍拦截
  h.advanceNow(1000);
  const kA = h.makeRow("张三：999");
  const kB = h.makeRow("李四：999");
  h.setRows([e1, e2, rA, rB, kA, kB]);
  mo.emit([{ type: "childList", target: mo.target, addedNodes: [kA, kB] }]);
  assert.equal(kA.hasAttribute(HIDDEN_ATTR), false);
  assert.equal(kB.getAttribute(HIDDEN_ATTR), "1");
  h.store.setSetting("shieldKeywords", "999");
  assert.equal(kA.getAttribute(HIDDEN_ATTR), "1");
  h.advanceNow(1000);
  h.store.setSetting("shieldKeywords", "");
  assert.equal(kA.hasAttribute(HIDDEN_ATTR), false, "取消关键词后原放行条 kA 应恢复可见");
  assert.equal(kB.getAttribute(HIDDEN_ATTR), "1", "取消关键词后原重复条 kB 仍应拦截");

  h.cleanup();
});

test("shieldRepeat 回归 10：文本+表情混排渐进挂载用户名（无用户名 -> <span>张三：</span>）不自杀", () => {
  const h = createShieldRepeatHarness();

  const imgThumb = {
    nodeType: 1,
    tagName: "IMG",
    childNodes: [],
    hasAttribute: () => false,
    matches: () => false,
    getAttribute: (k) => (k === "alt" ? "[赞]" : null),
  };
  const makeMixedContentEl = () => ({
    nodeType: 1,
    tagName: "SPAN",
    textContent: "哈哈",
    childNodes: [{ nodeType: 3, nodeValue: "哈哈" }, imgThumb],
    children: [imgThumb],
    hasAttribute: () => false,
    matches: () => false,
  });

  // 节点 1：先仅挂载正文+表情容器，随后挂载 <span>张三：</span>
  const contentEl1 = makeMixedContentEl();
  const row1 = h.makeRow("哈哈");
  row1.childNodes = [contentEl1];
  row1.querySelector = (s) => (s === CONTENT_EMOJI_SEL ? contentEl1 : null);

  // 节点 2（不同用户同内容）：李四：哈哈[赞]
  const contentEl2 = makeMixedContentEl();
  const row2 = h.makeRow("李四：哈哈");
  row2.childNodes = [
    {
      nodeType: 1,
      tagName: "SPAN",
      textContent: "李四：",
      childNodes: [{ nodeType: 3, nodeValue: "李四：" }],
      children: [],
      hasAttribute: () => false,
      matches: () => false,
    },
    contentEl2,
  ];
  row2.querySelector = (s) => (s === CONTENT_EMOJI_SEL ? contentEl2 : null);

  h.setRows([row1, row2]);
  const mo = h.getPrimaryMO();
  mo.emit([{ type: "childList", target: mo.target, addedNodes: [row1] }]);
  assert.equal(row1.hasAttribute(HIDDEN_ATTR), false);

  // 100ms 后为 row1 渐进挂载 <span>张三：</span>
  h.advanceNow(100);
  const userSpan = {
    nodeType: 1,
    tagName: "SPAN",
    textContent: "张三：",
    childNodes: [{ nodeType: 3, nodeValue: "张三：" }],
    children: [],
    hasAttribute: () => false,
    matches: () => false,
  };
  row1.setState({ text: "张三：哈哈" });
  row1.childNodes = [userSpan, contentEl1];
  mo.emit([{ type: "childList", target: row1, addedNodes: [userSpan] }]);
  assert.equal(row1.hasAttribute(HIDDEN_ATTR), false, "文本+表情混排补全用户名严禁自杀");

  // 不同用户 10s 内发相同文本+表情必须精准拦截
  h.advanceNow(100);
  mo.emit([{ type: "childList", target: mo.target, addedNodes: [row2] }]);
  assert.equal(row2.getAttribute(HIDDEN_ATTR), "1", "不同用户相同混排弹幕应被拦截");

  h.cleanup();
});

test("shieldRepeat 回归 11：同用户连发 2 条张三：666 左移 1 槽，双回调顺序均稳定且不清屏", () => {
  // 场景 A：3 槽 [赵一：a, 张三：666(可见), 张三：666(隐藏)] 左移 -> [张三：666, 张三：666, 王五：hi]
  for (const order of [
    [0, 1, 2],
    [1, 0, 2],
  ]) {
    const h = createShieldRepeatHarness();
    const el0 = h.makeRow("赵一：a");
    const el1 = h.makeRow("张三：666");
    const el2 = h.makeRow("张三：666");
    const slots = [el0, el1, el2];
    h.setRows(slots);

    const mo = h.getPrimaryMO();
    mo.emit([{ type: "childList", target: mo.target, addedNodes: slots }]);
    assert.equal(el0.hasAttribute(HIDDEN_ATTR), false);
    assert.equal(el1.hasAttribute(HIDDEN_ATTR), false);
    assert.equal(el2.getAttribute(HIDDEN_ATTR), "1");

    h.advanceNow(300);
    el0.setState({ text: "张三：666" });
    el1.setState({ text: "张三：666" });
    el2.setState({ text: "王五：hi" });
    mo.emit(
      order.map((idx) => ({
        type: "characterData",
        target: { nodeType: 3, parentElement: slots[idx] },
      }))
    );

    const visible666 = [el0, el1].filter((el) => !el.hasAttribute(HIDDEN_ATTR)).length;
    const hidden666 = [el0, el1].filter((el) => el.getAttribute(HIDDEN_ATTR) === "1").length;
    assert.equal(visible666, 1, `3 槽顺序 ${order.join(",")}: 应精确保留 1 条张三：666 可见`);
    assert.equal(hidden666, 1, `3 槽顺序 ${order.join(",")}: 应精确隐藏 1 条张三：666`);
    assert.equal(el2.hasAttribute(HIDDEN_ATTR), false, `3 槽顺序 ${order.join(",")}: 王五：hi 必须可见`);
    h.cleanup();
  }

  // 场景 B：2 槽 [张三：666(可见), 张三：666(隐藏)] 左移 -> [张三：666, 王五：hi]
  for (const order of [
    [0, 1],
    [1, 0],
  ]) {
    const h = createShieldRepeatHarness();
    const el0 = h.makeRow("张三：666");
    const el1 = h.makeRow("张三：666");
    const slots = [el0, el1];
    h.setRows(slots);

    const mo = h.getPrimaryMO();
    mo.emit([{ type: "childList", target: mo.target, addedNodes: slots }]);
    assert.equal(el0.hasAttribute(HIDDEN_ATTR), false);
    assert.equal(el1.getAttribute(HIDDEN_ATTR), "1");

    h.advanceNow(300);
    el0.setState({ text: "张三：666" });
    el1.setState({ text: "王五：hi" });
    mo.emit(
      order.map((idx) => ({
        type: "characterData",
        target: { nodeType: 3, parentElement: slots[idx] },
      }))
    );

    assert.equal(el0.hasAttribute(HIDDEN_ATTR), false, `2 槽顺序 ${order.join(",")}: 张三：666 应可见`);
    assert.equal(el1.hasAttribute(HIDDEN_ATTR), false, `2 槽顺序 ${order.join(",")}: 王五：hi 应可见`);
    h.cleanup();
  }
});

test("Issue #4 normalizeChatWidth / 拖拽边界与几何计算 / buildChatWidthCss：连续 1px 无吸附、折叠守卫、窄视口保护与零哈希类名", () => {
  // 1. 归一化边界（1px 连续精度，不吸附档位）
  assert.equal(normalizeChatWidth(undefined), 0);
  assert.equal(normalizeChatWidth(null), 0);
  assert.equal(normalizeChatWidth(""), 0);
  assert.equal(normalizeChatWidth("   "), 0);
  assert.equal(normalizeChatWidth(false), 0);
  assert.equal(normalizeChatWidth(true), 0);
  assert.equal(normalizeChatWidth(NaN), 0);
  assert.equal(normalizeChatWidth(Infinity), 0);
  assert.equal(normalizeChatWidth(-120), 0);
  assert.equal(normalizeChatWidth(0), 0);
  assert.equal(normalizeChatWidth("0"), 0);

  assert.equal(normalizeChatWidth(1), CHAT_WIDTH_MIN);
  assert.equal(normalizeChatWidth(180), CHAT_WIDTH_MIN);
  assert.equal(normalizeChatWidth(CHAT_WIDTH_MIN), CHAT_WIDTH_MIN);
  assert.equal(normalizeChatWidth(317.4), 317);
  assert.equal(normalizeChatWidth(299.6), 300);
  assert.equal(normalizeChatWidth("323"), 323);
  assert.equal(normalizeChatWidth(CHAT_WIDTH_MAX), CHAT_WIDTH_MAX);
  assert.equal(normalizeChatWidth(900), CHAT_WIDTH_MAX);
  assert.equal(CHAT_WIDTH_MAX, 600);

  // 2. 动态拖拽边界计算（2K/1080p 与窄屏自动保护左侧播放器）
  const b2k = computeChatWidthDragBounds({ viewportWidth: 2560, containerWidth: 2560, leftMinWidth: 736 });
  assert.deepEqual(b2k, { min: 240, max: 600 });

  const b1080Normal = computeChatWidthDragBounds({
    viewportWidth: 1920,
    containerWidth: 1744,
    leftMinWidth: 736,
    gapWidth: 11,
  });
  assert.deepEqual(b1080Normal, { min: 240, max: 600 });

  const b1280Normal = computeChatWidthDragBounds({
    viewportWidth: 1280,
    containerWidth: 1104,
    leftMinWidth: 736,
    gapWidth: 11,
  });
  assert.deepEqual(b1280Normal, { min: 240, max: 357 });

  const b1024Theater = computeChatWidthDragBounds({
    viewportWidth: 1024,
    containerWidth: 1024,
    leftMinWidth: 736,
    gapWidth: 0,
  });
  assert.deepEqual(b1024Theater, { min: 240, max: 288 });

  // 3. 连续拖拽计算：向右拖变窄、向左拖变宽、1px 精度无吸附
  const dragNarrow = computeDraggedChatWidth({
    startWidth: 538,
    startClientX: 2022,
    currentClientX: 2243,
    bounds: b2k,
  });
  assert.deepEqual(dragNarrow, { width: 317, rawWidth: 317, clamped: null });

  const dragWiden = computeDraggedChatWidth({
    startWidth: 317,
    startClientX: 2243,
    currentClientX: 2180,
    bounds: b2k,
  });
  assert.deepEqual(dragWiden, { width: 380, rawWidth: 380, clamped: null });

  const dragHitMin = computeDraggedChatWidth({
    startWidth: 300,
    startClientX: 2260,
    currentClientX: 2450,
    bounds: b2k,
  });
  assert.deepEqual(dragHitMin, { width: 240, rawWidth: 110, clamped: "min" });

  const dragHitMax = computeDraggedChatWidth({
    startWidth: 300,
    startClientX: 980,
    currentClientX: 700,
    bounds: b1280Normal,
  });
  assert.deepEqual(dragHitMax, { width: 357, rawWidth: 580, clamped: "max" });

  // 4. 手柄几何定位：贴合聊天栏左边缘，折叠态隐藏
  const handleVis = computeResizerHandleRect({
    chatRect: { left: 2022, top: 0, width: 538, height: 1440 },
    viewport: { width: 2560, height: 1440 },
    handleWidth: CHAT_RESIZER_HANDLE_WIDTH,
  });
  assert.deepEqual(handleVis, { visible: true, left: 2017, top: 0, width: 10, height: 1440 });

  const handleFolded = computeResizerHandleRect({
    chatRect: { left: 2560, top: 0, width: 0, height: 1440 },
    viewport: { width: 2560, height: 1440 },
  });
  assert.equal(handleFolded.visible, false);

  // 5. 默认 0 与无效值必须返回空串（保持原生布局零侵入）
  assert.equal(buildChatWidthCss(0), "");
  assert.equal(buildChatWidthCss(undefined), "");
  assert.equal(buildChatWidthCss(-50), "");
  assert.equal(buildChatPurifyCss({ chatWidth: 0 }), "");

  // 6. 有效宽度 CSS 结构校验
  const css = buildChatWidthCss(317);
  assert.ok(css.length > 0);
  const braces = countBraces(css);
  assert.equal(braces.open, braces.close);
  assert.equal((css.match(/\(/g) || []).length, (css.match(/\)/g) || []).length);
  assert.equal((css.match(/\[/g) || []).length, (css.match(/\]/g) || []).length);

  assert.match(
    css,
    /#RightBackgroundLayout:has\(> #chatroom\):not\(:has\(> #chatroom\[style\*="display: none" i\]\)\):not\(:has\(> #chatroom\[style\*="display:none" i\]\)\)/
  );
  assert.match(css, /--dyex-chat-width:\s*clamp\(240px,\s*min\(317px,\s*45vw\),\s*600px\)/);
  assert.match(css, /--layout-side-area-width,\s*0px/);
  assert.match(css, /flex-grow:\s*0\s*!important/);
  assert.match(css, /flex-shrink:\s*1\s*!important/);
  assert.match(css, /min-width:\s*calc\(240px \+ var\(--layout-side-area-width, 0px\)\)\s*!important/);

  assert.match(css, />\s*#chatroom\s*>\s*div\s*\{[\s\S]*min-width:\s*0\s*!important/);
  assert.match(css, /\.webcast-chatroom___input-container/);
  assert.match(css, /\.editor-kit-container/);
  assert.match(css, /\[contenteditable="true"\]/);
  assert.match(css, /overflow-wrap:\s*anywhere/);

  for (const observedHash of ["pXlzZ0Eg", "Iv8zTVVY", "pzKXdjhL", "nV4d5Z3Q", "c9Poqbe4", "XmdLH_WU"]) {
    assert.equal(css.includes(observedHash), false, `不得包含硬编码哈希类名 ${observedHash}`);
  }

  const combined = buildChatPurifyCss({ chatExpandHeight: true, chatWidth: 317 });
  assert.match(combined, /live-room-audience/);
  assert.match(combined, /--dyex-chat-width:\s*clamp\(240px,\s*min\(317px,\s*45vw\),\s*600px\)/);
  const cb = countBraces(combined);
  assert.equal(cb.open, cb.close);
});
