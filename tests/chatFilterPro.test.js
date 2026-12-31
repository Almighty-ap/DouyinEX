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
  buildHideBottomEntryBarCss,
  buildSafeHideModeCss,
  buildChatPurifyCss,
} from "../src/lib/chatFilterPro.js";
import { createStorage, createMemoryBackend, STORAGE_KEYS } from "../src/core/storage.js";
import { createRegistry } from "../src/core/registry.js";
import { createChatObserver } from "../src/core/chatObserver.js";
import {
  mountChatShield,
  getItemText,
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
  assert.equal(isOverlayActionableRow("张三：送出了 玫瑰"), false);
  assert.equal(isOverlayActionableRow("系统公告", { isSystemNode: true }), false);
  assert.equal(isOverlayActionableRow("   "), false);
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

test("ChatPurify CSS 生成器：默认空串、F046 严格豁免正文表情 img、F051 visibility 安全占位", () => {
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
  assert.match(expandCss, /\.webcast-chatroom___list:first-of-type/);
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

  const collapseCss = buildSafeHideModeCss("collapse", { includeSpamRule: true });
  assert.match(collapseCss, /:root:not\(\[data-dyex-safe-hide="visibility"\]\)/);
  assert.match(collapseCss, /display:\s*none\s*!important/);

  const allCss = buildChatPurifyCss({
    chatStripBadges: true,
    chatExpandHeight: true,
    chatHideBottomEntryBar: true,
    chatHideLikeShare: true,
    chatSafeHideMode: "visibility",
  });
  const allBraces = countBraces(allCss);
  assert.ok(allBraces.open > 0);
  assert.equal(allBraces.open, allBraces.close);
});

test("F047 buildExpandChatHeightCss：结构 :has() 精准折叠顶部观众/榜单容器、严格守卫聊天列表与输入框且零哈希类名", () => {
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

  // 3. 必须保留原生 height: 100%（严禁 height: auto 导致 position: absolute 的 .webcast-chatroom 塌缩），并使用 flex: 1 1 0% / min-height: 0
  assert.match(css, /flex:\s*1 1 0%\s*!important/);
  assert.match(css, /min-height:\s*0\s*!important/);
  assert.match(css, /max-height:\s*none\s*!important/);
  assert.doesNotMatch(css, /height:\s*auto/i);
  assert.doesNotMatch(css, /flex:\s*1 1 auto/i);

  // 4. 严禁硬编码任何 Webpack 随机哈希类名（既检验实测类名，也校验全部 `.class` 令牌均为语义化命名）
  for (const observedHash of [
    "c9Poqbe4",
    "sDE_n_gz",
    "dmp0TnCf",
    "pZzS8QUV",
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

  // 5. 括号与花括号成对平衡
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
  assert.equal(schema.chatHideBottomEntryBar.default, false);
  assert.equal(schema.chatHideLikeShare.default, false);
  assert.equal(schema.chatSafeHideMode.default, "collapse");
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
