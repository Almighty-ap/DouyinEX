/**
 * 抖音直播流地址解析（纯函数，零 DOM/GM 依赖，便于毫秒级单测）。
 *
 * 支持双数据真源（修复 BUG-2）：
 * 1. `/webcast/room/web/enter/` JSON 响应对象（SPA 切房主真源，由 earlyHooks 被动捕获）
 * 2. 页面 SSR 流式数据 `window.__pace_f`：按 `"roomInfo"` / `"roomStore"` / 当前 `webRid`
 *    上下文精准定位，严禁盲目 `lastIndexOf("stream_url")` 误取尾部推荐/侧边栏房间流。
 */

export const QUALITY_ORDER = ["FULL_HD1", "HD1", "SD2", "SD1"];

export const QUALITY_LABEL = {
  FULL_HD1: "原画",
  HD1: "超清",
  SD2: "高清",
  SD1: "标清",
};

const SDK_TIER_TO_QUALITY = [
  ["origin", "FULL_HD1"],
  ["uhd", "HD1"],
  ["hd", "SD2"],
  ["sd", "SD1"],
];

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function normalizeWebRid(webRid) {
  if (webRid === null || webRid === undefined) return null;
  const s = String(webRid).trim();
  return s || null;
}

function skipWhitespace(text, idx) {
  let i = idx;
  while (i < text.length && /\s/.test(text[i])) i++;
  return i;
}

/** 从 start（必须指向 `{`）按花括号配对解析完整 JSON 对象，返回 `{ obj, start, end }` 或 null */
function parseBracedObjectAt(text, start) {
  if (text[start] !== "{") return null;
  let depth = 0;
  let inStr = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
    } else if (c === "{") {
      depth++;
    } else if (c === "}" && --depth === 0) {
      try {
        return { obj: JSON.parse(text.slice(start, i + 1)), start, end: i };
      } catch {
        return null;
      }
    }
  }
  return null;
}

/** 从文本中按花括号配对截取 key 对应的 JSON 对象（忽略字符串内的括号） */
export function extractJsonObject(text, key, fromIndex = 0) {
  if (typeof text !== "string" || !key) return null;
  const marker = `"${key}":`;
  let cursor = Math.max(0, fromIndex);
  while (cursor < text.length) {
    const idx = text.indexOf(marker, cursor);
    if (idx === -1) return null;
    const objStart = skipWhitespace(text, idx + marker.length);
    if (text[objStart] === "{") {
      const parsed = parseBracedObjectAt(text, objStart);
      if (parsed) return parsed.obj;
    }
    cursor = idx + marker.length;
  }
  return null;
}

/** 提取文本中所有 `"key": { ... }` JSON 对象及位置信息 */
export function extractAllJsonObjects(text, key) {
  if (typeof text !== "string" || !key) return [];
  const marker = `"${key}":`;
  const results = [];
  let cursor = 0;
  while (cursor < text.length) {
    const idx = text.indexOf(marker, cursor);
    if (idx === -1) break;
    const objStart = skipWhitespace(text, idx + marker.length);
    if (text[objStart] === "{") {
      const parsed = parseBracedObjectAt(text, objStart);
      if (parsed) {
        results.push({ ...parsed, keyPos: idx });
      }
    }
    cursor = idx + marker.length;
  }
  return results;
}

/** 将 __pace_f 数组拼成可检索文本 */
export function paceToText(pace) {
  if (typeof pace === "string") return pace;
  if (!Array.isArray(pace)) return "";
  return pace
    .map((item) => {
      if (typeof item === "string") return item;
      return Array.isArray(item) && typeof item[1] === "string" ? item[1] : "";
    })
    .join("");
}

function cleanUrlMap(raw) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string" && v.trim()) out[k] = v.trim();
  }
  return out;
}

