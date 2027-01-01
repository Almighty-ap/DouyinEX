/**
 * 公屏增强与深度净化纯函数库（零 DOM / GM / CSS 依赖，纯 Node 可单测）：
 * - 用户名与消息正文解析（兼容中英文冒号、零宽字符与进场/点赞/分享/关注系统行）
 * - 点赞 / 分享 / 关注系统流水识别（F051）与加分 / 亲密度里程流水识别
 * - 单房 + 全局双作用域用户黑名单 CRUD 与匹配（`dyex:blacklist`）
 * - 800ms `+1` 冷却门控
 * - 零侵入公屏悬浮操作条容器/视口双重钳位几何计算（F044）
 * - F046 精简徽章（严格豁免正文表情 img）/ F047 拉高公屏 / F051 底部进场条与安全占位隐藏 CSS 生成器
 */

export const PLUS1_COOLDOWN_MS = 800;
export const BLACKLIST_GLOBAL_MAX = 500;
export const BLACKLIST_ROOM_MAX = 200;
export const BLACKLIST_MAX_ROOMS = 100;
export const SAFE_HIDE_MODES = Object.freeze(["collapse", "visibility"]);
export const CHAT_WIDTH_DEFAULT = 0; // 0 表示跟随抖音页面默认宽度
export const CHAT_WIDTH_MIN = 240;
export const CHAT_WIDTH_MAX = 600;
export const CHAT_RESIZER_HANDLE_WIDTH = 10;

const INVISIBLE_CHARS_RE = /[\u200b-\u200f\u202a-\u202e\ufeff]/g;
const COLON_SPLIT_RE = /^([^：:]{1,48})[：:]\s*(.*)$/;

const ENTER_SUFFIX_RE = /(?:来了|进入了?直播间|加入了?直播间)$/;
const GIFT_PHRASE_RE = /^(?:送出了|赠送了|送给|打赏了)\b|^(?:送出了|赠送了|送给|打赏了)/;
const GIFT_INLINE_RE = /\s+(?:送出了|赠送了|送给|打赏了)\s*/;

const LIKE_EXACT_RE = /^(?:为主播|给主播)?(?:点赞了(?:直播间)?|点了赞)$/;
const SHARE_EXACT_RE = /^(?:分享|推荐)了(?:直播间|本场直播|这场直播|直播)$/;
const FOLLOW_EXACT_RE = /^关注了(?:主播|直播间|TA|ta)$/;

const LIKE_SUFFIX_RE = /(?:为主播点赞了|给主播点赞了|给主播点了赞|点赞了直播间|点赞了)$/;
const SHARE_SUFFIX_RE = /(?:分享|推荐)了(?:直播间|本场直播|这场直播|直播)$/;
const FOLLOW_SUFFIX_RE = /(?:关注了主播|关注了直播间|关注了TA|关注了ta)$/;

const SCORE_SUFFIX_RE =
  /(?:为|给)主播(?:增加|贡献|加)了\s*\d+(?:,\d{3})*(?:\.\d+)?\s*[万wW]?\s*分[！!。.\s]*$/;

const INTIMACY_MILESTONE_RE =
  /解锁新里程\s*[：:]\s*[^，,。！？!?]{0,24}亲密度[^，,。！？!?]{0,16}\d+(?:,\d{3})*(?:\.\d+)?\s*[万wW]?\s*[分级]?[！!。.\s]*$/;
const INTIMACY_GAIN_SUFFIX_RE =
  /(?:总)?亲密度\s*(?:达到|达|提升至|升至|涨至|突破|增加|加|\+)\s*\d+(?:,\d{3})*(?:\.\d+)?\s*[万wW]?\s*[分级]?[！!。.\s]*$/;

function cleanInvisible(str) {
  return String(str == null ? "" : str).replace(INVISIBLE_CHARS_RE, "");
}

/** 规范化聊天文本：清理不可见方向/零宽字符并折叠连续空白 */
export function normalizeChatText(raw) {
  return cleanInvisible(raw).replace(/\s+/g, " ").trim();
}

/** 规范化用户名文本 */
export function normalizeUsername(raw) {
  return normalizeChatText(raw).replace(/^[＠@]+/, "").trim();
}

function canonicalUserKey(name) {
  return normalizeUsername(name).toLowerCase();
}

function normalizeUserId(raw) {
  if (raw === undefined || raw === null) return "";
  return cleanInvisible(String(raw)).trim();
}

function normalizeRoomId(webRid) {
  if (webRid === undefined || webRid === null) return "";
  return String(webRid).trim();
}

/**
 * 解析一条公屏消息文本：
 * - 优先按首个「：」或「:」拆分「用户名」与「正文」（避免把正文里 `12:30` 误拆成用户名）；
 * - 若无冒号分隔符，则识别进场/点赞/分享/关注/送礼等系统行中的前置用户名。
 */
export function parseChatRowText(rawText) {
  const raw = normalizeChatText(rawText);
  if (!raw) {
    return { raw: "", username: "", content: "", hasSeparator: false };
  }

  const colonMatch = raw.match(COLON_SPLIT_RE);
  if (colonMatch) {
    const username = normalizeUsername(colonMatch[1]);
    const content = normalizeChatText(colonMatch[2]);
    if (username) {
      return { raw, username, content, hasSeparator: true };
    }
  }

  // 无冒号时，仅对明确的系统行为后缀提取前缀用户名
  const suffixMatchers = [
    LIKE_SUFFIX_RE,
    SHARE_SUFFIX_RE,
    FOLLOW_SUFFIX_RE,
    ENTER_SUFFIX_RE,
  ];
  for (const re of suffixMatchers) {
    const m = raw.match(re);
    if (m && m.index > 0) {
      const prefix = normalizeUsername(raw.slice(0, m.index));
      if (prefix && prefix.length <= 48) {
        return { raw, username: prefix, content: raw.slice(m.index).trim(), hasSeparator: false };
      }
    }
  }

  const giftIdx = raw.search(GIFT_INLINE_RE);
  if (giftIdx > 0) {
    const prefix = normalizeUsername(raw.slice(0, giftIdx));
    if (prefix && prefix.length <= 48) {
      return { raw, username: prefix, content: raw.slice(giftIdx).trim(), hasSeparator: false };
    }
  }

  return { raw, username: "", content: raw, hasSeparator: false };
}

