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

  assert.equal(detectSystemSpamKind("老王 关注了主播"), "follow");
  assert.equal(detectSystemSpamKind("老王关注了主播"), "follow");
  assert.equal(detectSystemSpamKind("老王：关注了主播"), "follow");

  assert.equal(isLikeShareFollowSpam("小明 点赞了直播间"), true);
  assert.equal(isLikeShareFollowSpam("小红 分享了直播间"), true);
  assert.equal(isLikeShareFollowSpam("老王 关注了主播"), true);

  // 正常发言中包含同类词语绝不误伤
  assert.equal(isLikeShareFollowSpam("小明：大家快点赞了直播间支持一下"), false);
  assert.equal(isLikeShareFollowSpam("小红：我早就关注了主播哈哈"), false);
  assert.equal(isLikeShareFollowSpam("老王：666666"), false);

  // DOM 明确标记为普通聊天正文容器（.webcast-chatroom___content-with-emoji-text）时豁免
  assert.equal(isLikeShareFollowSpam("小明：点赞了直播间", { hasChatContentNode: true }), false);
  assert.equal(isLikeShareFollowSpam("小明 点赞了直播间", { hasChatContentNode: true }), false);
});

test("isEnterRowText / isGiftRowText / isOverlayActionableRow：准确过滤不可操作行", () => {
  assert.equal(isEnterRowText("张三 来了"), true);
  assert.equal(isEnterRowText("张三 进入了直播间"), true);
  assert.equal(isEnterRowText("小明：他来了"), false);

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

  // 3. 必须包含让 .webcast-chatroom 与 .webcast-chatroom___list 纵向拉满的 flex/height/max-height 规则
  assert.match(css, /flex:\s*1 1 auto\s*!important/);
  assert.match(css, /height:\s*auto\s*!important/);
  assert.match(css, /max-height:\s*none\s*!important/);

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