function parseSdkStreamData(streamUrl) {
  const sdk = streamUrl?.live_core_sdk_data;
  if (!isPlainObject(sdk)) return null;

  let rawData = sdk.pull_data?.stream_data;
  if (!rawData && isPlainObject(sdk.pull_datas)) {
    for (const entry of Object.values(sdk.pull_datas)) {
      if (entry?.stream_data) {
        rawData = entry.stream_data;
        break;
      }
    }
  }
  if (!rawData) return null;

  let parsed = rawData;
  if (typeof rawData === "string") {
    try {
      parsed = JSON.parse(rawData);
    } catch {
      return null;
    }
  }
  return isPlainObject(parsed?.data) ? parsed.data : null;
}

/** 将 stream_url 对象规范化为 `{ flv, hls }`，若无可用流返回 null */
export function normalizeStreamUrl(streamUrl) {
  if (!isPlainObject(streamUrl)) return null;
  const flv = cleanUrlMap(streamUrl.flv_pull_url);
  const hls = cleanUrlMap(streamUrl.hls_pull_url_map);

  const sdkData = parseSdkStreamData(streamUrl);
  if (sdkData) {
    for (const [sdkTier, qualityKey] of SDK_TIER_TO_QUALITY) {
      const main = sdkData[sdkTier]?.main;
      if (!isPlainObject(main)) continue;
      if (!flv[qualityKey] && typeof main.flv === "string" && main.flv.trim()) {
        flv[qualityKey] = main.flv.trim();
      }
      if (!hls[qualityKey] && typeof main.hls === "string" && main.hls.trim()) {
        hls[qualityKey] = main.hls.trim();
      }
    }
  }

  if (!Object.keys(flv).length && !Object.keys(hls).length) return null;
  return { flv, hls };
}

/** 仅从主房间路径提取 stream_url，绝不误入推荐/侧边栏列表 */
function extractPrimaryStreamUrl(obj) {
  if (!isPlainObject(obj)) return null;
  const candidates = [
    obj.room?.stream_url,
    obj.roomInfo?.room?.stream_url,
    obj.roomInfo?.stream_url,
    obj.data?.data?.[0]?.stream_url,
    obj.data?.room?.stream_url,
    obj.data?.stream_url,
    Array.isArray(obj.data) ? obj.data[0]?.stream_url : null,
    obj.stream_url,
    obj.flv_pull_url || obj.hls_pull_url_map || obj.live_core_sdk_data ? obj : null,
  ];
  for (const cand of candidates) {
    const normalized = normalizeStreamUrl(cand);
    if (normalized) return normalized;
  }
  return null;
}

/**
 * 收集单个房间上下文对象的身份标识（区分显式 web_rid 与内部 room_id），
 * 仅检查当前房间字段，严禁遍历推荐/相关房间数组。
 */
export function collectRoomContextIds(obj) {
  const explicitWebRids = new Set();
  const allIds = new Set();

  const add = (set, val) => {
    const s = normalizeWebRid(val);
    if (s) {
      set.add(s);
      allIds.add(s);
    }
  };

  const inspectWebRid = (node) => {
    if (!isPlainObject(node)) return;
    add(explicitWebRids, node.web_rid);
    add(explicitWebRids, node.webRid);
    add(explicitWebRids, node.unique_id);
  };

  const inspectRoomId = (node) => {
    if (!isPlainObject(node)) return;
    add(allIds, node.enter_room_id);
    add(allIds, node.roomId);
    add(allIds, node.room_id);
    add(allIds, node.id_str);
  };

  const containers = [
    obj,
    obj?.roomInfo,
    obj?.room,
    obj?.roomInfo?.room,
    obj?.data,
    Array.isArray(obj?.data?.data) ? obj.data.data[0] : null,
  ];
  for (const node of containers) {
    inspectWebRid(node);
    inspectRoomId(node);
  }

  const owners = [
    obj?.anchor,
    obj?.owner,
    obj?.user,
    obj?.roomInfo?.anchor,
    obj?.roomInfo?.owner,
    obj?.room?.owner,
    obj?.roomInfo?.room?.owner,
  ];
  for (const owner of owners) {
    inspectWebRid(owner);
  }

  return { explicitWebRids, allIds };
}