/** 从公屏文本中提取用户名，无法可靠识别时返回空字符串 */
export function extractUsername(rawText) {
  return parseChatRowText(rawText).username;
}

/** 从公屏文本中提取消息正文（去除「用户名：」前缀） */
export function extractMessageContent(rawText) {
  const parsed = parseChatRowText(rawText);
  if (parsed.hasSeparator) return parsed.content;
  return parsed.raw;
}

/** 格式化 `@用户名 ` 回复前缀 */
export function formatMention(username) {
  const clean = normalizeUsername(username);
  return clean ? `@${clean} ` : "";
}

/**
 * 识别「点赞 / 分享 / 关注」系统提示行（F051）：
 * - 当 DOM 已确认含普通正文表情容器（`hasChatContentNode: true`）时返回 `null`，避免误伤观众正常发言；
 * - 有冒号时仅匹配整段正文为系统短语的情况；无冒号时匹配结尾系统短语。
 */
export function detectSystemSpamKind(rawText, { hasChatContentNode = false } = {}) {
  if (hasChatContentNode) return null;
  const raw = normalizeChatText(rawText);
  if (!raw) return null;

  const colonMatch = raw.match(COLON_SPLIT_RE);
  if (colonMatch) {
    const body = normalizeChatText(colonMatch[2]);
    if (!body) return null;
    if (LIKE_EXACT_RE.test(body)) return "like";
    if (SHARE_EXACT_RE.test(body)) return "share";
    if (FOLLOW_EXACT_RE.test(body)) return "follow";
    return null;
  }

  if (LIKE_SUFFIX_RE.test(raw)) return "like";
  if (SHARE_SUFFIX_RE.test(raw)) return "share";
  if (FOLLOW_SUFFIX_RE.test(raw)) return "follow";
  return null;
}

/** 是否为点赞 / 分享 / 关注系统流水 */
export function isLikeShareFollowSpam(rawText, opts = {}) {
  return detectSystemSpamKind(rawText, opts) !== null;
}

/**
 * 识别「加分 / 亲密度里程」互动系统流水：
 * - 当 DOM 已确认含普通正文表情容器（`hasChatContentNode: true`）时严格返回 `null`，绝不误伤正常弹幕；
 * - 直接对规范化文本匹配句尾锚定正则（不经 `COLON_SPLIT_RE` 早退，兼容含 `:`/`：` 的用户名）；
 * - 覆盖「xxx 为主播加了 10分」「xxx解锁新里程：总亲密度达 5200」「xxx 亲密度 +10」等常见变体。
 */
export function detectScoreIntimacyKind(rawText, { hasChatContentNode = false } = {}) {
  if (hasChatContentNode) return null;
  const raw = normalizeChatText(rawText);
  if (!raw) return null;

  if (SCORE_SUFFIX_RE.test(raw)) return "score";
  if (INTIMACY_MILESTONE_RE.test(raw)) return "intimacy";
  if (INTIMACY_GAIN_SUFFIX_RE.test(raw)) return "intimacy";
  return null;
}

/** 是否为加分 / 亲密度里程系统流水 */
export function isScoreOrIntimacySpam(rawText, opts = {}) {
  return detectScoreIntimacyKind(rawText, opts) !== null;
}

/** 是否为进场提示行（如「张三 来了」「张三 进入了直播间」「张三 加入了直播间」） */
export function isEnterRowText(rawText, { hasChatContentNode = false } = {}) {
  if (hasChatContentNode) return false;
  const raw = normalizeChatText(rawText);
  if (!raw) return false;
  if (COLON_SPLIT_RE.test(raw)) return false;
  return ENTER_SUFFIX_RE.test(raw);
}

/** 是否为送礼流水行 */
export function isGiftRowText(rawText, { hasChatContentNode = false } = {}) {
  if (hasChatContentNode) return false;
  const raw = normalizeChatText(rawText);
  if (!raw) return false;
  const colonMatch = raw.match(COLON_SPLIT_RE);
  if (colonMatch) {
    return GIFT_PHRASE_RE.test(normalizeChatText(colonMatch[2]));
  }
  return GIFT_INLINE_RE.test(raw);
}

/**
 * 判断一条公屏条目是否应弹出悬停快捷操作条：
 * 排除系统公告、空行、进场行、点赞/分享/关注流水、加分/亲密度里程流水与送礼行。
 */
export function isOverlayActionableRow(
  rawText,
  { hasChatContentNode = false, isSystemNode = false } = {}
) {
  if (isSystemNode) return false;
  const raw = normalizeChatText(rawText);
  if (!raw) return false;
  if (isEnterRowText(raw)) return false;
  if (isLikeShareFollowSpam(raw, { hasChatContentNode })) return false;
  if (isScoreOrIntimacySpam(raw, { hasChatContentNode })) return false;
  if (isGiftRowText(raw, { hasChatContentNode })) return false;
  const content = extractMessageContent(raw);
  return content.length > 0;
}

/* ==================== 黑名单 CRUD 与双作用域匹配 (`dyex:blacklist`) ==================== */

function normalizeEntry(item) {
  if (typeof item === "string") {
    const nickname = normalizeUsername(item);
    if (!nickname) return null;
    return { nickname, userId: "", addedAt: 0 };
  }
  if (!item || typeof item !== "object") return null;
  const nickname = normalizeUsername(item.nickname ?? item.name ?? item.username ?? "");
  const userId = normalizeUserId(item.userId ?? item.id ?? item.uid ?? "");
  if (!nickname && !userId) return null;
  const addedAt = Number.isFinite(Number(item.addedAt)) ? Number(item.addedAt) : 0;
  return { nickname, userId, addedAt };
}

