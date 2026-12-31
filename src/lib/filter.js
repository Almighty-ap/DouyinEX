/** 弹幕过滤规则（纯函数，便于单测） */

/** 解析关键词配置：每行一条；/regex/ 形式视为正则，否则按子串匹配 */
export function parseKeywords(raw) {
  return String(raw || "")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => {
      const m = s.match(/^\/(.+)\/([gimsuy]*)$/);
      if (m) {
        try {
          return { type: "re", re: new RegExp(m[1], m[2].replace("g", "")) };
        } catch {
          /* 非法正则退化为子串 */
        }
      }
      return { type: "str", text: s };
    });
}

export function matchKeywords(text, rules) {
  for (const r of rules) {
    if (r.type === "re" ? r.re.test(text) : text.includes(r.text)) return true;
  }
  return false;
}

/** 从用户等级图片地址提取等级，如 new_user_grade_level_v1_9.png → 9 */
export function parseLevelFromSrc(src) {
  const m = String(src || "").match(/user_grade_level_v\d+_(\d+)/);
  return m ? Number(m[1]) : null;
}

/**
 * 聊天条目是否值得挂 +1 / 收藏：空正文与「xx 来了」进场提示都不挂。
 * 送礼流水按 DOM 结构另判（见 Chat/Shield.js 的 isGiftMessage）。
 */
export function isActionableChatText(text) {
  const t = String(text == null ? "" : text).trim();
  return !!t && !/来了$/.test(t);
}

/** 重复弹幕检测：窗口内同一内容出现过则判定重复 */
export function createRepeatFilter(windowMs = 10000, max = 200) {
  const seen = new Map();
  const limit = Number.isFinite(max) && max > 0 ? Math.floor(max) : 200;

  function isRepeat(text, now = Date.now()) {
    const key = String(text == null ? "" : text).trim();
    if (!key) return false;
    for (const [k, t] of seen) {
      if (now - t > windowMs) seen.delete(k);
    }
    const hit = seen.has(key);
    if (hit) seen.delete(key);
    seen.set(key, now);
    while (seen.size > limit) {
      const oldest = seen.keys().next().value;
      seen.delete(oldest);
    }
    return hit;
  }

  isRepeat.reset = () => {
    seen.clear();
  };

  return isRepeat;
}

function hasWhitespacePrefixBefore(full, suffix) {
  if (!full || !suffix || full.length <= suffix.length) return false;
  if (!full.endsWith(suffix)) return false;
  return /\s/.test(full[full.length - suffix.length - 1]);
}

function isCompletedOwnerLine(full, contentKey) {
  if (!full || !contentKey || full === contentKey) return false;
  const m = full.match(/^[^：:]+[：:]\s*(?:\0)?(.+)$/);
  return !!m && m[1].trim() === contentKey;
}

function isSameMessageLine(prevKey, nextKey, contentKey = "") {
  if (!prevKey || !nextKey) return false;
  if (prevKey === nextKey) return true;
  if (hasWhitespacePrefixBefore(nextKey, prevKey)) return true;
  if (hasWhitespacePrefixBefore(prevKey, nextKey)) return true;
  if (contentKey && prevKey === contentKey && isCompletedOwnerLine(nextKey, contentKey)) {
    return true;
  }
  return false;
}

/**
 * DOM 级重复弹幕追踪器（纯 Node 可测）：
 * - 记录 10s 窗口内每个正文唯一放行的 winner（固定首次放行时间戳，不因拦截或移位续期）；
 * - 兼容 React 虚拟列表槽位复用平移、卸载重挂载、单节点非正文渐进渲染与 rescanAll 重扫，防止已放行弹幕自我误杀清屏；
 * - 同一非空 msgId 终身幂等；同用户 10s 内并发连发两条相同弹幕时仍精准拦截第二条。
 */