/** 扫描文本中所有花括号配对范围（尊重 JSON 字符串与转义） */
function buildBracePairs(text) {
  const stack = [];
  const pairs = [];
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (c === "\\") i++;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') {
      inStr = true;
    } else if (c === "{") {
      stack.push(i);
    } else if (c === "}" && stack.length > 0) {
      const open = stack.pop();
      pairs.push({ open, close: i });
    }
  }
  return pairs;
}

/** 当缺少 roomInfo/roomStore 外壳时，按 web_rid 所在最小封闭 JSON 对象精准定位流 */
function findByWebRidContext(text, rid, extractFn) {
  const re = /"(?:web_rid|webRid|enter_room_id)"\s*:\s*"?([^",\s}]+)"?/g;
  const matchPositions = [];
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[1] === rid) matchPositions.push(m.index);
  }
  if (!matchPositions.length) return null;

  const pairs = buildBracePairs(text);
  // 从后向前优先取最新上下文（适配 SPA 追加块）
  for (let idx = matchPositions.length - 1; idx >= 0; idx--) {
    const pos = matchPositions[idx];
    const enclosing = pairs
      .filter((p) => p.open < pos && p.close > pos)
      .sort((a, b) => a.close - a.open - (b.close - b.open));

    const maxLevels = Math.min(enclosing.length, 3);
    for (let lvl = 0; lvl < maxLevels; lvl++) {
      const span = enclosing[lvl];
      let obj;
      try {
        obj = JSON.parse(text.slice(span.open, span.close + 1));
      } catch {
        continue;
      }
      const ids = collectRoomContextIds(obj);
      if (!ids.allIds.has(rid)) continue;
      const result = extractFn(obj, "paceF-fallback");
      if (result) return result;
    }
  }
  return null;
}

/**
 * 共享的单遍 `__pace_f` 作用域解析引擎（供 `stream.js` 与 `streamData.js` 复用，避免重复 `paceToText` 与 JSON 扫描）。
 * `extractFromObject(obj, source)` 由调用方决定提取旧版 `{ flv, hls }` 或富结构 `StreamBundle`。
 */