function sameUserEntry(a, b) {
  if (!a || !b) return false;
  if (a.userId && b.userId && a.userId === b.userId) return true;
  const ka = canonicalUserKey(a.nickname);
  const kb = canonicalUserKey(b.nickname);
  return !!ka && !!kb && ka === kb;
}

function normalizeEntryList(rawList, max) {
  const out = [];
  for (const raw of Array.isArray(rawList) ? rawList : []) {
    const entry = normalizeEntry(raw);
    if (!entry) continue;
    const idx = out.findIndex((existing) => sameUserEntry(existing, entry));
    if (idx !== -1) {
      // 合并补全缺失的 userId 或 nickname，保留原顺序
      if (!out[idx].userId && entry.userId) out[idx].userId = entry.userId;
      if (!out[idx].nickname && entry.nickname) out[idx].nickname = entry.nickname;
      continue;
    }
    out.push(entry);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * 归一化 `dyex:blacklist` 分片结构：`{ users: Entry[], rooms: Record<string, Entry[]> }`。
 */
export function normalizeBlacklist(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const users = normalizeEntryList(src.users, BLACKLIST_GLOBAL_MAX);
  const rooms = {};

  if (src.rooms && typeof src.rooms === "object" && !Array.isArray(src.rooms)) {
    let roomCount = 0;
    for (const [rawRid, list] of Object.entries(src.rooms)) {
      const rid = normalizeRoomId(rawRid);
      if (!rid) continue;
      const cleaned = normalizeEntryList(list, BLACKLIST_ROOM_MAX);
      if (!cleaned.length) continue;
      rooms[rid] = cleaned;
      roomCount += 1;
      if (roomCount >= BLACKLIST_MAX_ROOMS) break;
    }
  }

  return { users, rooms };
}

function upsertIntoList(list, entry, max) {
  const next = list.map((it) => ({ ...it }));
  const idx = next.findIndex((existing) => sameUserEntry(existing, entry));
  if (idx !== -1) {
    const existing = next[idx];
    const merged = {
      nickname: existing.nickname || entry.nickname,
      userId: existing.userId || entry.userId,
      addedAt: existing.addedAt || entry.addedAt,
    };
    next[idx] = merged;
    return next;
  }
  return [entry, ...next].slice(0, max);
}

/**
 * 添加拉黑用户（不修改入参，返回新的归一化黑名单对象）：
 * - `scope: "global"` 写入 `users`；
 * - `scope: "room"` 写入 `rooms[webRid]`（若未提供有效 `webRid` 则安全不写入，避免误污染全局）。
 */
export function addBlockedUser(
  blacklist,
  user,
  { scope = "room", webRid = null, now = Date.now() } = {}
) {
  const cur = normalizeBlacklist(blacklist);
  const base = normalizeEntry(user);
  if (!base) return cur;

  const entry = {
    nickname: base.nickname,
    userId: base.userId,
    addedAt: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
  };

  if (scope === "global") {
    return {
      users: upsertIntoList(cur.users, entry, BLACKLIST_GLOBAL_MAX),
      rooms: { ...cur.rooms },
    };
  }

  const rid = normalizeRoomId(webRid);
  if (!rid) return cur;

  const nextRooms = { ...cur.rooms };
  nextRooms[rid] = upsertIntoList(cur.rooms[rid] || [], entry, BLACKLIST_ROOM_MAX);

  // 超出最大房间数时淘汰最早的非当前房间键
  const roomKeys = Object.keys(nextRooms);
  if (roomKeys.length > BLACKLIST_MAX_ROOMS) {
    for (const k of roomKeys) {
      if (k === rid) continue;
      delete nextRooms[k];
      if (Object.keys(nextRooms).length <= BLACKLIST_MAX_ROOMS) break;
    }
  }

  return {
    users: cur.users.map((it) => ({ ...it })),
    rooms: nextRooms,
  };
}

/**
 * 移除拉黑用户（支持 `scope: "global" | "room" | "all"`，不修改入参）。
 */
export function removeBlockedUser(
  blacklist,
  target,
  { scope = "all", webRid = null } = {}
) {
  const cur = normalizeBlacklist(blacklist);
  const needle = normalizeEntry(target);
  if (!needle) return cur;

  const filterOut = (list) => list.filter((entry) => !sameUserEntry(entry, needle));
  const nextUsers =
    scope === "global" || scope === "all"
      ? filterOut(cur.users)
      : cur.users.map((it) => ({ ...it }));

  const nextRooms = {};
  const targetRid = normalizeRoomId(webRid);

  for (const [rid, list] of Object.entries(cur.rooms)) {
    const shouldFilterRoom =
      (scope === "room" && targetRid && rid === targetRid) ||
      (scope === "all" && (!targetRid || rid === targetRid));
    const updated = shouldFilterRoom ? filterOut(list) : list.map((it) => ({ ...it }));
    if (updated.length) nextRooms[rid] = updated;
  }

  return { users: nextUsers, rooms: nextRooms };
}

/**
 * 查询候选用户是否命中黑名单，返回命中作用域（`"global"` / `"room"` / `null`）与条目。
 */
export function getBlockMatch(blacklist, candidate, { webRid = null } = {}) {
  const cur = normalizeBlacklist(blacklist);
  const probe = normalizeEntry(candidate);
  if (!probe) return { blocked: false, scope: null, entry: null };

  const globalHit = cur.users.find((entry) => sameUserEntry(entry, probe));
  if (globalHit) {
    return { blocked: true, scope: "global", entry: { ...globalHit } };
  }

  const rid = normalizeRoomId(webRid);
  if (rid && Array.isArray(cur.rooms[rid])) {
    const roomHit = cur.rooms[rid].find((entry) => sameUserEntry(entry, probe));
    if (roomHit) {
      return { blocked: true, scope: "room", entry: { ...roomHit } };
    }
  }

  return { blocked: false, scope: null, entry: null };
}

/** 快速判断候选用户（字符串或 `{ nickname, userId }`）是否被拉黑 */
export function isUserBlocked(blacklist, candidate, opts = {}) {
  return getBlockMatch(blacklist, candidate, opts).blocked;
}

/** 列出黑名单条目（支持按作用域与关键词过滤，供面板管理列表使用） */
export function listBlockedUsers(
  blacklist,
  { scope = "all", webRid = null, query = "" } = {}
) {
  const cur = normalizeBlacklist(blacklist);
  const rid = normalizeRoomId(webRid);
  const q = normalizeChatText(query).toLowerCase();
  const rows = [];

  if (scope === "all" || scope === "global") {
    for (const entry of cur.users) {
      rows.push({ ...entry, scope: "global", webRid: null });
    }
  }

  if (scope === "room") {
    if (rid && Array.isArray(cur.rooms[rid])) {
      for (const entry of cur.rooms[rid]) {
        rows.push({ ...entry, scope: "room", webRid: rid });
      }
    }
  } else if (scope === "all") {
    if (rid && Array.isArray(cur.rooms[rid])) {
      for (const entry of cur.rooms[rid]) {
        rows.push({ ...entry, scope: "room", webRid: rid });
      }
    } else if (!rid) {
      for (const [roomKey, list] of Object.entries(cur.rooms)) {
        for (const entry of list) {
          rows.push({ ...entry, scope: "room", webRid: roomKey });
        }
      }
    }
  } else if (scope === "allRooms") {
    for (const [roomKey, list] of Object.entries(cur.rooms)) {
      for (const entry of list) {
        rows.push({ ...entry, scope: "room", webRid: roomKey });
      }
    }
  }

  if (!q) return rows;
  return rows.filter((item) => {
    return (
      item.nickname.toLowerCase().includes(q) ||
      item.userId.toLowerCase().includes(q) ||
      (item.webRid && item.webRid.toLowerCase().includes(q))
    );
  });
}

/** 清空指定作用域黑名单 */
export function clearBlacklist(blacklist, { scope = "all", webRid = null } = {}) {
  const cur = normalizeBlacklist(blacklist);
  const rid = normalizeRoomId(webRid);

  if (scope === "global") {
    return { users: [], rooms: { ...cur.rooms } };
  }
  if (scope === "room") {
    const nextRooms = { ...cur.rooms };
    if (rid) delete nextRooms[rid];
    return { users: cur.users.map((it) => ({ ...it })), rooms: nextRooms };
  }
  return { users: [], rooms: {} };
}

/** 统计全局与当前房间黑名单数量 */
export function countBlacklist(blacklist, webRid = null) {
  const cur = normalizeBlacklist(blacklist);
  const rid = normalizeRoomId(webRid);
  const globalCount = cur.users.length;
  const roomCount = rid && Array.isArray(cur.rooms[rid]) ? cur.rooms[rid].length : 0;
  let allRooms = 0;
  for (const list of Object.values(cur.rooms)) allRooms += list.length;
  return {
    global: globalCount,
    room: roomCount,
    allRooms,
    total: globalCount + allRooms,
  };
}

/** 将关键词安全追加至 `shieldKeywords` 多行字符串（自动去重） */
export function appendShieldKeyword(rawKeywords, keyword) {
  const kw = normalizeChatText(keyword);
  const lines = String(rawKeywords == null ? "" : rawKeywords)
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!kw) return lines.join("\n");
  if (lines.includes(kw)) return lines.join("\n");
  return [...lines, kw].join("\n");
}

/* ==================== 800ms `+1` 冷却门控 ==================== */

/**
 * 创建确定性时间门控（默认 800ms，用于 `+1` 防连点刷屏）。
 */
export function createCooldownGate(
  cooldownMs = PLUS1_COOLDOWN_MS,
  { now = () => Date.now() } = {}
) {
  const windowMs = Math.max(0, Number.isFinite(Number(cooldownMs)) ? Number(cooldownMs) : PLUS1_COOLDOWN_MS);
  let lastAt = -Infinity;

  function remainingMs(ts = now()) {
    if (lastAt === -Infinity || windowMs === 0) return 0;
    const elapsed = ts - lastAt;
    if (elapsed < 0) return windowMs;
    return elapsed >= windowMs ? 0 : Math.ceil(windowMs - elapsed);
  }

  function canTrigger(ts = now()) {
    return remainingMs(ts) === 0;
  }

  function tryTrigger(ts = now()) {
    const rem = remainingMs(ts);
    if (rem > 0) {
      return { allowed: false, remainingMs: rem };
    }
    lastAt = ts;
    return { allowed: true, remainingMs: 0 };
  }

  function reset() {
    lastAt = -Infinity;
  }

  return {
    cooldownMs: windowMs,
    remainingMs,
    canTrigger,
    tryTrigger,
    reset,
  };
}

/* ==================== 悬浮操作条容器/视口双重钳位几何计算（F044） ==================== */

function toNum(v, fallback = 0) {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeRect(r) {
  if (!r || typeof r !== "object") {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  const left = toNum(r.left, 0);
  const top = toNum(r.top, 0);
  const width = r.width !== undefined ? toNum(r.width, 0) : Math.max(0, toNum(r.right, left) - left);
  const height = r.height !== undefined ? toNum(r.height, 0) : Math.max(0, toNum(r.bottom, top) - top);
  const right = r.right !== undefined ? toNum(r.right, left + width) : left + width;
  const bottom = r.bottom !== undefined ? toNum(r.bottom, top + height) : top + height;
  return { left, top, right, bottom, width, height };
}

function clamp(val, min, max) {
  if (max < min) return min;
  return Math.min(Math.max(val, min), max);
}

/**
 * 计算单实例固定定位公屏悬浮操作条的坐标，严格钳位在「聊天容器 ∩ 浏览器视口」可视矩形内。
 */
export function computeOverlayBarPosition({
  itemRect,
  containerRect,
  barSize = { width: 240, height: 28 },
  viewport = { width: 1280, height: 720 },
  margin = 4,
  preferSide = "right",
  verticalAlign = "center",
} = {}) {
  const item = normalizeRect(itemRect);
  const container = normalizeRect(containerRect);
  const vw = Math.max(0, toNum(viewport?.width, 0));
  const vh = Math.max(0, toNum(viewport?.height, 0));
  const bw = Math.max(1, toNum(barSize?.width, 240));
  const bh = Math.max(1, toNum(barSize?.height, 28));
  const pad = Math.max(0, toNum(margin, 4));

  if (
    vw <= 0 ||
    vh <= 0 ||
    container.width <= 0 ||
    container.height <= 0 ||
    item.width <= 0 ||
    item.height <= 0
  ) {
    return {
      visible: false,
      left: 0,
      top: 0,
      maxWidth: 0,
      clampedX: false,
      clampedY: false,
    };
  }

  // 聊天容器与浏览器视口的交集作为严格可视边界
  const visLeft = Math.max(0, container.left);
  const visTop = Math.max(0, container.top);
  const visRight = Math.min(vw, container.right);
  const visBottom = Math.min(vh, container.bottom);

  if (visRight <= visLeft || visBottom <= visTop) {
    return {
      visible: false,
      left: 0,
      top: 0,
      maxWidth: 0,
      clampedX: false,
      clampedY: false,
    };
  }

  // 条目本身完全滚出可视边界时隐藏操作条
  if (
    item.bottom <= visTop ||
    item.top >= visBottom ||
    item.right <= visLeft ||
    item.left >= visRight
  ) {
    return {
      visible: false,
      left: 0,
      top: 0,
      maxWidth: Math.max(0, Math.floor(visRight - visLeft - pad * 2)),
      clampedX: false,
      clampedY: false,
    };
  }

  const availW = visRight - visLeft;
  const availH = visBottom - visTop;
  const padX = availW > pad * 2 ? pad : 0;
  const padY = availH > pad * 2 ? pad : 0;

  const minLeft = visLeft + padX;
  const maxLeft = Math.max(minLeft, visRight - padX - bw);
  const minTop = visTop + padY;
  const maxTop = Math.max(minTop, visBottom - padY - bh);

  const rawLeft =
    preferSide === "left" ? item.left + padX : item.right - bw - padX;
  const clampedLeft = clamp(rawLeft, minLeft, maxLeft);

  const visibleItemTop = Math.max(item.top, visTop);
  const visibleItemBottom = Math.min(item.bottom, visBottom);
  const idealTop =
    verticalAlign === "top"
      ? item.top + padY
      : (item.top + item.bottom - bh) / 2;
  const rawTop =
    verticalAlign === "top"
      ? visibleItemTop + padY
      : (visibleItemTop + visibleItemBottom - bh) / 2;
  const clampedTop = clamp(rawTop, minTop, maxTop);

  return {
    visible: true,
    left: Math.round(clampedLeft),
    top: Math.round(clampedTop),
    maxWidth: Math.max(0, Math.floor(visRight - visLeft - padX * 2)),
    clampedX: Math.abs(clampedLeft - rawLeft) > 0.5,
    clampedY: Math.abs(clampedTop - idealTop) > 0.5,
  };
}

/* ==================== F046 / F047 / F051 Light DOM CSS 纯函数生成器 ==================== */

/**
 * F046：精简用户名前缀徽章 CSS。
 * - 使用 `:where()` 保持前缀徽章隐藏规则低优先级；
 * - 使用高优先级白名单规则严格保护正文 `.webcast-chatroom___content-with-emoji-text img` 表情 100% 可见；
 * - 不对表情设置 `visibility: visible`，防止破坏 `chatSafeHideMode === "visibility"` 隐藏行语义。
 */
export function buildStripBadgesCss() {
  return `/* F046: 精简公屏用户名前缀徽章（严格豁免消息正文表情 img） */
:where(.webcast-chatroom___item) :where(
  img[src*="user_grade_level"],
  img[src*="grade_icon"],
  img[src*="pay_grade"],
  img[src*="fansclub"],
  img[src*="fans_club"],
  img[src*="badge"],
  img[src*="medal"],
  img[src*="honor"],
  img[src*="honour"],
  img[src*="admin"],
  img[src*="noble"],
  img[src*="privilege"],
  img[src*="mystery"],
  img[src*="level_v"],
  img[src*="club_level"],
  img[src*="active_level"],
  img[src*="ecom_"],
  [data-e2e*="badge" i],
  [class*="badge" i],
  [class*="fansclub" i],
  [class*="fans-club" i],
  [class*="medal" i],
  [class*="grade-icon" i],
  [class*="level-icon" i],
  [class*="user-tag" i],
  [style*="fansclub" i],
  [style*="user_grade_level" i]
),
:where(.webcast-chatroom___item) :where(:not(.webcast-chatroom___content-with-emoji-text)) > img:where(
  :not(.webcast-chatroom___content-with-emoji-emoji):not([class*="emoji" i]):not([class*="gift" i]):not([src*="emoji" i]):not([src*="emoticon" i]):not([src*="gift" i]):not([alt^="["])
) {
  display: none !important;
}

.webcast-chatroom___item .webcast-chatroom___content-with-emoji-text img,
.webcast-chatroom___item [class*="content-with-emoji"] img,
.webcast-chatroom___item img.webcast-chatroom___content-with-emoji-emoji,
.webcast-chatroom___item img[alt^="["][alt$="]"] {
  display: inline-block !important;
}`;
}

/**
 * F047：隐藏右侧顶部观众榜与房间活动条，让公屏聊天列表纵向拉满。
 *
 * 根因修复（2026 抖音右栏 DOM）：
 * `[data-e2e="live-room-audience"]` 位于 `#chatroom` 内部一个使用 Webpack 随机哈希类名的 236px 顶部兄弟容器中
 * （例如 `#chatroom > div.<hash> > [236px 榜单容器, .webcast-chatroom]`），仅隐藏 `[data-e2e="live-room-audience"]`
 * 无法让外层 236px 榜单容器塌缩。此处使用纯结构 `:has()` 选择器（零硬编码哈希类名）精准折叠顶部观众/榜单兄弟容器，
 * 并通过多重 `:not(...)` / `:not(:has(...))` 守卫严格保护 `.webcast-chatroom`、`.webcast-chatroom___list`、
 * `.webcast-chatroom___input-container` 与 `[contenteditable="true"]` 绝不被误隐藏。
 */
export function buildExpandChatHeightCss() {
  const safeGuard =
    ":not(.webcast-chatroom)" +
    ":not(.webcast-chatroom___list)" +
    ":not(.webcast-chatroom___input-container)" +
    ':not([contenteditable="true"])' +
    ":not(:has(.webcast-chatroom))" +
    ":not(:has(.webcast-chatroom___list))" +
    ":not(:has(.webcast-chatroom___input-container))" +
    ':not(:has([contenteditable="true"]))';

  return `/* F047: 隐藏右侧观众榜 / 活动横幅并纵向拉高公屏列表（结构 :has() 零哈希类名） */
#chatroom > :has([data-e2e="live-room-audience"])${safeGuard},
#chatroom > * > :has([data-e2e="live-room-audience"])${safeGuard},
#chatroom > * > * > :has([data-e2e="live-room-audience"])${safeGuard},
#RightBackgroundLayout > :has([data-e2e="live-room-audience"])${safeGuard},
#RightBackgroundLayout > * > :has([data-e2e="live-room-audience"])${safeGuard},
#RightBackgroundLayout > * > * > :has([data-e2e="live-room-audience"])${safeGuard},
#chatroom > :has([data-e2e="live-room-rank"])${safeGuard},
#chatroom > * > :has([data-e2e="live-room-rank"])${safeGuard},
#RightBackgroundLayout > :has([data-e2e="live-room-rank"])${safeGuard},
#RightBackgroundLayout > * > :has([data-e2e="live-room-rank"])${safeGuard},
#RightBackgroundLayout [data-e2e="live-room-audience"],
#chatroom [data-e2e="live-room-audience"],
#RightBackgroundLayout [data-e2e="live-room-rank"],
#chatroom [data-e2e="live-room-rank"],
#RightBackgroundLayout [data-e2e*="rank" i],
#chatroom [data-e2e*="rank" i],
#RightBackgroundLayout [data-e2e*="activity-banner" i],
#chatroom [data-e2e*="activity-banner" i],
#RightBackgroundLayout [class*="ranklist" i],
#chatroom [class*="ranklist" i],
#RightBackgroundLayout [class*="rank-list" i],
#chatroom [class*="rank-list" i],
#RightBackgroundLayout [class*="AudienceRank"],
#chatroom [class*="AudienceRank"],
#RightBackgroundLayout [class*="ChatRoomRank"],
#chatroom [class*="ChatRoomRank"],
#RightBackgroundLayout [class*="room-banner" i],
#chatroom [class*="room-banner" i],
#RightBackgroundLayout [class*="activity-banner" i],
#chatroom [class*="activity-banner" i],
.webcast-chatroom___rank,
.webcast-chatroom___top-banner,
#RankListLayout,
#AudienceRankLayout {
  display: none !important;
}

#RightBackgroundLayout .webcast-chatroom,
#chatroom .webcast-chatroom,
#RightBackgroundLayout .webcast-chatroom :has(.webcast-chatroom___list):not(.webcast-chatroom___input-container):not(.webcast-chatroom___list),
#chatroom .webcast-chatroom :has(.webcast-chatroom___list):not(.webcast-chatroom___input-container):not(.webcast-chatroom___list) {
  flex: 1 1 0% !important;
  min-height: 0 !important;
  max-height: none !important;
}

#RightBackgroundLayout .webcast-chatroom___list:not([data-dyex-bottom-entry="1"]):not(.webcast-chatroom___list ~ .webcast-chatroom___list),
#chatroom .webcast-chatroom___list:not([data-dyex-bottom-entry="1"]):not(.webcast-chatroom___list ~ .webcast-chatroom___list) {
  flex: 1 1 0% !important;
  min-height: 0 !important;
  max-height: none !important;
}`;
}

/**
 * F051：隐藏底部独立进场条（`.webcast-chatroom___bottom-message` / 第二列表 `chatLists[1]`）。
 */
export function buildHideBottomEntryBarCss() {
  return `/* F051: 隐藏公屏底部独立进场飘条区 */
.webcast-chatroom___bottom-message,
.webcast-chatroom___enter-done,
.webcast-chatroom___list ~ .webcast-chatroom___list,
.webcast-chatroom___list[data-dyex-bottom-entry="1"] {
  display: none !important;
}`;
}

/**
 * 虚拟列表安全折叠隐藏 CSS（兼容抖音 `MessageVirtualList` 的 `ResizeObserver`）：
 * - 对主列表 `.webcast-chatroom___item[${attrName}="1"]` 施加不可见 1px 折叠（绝不写 `display: none` 或 `display: block`），
 *   使父槽 `div[data-index]` 维持 `offsetHeight === 1`（`> 0`），让 `ResizeObserver` 正常收敛行高并补渲染底部真实消息；
 * - 对非虚拟化的底部独立进场飘条保留 `display: none !important` 以维持 0px 占位；
 * - 全部规则统一受 `:root:not([data-dyex-safe-hide="visibility"])` 门控，不干扰 `visibility` 占位模式。
 */
export function buildVirtualSafeCollapseCss(attrName, comment = "") {
  const attr = String(attrName || "").trim();
  if (!attr) return "";
  const cleanComment = String(comment || "")
    .replace(/\*\//g, "* /")
    .trim();
  const header = cleanComment ? `/* ${cleanComment} */\n` : "";
  const gate = ':root:not([data-dyex-safe-hide="visibility"])';

  return `${header}${gate} .webcast-chatroom___item[${attr}="1"] {
  height: 1px !important;
  min-height: 0 !important;
  max-height: 1px !important;
  box-sizing: border-box !important;
  padding: 0 !important;
  margin: 0 !important;
  border: 0 !important;
  overflow: hidden !important;
  line-height: 0 !important;
  font-size: 0 !important;
  opacity: 0 !important;
  visibility: hidden !important;
  pointer-events: none !important;
  user-select: none !important;
  background: transparent !important;
  box-shadow: none !important;
}

${gate} .webcast-chatroom___bottom-message .webcast-chatroom___item[${attr}="1"],
${gate} .webcast-chatroom___item.webcast-chatroom___bottom_message[${attr}="1"],
${gate} .webcast-chatroom___list ~ .webcast-chatroom___list .webcast-chatroom___item[${attr}="1"] {
  display: none !important;
}`;
}

/**
 * F051：安全隐藏模式 CSS（`"collapse"` 虚拟列表安全 1px 折叠 vs `"visibility"` 保留原生 display 与行高防虚拟列表滚动抖动）。
 * 折叠规则统一由 `:root:not([data-dyex-safe-hide="visibility"])` 门控，因此 `visibility` 模式下无需强写
 * `display: block !important`，完整保留 `.webcast-chatroom___item` 原生 flex/block 排版。
 */
export function buildSafeHideModeCss(mode = "collapse", { includeSpamRule = false } = {}) {
  if (mode === "visibility") {
    return `/* F051: 虚拟列表安全占位隐藏（保留原生 display 与行高防滚动抖动，绝不调用 .remove()） */
.webcast-chatroom___item[data-dyex-purify-spam="1"],
.webcast-chatroom___item[data-dyex-blocked="1"],
.webcast-chatroom___item[data-dyex-hidden="1"] {
  visibility: hidden !important;
  pointer-events: none !important;
  user-select: none !important;
}`;
  }
  if (!includeSpamRule) return "";
  return buildVirtualSafeCollapseCss(
    "data-dyex-purify-spam",
    "F051: 点赞/分享/关注及加分/亲密度流水虚拟列表安全折叠隐藏（绝不调用 .remove()）"
  );
}

/**
 * 规范化右侧聊天栏宽度配置（Issue #4）：
 * - `0` / 空值 / 非正数 / 布尔值 / 非有限值统一归一为 `0`（跟随页面默认宽度）；
 * - 正数按 1px 连续精度四舍五入并钳位至 `[CHAT_WIDTH_MIN, CHAT_WIDTH_MAX]`（240–600px，不吸附档位）。
 */
export function normalizeChatWidth(raw) {
  if (raw === undefined || raw === null || raw === "" || typeof raw === "boolean") {
    return CHAT_WIDTH_DEFAULT;
  }
  if (typeof raw === "string" && !raw.trim()) {
    return CHAT_WIDTH_DEFAULT;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) {
    return CHAT_WIDTH_DEFAULT;
  }
  const rounded = Math.round(n);
  return Math.min(CHAT_WIDTH_MAX, Math.max(CHAT_WIDTH_MIN, rounded));
}

/**
 * 计算当前视口/容器下的安全拖拽宽度上下界（优先保护左侧播放器，避免窄窗口空拉或溢出）。
 */
export function computeChatWidthDragBounds({
  viewportWidth = 1920,
  containerWidth = 0,
  leftMinWidth = 736,
  gapWidth = 0,
  sideAreaWidth = 0,
  minWidth = CHAT_WIDTH_MIN,
  maxWidth = CHAT_WIDTH_MAX,
} = {}) {
  const safeMin = Math.max(120, Math.round(Number.isFinite(Number(minWidth)) ? Number(minWidth) : CHAT_WIDTH_MIN));
  const safeHardMax = Math.max(safeMin, Math.round(Number.isFinite(Number(maxWidth)) ? Number(maxWidth) : CHAT_WIDTH_MAX));

  let effectiveMax = safeHardMax;

  const vw = Number(viewportWidth);
  if (Number.isFinite(vw) && vw > 0) {
    effectiveMax = Math.min(effectiveMax, Math.floor(vw * 0.45));
  }

  const cw = Number(containerWidth);
  const lMin = Number.isFinite(Number(leftMinWidth)) && Number(leftMinWidth) > 0 ? Number(leftMinWidth) : 0;
  const gap = Number.isFinite(Number(gapWidth)) && Number(gapWidth) > 0 ? Number(gapWidth) : 0;
  const side = Number.isFinite(Number(sideAreaWidth)) && Number(sideAreaWidth) > 0 ? Number(sideAreaWidth) : 0;
  if (Number.isFinite(cw) && cw > 0 && lMin > 0) {
    effectiveMax = Math.min(effectiveMax, Math.floor(cw - lMin - gap - side));
  }

  return {
    min: safeMin,
    max: Math.max(safeMin, effectiveMax),
  };
}

/**
 * 根据指针水平位移计算右侧聊天栏连续目标宽度（1px 精度、不吸附档位）：
 * - 向右拖动（`currentClientX > startClientX`）使右侧聊天栏变窄；
 * - 向左拖动（`currentClientX < startClientX`）使右侧聊天栏变宽。
 */
export function computeDraggedChatWidth({
  startWidth,
  startClientX,
  currentClientX,
  bounds = { min: CHAT_WIDTH_MIN, max: CHAT_WIDTH_MAX },
} = {}) {
  const min = Number.isFinite(Number(bounds?.min)) ? Math.round(Number(bounds.min)) : CHAT_WIDTH_MIN;
  const max = Math.max(
    min,
    Number.isFinite(Number(bounds?.max)) ? Math.round(Number(bounds.max)) : CHAT_WIDTH_MAX
  );
  const baseW = Number(startWidth);
  const sx = Number(startClientX);
  const cx = Number(currentClientX);
  if (!Number.isFinite(baseW) || !Number.isFinite(sx) || !Number.isFinite(cx)) {
    return { width: min, rawWidth: min, clamped: "min" };
  }
  const rawWidth = Math.round(baseW + (sx - cx));
  if (rawWidth <= min) {
    return { width: min, rawWidth, clamped: rawWidth < min ? "min" : null };
  }
  if (rawWidth >= max) {
    return { width: max, rawWidth, clamped: rawWidth > max ? "max" : null };
  }
  return { width: rawWidth, rawWidth, clamped: null };
}

/**
 * 计算聊天栏左边缘拖拽手柄的视口固定定位矩形；聊天栏折叠或不可见时返回 `visible: false`。
 */
export function computeResizerHandleRect({
  chatRect,
  viewport = { width: 1920, height: 1080 },
  handleWidth = CHAT_RESIZER_HANDLE_WIDTH,
  minChatWidth = 20,
  minChatHeight = 60,
} = {}) {
  const hw = Math.max(4, Math.round(Number(handleWidth) || CHAT_RESIZER_HANDLE_WIDTH));
  const vw = Math.max(0, toNum(viewport?.width, 0));
  const vh = Math.max(0, toNum(viewport?.height, 0));
  const chat = normalizeRect(chatRect);

  if (
    vw <= 0 ||
    vh <= 0 ||
    chat.width < minChatWidth ||
    chat.height < minChatHeight ||
    chat.right <= 0 ||
    chat.left >= vw ||
    chat.bottom <= 0 ||
    chat.top >= vh
  ) {
    return { visible: false, left: 0, top: 0, width: hw, height: 0 };
  }

  const top = Math.max(0, Math.round(chat.top));
  const bottom = Math.min(vh, Math.round(chat.bottom));
  const height = Math.max(0, bottom - top);
  if (height < minChatHeight) {
    return { visible: false, left: 0, top: 0, width: hw, height: 0 };
  }

  const left = clamp(Math.round(chat.left - hw / 2), 0, Math.max(0, vw - hw));
  return { visible: true, left, top, width: hw, height };
}

/**
 * Issue #4：生成右侧聊天栏自定义宽度 CSS（零哈希类名）：
 * - `0`（默认）返回空串，对原页面零注入、零影响；
 * - 严格守卫折叠态（`#chatroom` 隐藏时不命中），避免破坏全屏自动折叠或手动折叠；
 * - 保留抖音原生 `--layout-side-area-width` 侧边抽屉偏移；
 * - 使用 `flex-shrink: 1` + `min-width: 240px` + `min(<width>, 45vw)`，在窄窗口下优先保护左侧播放器，
 *   不产生整页水平滚动条；
 * - 同步解除 `#chatroom > div` 的 `min-width: 300px` 锁死，并保护公屏列表与底部输入栏不溢出。
 */
export function buildChatWidthCss(rawWidth = CHAT_WIDTH_DEFAULT) {
  const width = normalizeChatWidth(rawWidth);
  if (width === CHAT_WIDTH_DEFAULT) return "";

  const activeRightBar =
    "#RightBackgroundLayout:has(> #chatroom)" +
    ':not(:has(> #chatroom[style*="display: none" i]))' +
    ':not(:has(> #chatroom[style*="display:none" i]))';

  return `/* Issue #4: 自定义右侧聊天栏宽度（零哈希类名，保留折叠态、侧边抽屉偏移与窄视口保护） */
${activeRightBar} {
  --dyex-chat-width: clamp(${CHAT_WIDTH_MIN}px, min(${width}px, 45vw), ${CHAT_WIDTH_MAX}px);
  width: calc(var(--dyex-chat-width) + var(--layout-side-area-width, 0px)) !important;
  flex-grow: 0 !important;
  flex-shrink: 1 !important;
  flex-basis: calc(var(--dyex-chat-width) + var(--layout-side-area-width, 0px)) !important;
  min-width: calc(${CHAT_WIDTH_MIN}px + var(--layout-side-area-width, 0px)) !important;
  max-width: calc(var(--dyex-chat-width) + var(--layout-side-area-width, 0px)) !important;
}

${activeRightBar} > #chatroom > div {
  min-width: 0 !important;
}

#RightBackgroundLayout .webcast-chatroom,
#RightBackgroundLayout .webcast-chatroom___list,
#RightBackgroundLayout .webcast-chatroom___input-container {
  max-width: 100% !important;
  box-sizing: border-box !important;
}

#RightBackgroundLayout .webcast-chatroom___input-container,
#RightBackgroundLayout .webcast-chatroom___input-container .editor-kit-container,
#RightBackgroundLayout .webcast-chatroom___input-container [contenteditable="true"] {
  min-width: 0 !important;
}

#RightBackgroundLayout .webcast-chatroom___item {
  max-width: 100% !important;
  overflow-wrap: anywhere;
}`;
}

/**
 * 按当前配置合成 `ChatPurify` 全部 Light DOM CSS。
 */
export function buildChatPurifyCss({
  chatStripBadges = false,
  chatExpandHeight = false,
  chatWidth = CHAT_WIDTH_DEFAULT,
  chatHideBottomEntryBar = false,
  chatHideLikeShare = false,
  chatHideScoreIntimacy = false,
  chatSafeHideMode = "collapse",
} = {}) {
  const parts = [];
  if (chatStripBadges) parts.push(buildStripBadgesCss());
  if (chatExpandHeight) parts.push(buildExpandChatHeightCss());
  const widthCss = buildChatWidthCss(chatWidth);
  if (widthCss) parts.push(widthCss);
  if (chatHideBottomEntryBar) parts.push(buildHideBottomEntryBarCss());
  const hideCss = buildSafeHideModeCss(chatSafeHideMode, {
    includeSpamRule: !!(chatHideLikeShare || chatHideScoreIntimacy),
  });
  if (hideCss) parts.push(hideCss);
  return parts.join("\n\n");
}