export function createDomRepeatTracker({
  windowMs = 10000,
  max = 400,
  getOwnerKey = null,
  getNow = () => Date.now(),
} = {}) {
  const seenLimit = Number.isFinite(max) && max > 0 ? Math.floor(max) : 400;
  const msgIdLimit = seenLimit * 2;
  const seen = new Map(); // contentKey -> { ts, ownerEl, ownerKey, ownerMsgId }
  const msgIdState = new Map(); // msgId -> boolean (blocked)
  let itemState = new WeakMap(); // Element -> { content, ownerKey, msgId, blocked }

  function rememberMsgId(msgId, blocked) {
    if (!msgId || msgIdState.has(msgId)) return;
    msgIdState.set(msgId, blocked);
    while (msgIdState.size > msgIdLimit) {
      msgIdState.delete(msgIdState.keys().next().value);
    }
  }

  function recordDecision(item, canTrackEl, contentKey, lineKey, normMsgId, blocked) {
    if (canTrackEl) {
      itemState.set(item, {
        content: contentKey,
        ownerKey: lineKey,
        msgId: normMsgId,
        blocked,
      });
    }
    if (normMsgId) rememberMsgId(normMsgId, blocked);
  }

  function pruneSeen(now) {
    for (const [k, entry] of seen) {
      if (now - entry.ts > windowMs) seen.delete(k);
    }
    while (seen.size > seenLimit) {
      seen.delete(seen.keys().next().value);
    }
  }

  function isOwnerStillHolding(entry, currentItem, contentKey) {
    const ownerEl = entry.ownerEl;
    if (!ownerEl || ownerEl === currentItem) return false;
    if (ownerEl.isConnected === false) return false;
    if (typeof getOwnerKey !== "function") return true;
    let liveKey = "";
    try {
      liveKey = String(getOwnerKey(ownerEl) ?? "").trim();
    } catch {
      return false;
    }
    if (!liveKey) return false;
    return isSameMessageLine(entry.ownerKey, liveKey, contentKey);
  }

  function forgetItem(item) {
    if (item && (typeof item === "object" || typeof item === "function")) {
      itemState.delete(item);
    }
  }

  function shouldBlock(item, { content, ownerKey, msgId = "", now = getNow() } = {}) {
    const contentKey = String(content == null ? "" : content).trim();
    const canTrackEl = !!item && (typeof item === "object" || typeof item === "function");
    if (!contentKey) {
      if (canTrackEl) itemState.delete(item);
      return false;
    }

    const lineKey = String(ownerKey == null ? contentKey : ownerKey).trim() || contentKey;
    const normMsgId = String(msgId == null ? "" : msgId).trim();

    // 1. 稳定 msgId 终身幂等快路径
    if (normMsgId && msgIdState.has(normMsgId)) {
      const blocked = msgIdState.get(normMsgId);
      if (!blocked) {
        const entry = seen.get(contentKey);
        if (entry && entry.ownerMsgId === normMsgId) {
          if (canTrackEl) entry.ownerEl = item;
          entry.ownerKey = lineKey;
        }
      }
      if (canTrackEl) {
        itemState.set(item, {
          content: contentKey,
          ownerKey: lineKey,
          msgId: normMsgId,
          blocked,
        });
      }
      return blocked;
    }

    // 2. 同节点幂等快路径（防渐进渲染/徽章晚加载/rescanAll 自我判重翻转）
    if (canTrackEl) {
      const prev = itemState.get(item);
      if (
        prev &&
        prev.content === contentKey &&
        !(prev.msgId && normMsgId && prev.msgId !== normMsgId) &&
        isSameMessageLine(prev.ownerKey, lineKey, contentKey)
      ) {
        if (!prev.blocked) {
          const entry = seen.get(contentKey);
          if (entry && entry.ownerEl === item) {
            entry.ownerKey = lineKey;
            if (normMsgId && !entry.ownerMsgId) entry.ownerMsgId = normMsgId;
          }
        }
        const effectiveMsgId = normMsgId || prev.msgId;
        itemState.set(item, {
          content: contentKey,
          ownerKey: lineKey,
          msgId: effectiveMsgId,
          blocked: prev.blocked,
        });
        if (normMsgId) rememberMsgId(normMsgId, prev.blocked);
        return prev.blocked;
      }
    }

    // 3. 清理过期与超容条目（FIFO）
    pruneSeen(now);

    const entry = seen.get(contentKey);
    if (!entry) {
      seen.set(contentKey, {
        ts: now,
        ownerEl: canTrackEl ? item : null,
        ownerKey: lineKey,
        ownerMsgId: normMsgId,
      });
      while (seen.size > seenLimit) {
        seen.delete(seen.keys().next().value);
      }
      recordDecision(item, canTrackEl, contentKey, lineKey, normMsgId, false);
      return false;
    }

    // 4. 命中窗口内已有 winner：按 msgId 或行归属 + 原槽位实时存续区分“真重复”与“移位/重挂载”
    if (entry.ownerMsgId && normMsgId) {
      if (entry.ownerMsgId === normMsgId) {
        if (canTrackEl) entry.ownerEl = item;
        entry.ownerKey = lineKey;
        recordDecision(item, canTrackEl, contentKey, lineKey, normMsgId, false);
        return false;
      }
      recordDecision(item, canTrackEl, contentKey, lineKey, normMsgId, true);
      return true;
    }

    if (!isSameMessageLine(entry.ownerKey, lineKey, contentKey)) {
      recordDecision(item, canTrackEl, contentKey, lineKey, normMsgId, true);
      return true;
    }

    if (isOwnerStillHolding(entry, item, contentKey)) {
      recordDecision(item, canTrackEl, contentKey, lineKey, normMsgId, true);
      return true;
    }

    // 原 ownerEl 已移位覆写或断开卸载：当前 item 承接原放行消息所有权
    if (canTrackEl) entry.ownerEl = item;
    entry.ownerKey = lineKey;
    if (normMsgId && !entry.ownerMsgId) entry.ownerMsgId = normMsgId;
    recordDecision(item, canTrackEl, contentKey, lineKey, normMsgId, false);
    return false;
  }

  function reset() {
    seen.clear();
    msgIdState.clear();
    itemState = new WeakMap();
  }

  return { shouldBlock, forgetItem, reset };
}