export function resolveScopedPaceFStream(chunks, webRid, extractFromObject, { onDirectObject = null } = {}) {
  if (typeof extractFromObject !== "function") return null;
  if (isPlainObject(chunks)) {
    return onDirectObject ? onDirectObject(chunks) : extractFromObject(chunks, "direct");
  }

  const text = paceToText(chunks);
  if (!text) return null;

  const rid = normalizeWebRid(webRid);
  const roomInfos = extractAllJsonObjects(text, "roomInfo");
  const roomStores = extractAllJsonObjects(text, "roomStore");

  if (rid) {
    // 1. 优先命中匹配当前 webRid 的 roomInfo（最新优先）
    for (let i = roomInfos.length - 1; i >= 0; i--) {
      const { obj } = roomInfos[i];
      if (!collectRoomContextIds(obj).allIds.has(rid)) continue;
      const res = extractFromObject(obj, "paceF");
      if (res) return res;
    }

    // 2. 其次命中匹配当前 webRid 的 roomStore（处理 webRid 位于 roomInfo 兄弟字段的情形）
    for (let i = roomStores.length - 1; i >= 0; i--) {
      const { obj } = roomStores[i];
      if (!collectRoomContextIds(obj).allIds.has(rid)) continue;
      const res = extractFromObject(obj, "paceF");
      if (res) return res;
    }

    // 3. 无 roomInfo/roomStore 匹配时，按 web_rid 最小封闭对象定位
    const byRid = findByWebRidContext(text, rid, extractFromObject);
    if (byRid) return byRid;

    // 4. 若所有 roomInfo/roomStore 均未标注显式 web_rid（最小夹具兼容），安全回退；
    //    若存在任何显式且与当前 rid 冲突的 web_rid，则返回 null 防止跨房串流！
    const fallbackContexts = [...roomInfos.slice().reverse(), ...roomStores.slice().reverse()];
    if (fallbackContexts.length > 0) {
      const hasExplicitRid = fallbackContexts.some(
        ({ obj }) => collectRoomContextIds(obj).explicitWebRids.size > 0
      );
      if (hasExplicitRid) return null;
      for (const { obj } of fallbackContexts) {
        const res = extractFromObject(obj, "paceF");
        if (res) return res;
      }
      return null;
    }

    // 若文本中声明了其他房间的 web_rid 且全部不匹配，同样拒绝误取他房流
    if (/"(?:web_rid|webRid)"\s*:/.test(text)) {
      return null;
    }
  } else {
    // 未提供 webRid：优先取最新有效 roomInfo / roomStore，天然忽略尾部推荐/侧边栏房间流
    for (let i = roomInfos.length - 1; i >= 0; i--) {
      const res = extractFromObject(roomInfos[i].obj, "paceF");
      if (res) return res;
    }
    for (let i = roomStores.length - 1; i >= 0; i--) {
      const res = extractFromObject(roomStores[i].obj, "paceF");
      if (res) return res;
    }
  }

  // 兜底：无 roomInfo/roomStore 外壳的极简文本，按顺序取首个有效 stream_url
  const allStreams = extractAllJsonObjects(text, "stream_url");
  for (const item of allStreams) {
    const res = extractFromObject(item.obj, "paceF-fallback");
    if (res) return res;
  }
  return null;
}

/** 直接解析 `/webcast/room/web/enter/` JSON 响应对象（兼容 earlyHooks 缓存包装 `{ webRid, payload }`） */
export function parseStreamsFromRoomEnter(input) {
  if (!isPlainObject(input)) return null;
  const payload = isPlainObject(input.payload) ? input.payload : input;
  return extractPrimaryStreamUrl(payload);
}

/**
 * 上下文作用域流提取（FIX BUG-2）：
 * - 支持直接传入 `/webcast/room/web/enter/` JSON 对象或 earlyHooks 缓存条目；
 * - 传入 `__pace_f` 时优先匹配 `"roomInfo"` / `"roomStore"` 及当前 `webRid` 上下文，
 *   避免误抓尾部推荐直播间或旧房间残留流。
 */
export function extractStreamFromPaceF(chunks, webRid = null) {
  return resolveScopedPaceFStream(
    chunks,
    webRid,
    (obj) => extractPrimaryStreamUrl(obj),
    { onDirectObject: parseStreamsFromRoomEnter }
  );
}

/** 向后兼容别名 */
export const parseStreamFromPaceF = extractStreamFromPaceF;

/** 解析出 { flv: {FULL_HD1: url,...}, hls: {...} }，失败返回 null */
export function parseStreams(paceOrPayload, webRid = null) {
  return extractStreamFromPaceF(paceOrPayload, webRid);
}

/** 按清晰度从高到低挑选可用档位，type: "flv" | "hls" */
export function pickUrl(streams, type = "flv", quality = null) {
  if (!streams) return null;
  const map = streams[type] || {};
  if (quality && map[quality]) return { quality, url: map[quality] };
  for (const q of QUALITY_ORDER) {
    if (map[q]) return { quality: q, url: map[q] };
  }
  return null;
}

/** 列出所有可用档位 */
export function listQualities(streams, type = "flv") {
  const map = (streams && streams[type]) || {};
  return QUALITY_ORDER.filter((q) => map[q]).map((q) => ({
    quality: q,
    label: QUALITY_LABEL[q],
    url: map[q],
  }));
}
