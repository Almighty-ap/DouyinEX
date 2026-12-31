/**
 * 抖音直播流深度解析、外置播放器命令生成与平滑追帧状态机（纯函数，零 DOM/GM 依赖）。
 *
 * 供 `StreamPro` (F033)、`AudioLine` (F034)、`SyncTimePro` (F014) 共享，并支持毫秒级纯 Node 单测。
 * 仅只读复用 `src/lib/stream.js` 的 SSR 回退能力。
 */

import { resolveScopedPaceFStream } from "./stream.js";

export const STREAM_QUALITY_ORDER = Object.freeze([
  "origin",
  "uhd",
  "hd",
  "sd",
  "ld",
  "ao",
]);

export const STREAM_QUALITY_LABELS = Object.freeze({
  origin: "原画",
  uhd: "蓝光/超清",
  hd: "高清",
  sd: "标清",
  ld: "流畅",
  ao: "纯音频",
});

export const STREAM_LINES = Object.freeze(["main", "backup"]);

export const STREAM_LINE_LABELS = Object.freeze({
  main: "主线 main",
  backup: "备线 backup",
});

export const LEGACY_KEY_TO_SDK_KEY = Object.freeze({
  FULL_HD1: "origin",
  ORIGIN: "origin",
  HD1: "uhd",
  UHD: "uhd",
  SD2: "hd",
  HD: "hd",
  SD1: "sd",
  SD: "sd",
  LD: "ld",
  AO: "ao",
  AUDIO: "ao",
});

export const CATCHUP_START_THRESHOLD_SEC = 3.0;
export const CATCHUP_STOP_THRESHOLD_SEC = 1.0;
export const CATCHUP_RATE = 1.25;
export const NORMAL_RATE = 1.0;

const RATE_EPSILON = 0.01;
const DEFAULT_REFERER = "https://live.douyin.com/";
export const PLAYER_SWITCH_METHODS = Object.freeze([
  "seamlessSwitch",
  "playStream",
  "switchURL",
  "switchSrc",
]);

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function normalizeStr(v) {
  if (typeof v !== "string") return "";
  return v.trim();
}

function normalizeWebRid(webRid) {
  if (webRid === null || webRid === undefined) return null;
  const s = String(webRid).trim();
  return s || null;
}

/** 校验并清理流 URL（仅允许 http/https，移除控制字符） */
export function sanitizeStreamUrl(url) {
  if (typeof url !== "string") return "";
  const cleaned = url.replace(/[\r\n\t\x00-\x1f\x7f]+/g, "").trim();
  if (!/^https?:\/\/\S+$/i.test(cleaned)) return "";
  return cleaned;
}

/** 规范化视频编码标识（兼容 ByteDance bytevc0/bytevc1 与标准 H264/H265/AV1） */
export function normalizeVCodec(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (!s) return null;
  if (s === "h265" || s === "h.265" || s === "hevc" || s === "hev1" || s === "hvc1" || s === "bytevc1") {
    return "H265";
  }
  if (s === "h264" || s === "h.264" || s === "avc" || s === "avc1" || s === "bytevc0") {
    return "H264";
  }
  if (s === "av1" || s === "av01") {
    return "AV1";
  }
  return raw.trim().toUpperCase();
}

/** 规范化清晰度档位键名（兼容 SDK 键与旧版 FULL_HD1/HD1/SD2/SD1 键） */
export function normalizeQualityKey(rawKey) {
  if (typeof rawKey !== "string") return "";
  const trimmed = rawKey.trim();
  if (!trimmed) return "";
  const upper = trimmed.toUpperCase();
  if (LEGACY_KEY_TO_SDK_KEY[upper]) return LEGACY_KEY_TO_SDK_KEY[upper];
  const lower = trimmed.toLowerCase();
  if (STREAM_QUALITY_ORDER.includes(lower)) return lower;
  return lower;
}

export function getQualityLabel(qualityKey) {
  const key = normalizeQualityKey(qualityKey);
  return STREAM_QUALITY_LABELS[key] || String(qualityKey || key);
}

/** 排序档位：已知档位按 origin → uhd → hd → sd → ld → ao，其余扩展档位排在 ao 之前按字母序 */
export function sortQualityKeys(keys) {
  const unique = Array.from(new Set((keys || []).filter(Boolean)));
  const rank = (k) => {
    const idx = STREAM_QUALITY_ORDER.indexOf(k);
    if (idx !== -1) {
      // 把 ao 固定放最后，未知视频档位排在 ld 与 ao 之间
      return k === "ao" ? 1000 : idx;
    }
    return 500;
  };
  return unique.sort((a, b) => {
    const diff = rank(a) - rank(b);
    return diff !== 0 ? diff : a.localeCompare(b);
  });
}

/** 解析单条线路内的 sdk_params JSON 字符串或对象 */
export function parseSdkParams(raw) {
  let obj = null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        if (isPlainObject(parsed)) obj = parsed;
      } catch {}
    }
  } else if (isPlainObject(raw)) {
    obj = raw;
  }

  if (!obj) {
    return {
      vcodec: null,
      resolution: null,
      bitrate: null,
      fps: null,
      gop: null,
      raw: null,
    };
  }

  const rawCodec = obj.VCodec ?? obj.vcodec ?? obj.video_codec ?? obj.codec ?? "";
  const vcodec = normalizeVCodec(typeof rawCodec === "string" ? rawCodec : String(rawCodec || ""));

  const resolution =
    typeof obj.resolution === "string" && obj.resolution.trim()
      ? obj.resolution.trim()
      : typeof obj.Resolution === "string" && obj.Resolution.trim()
        ? obj.Resolution.trim()
        : null;

  const rawBitrate = obj.vbitrate ?? obj.VBitrate ?? obj.bitrate ?? obj.Bitrate;
  const bitrateNum = Number(rawBitrate);
  const bitrate = Number.isFinite(bitrateNum) && bitrateNum > 0 ? bitrateNum : null;

  const rawFps = obj.fps ?? obj.FPS ?? obj.frame_rate;
  const fpsNum = Number(rawFps);
  const fps = Number.isFinite(fpsNum) && fpsNum > 0 ? fpsNum : null;

  const rawGop = obj.gop ?? obj.GOP;
  const gopNum = Number(rawGop);
  const gop = Number.isFinite(gopNum) && gopNum > 0 ? gopNum : null;

  return {
    vcodec,
    resolution,
    bitrate,
    fps,
    gop,
    raw: obj,
  };
}

function parseLineEntry(rawLine) {
  if (!isPlainObject(rawLine)) return null;
  const flv = sanitizeStreamUrl(rawLine.flv || "");
  const hls = sanitizeStreamUrl(rawLine.hls || "");
  const cmaf = sanitizeStreamUrl(rawLine.cmaf || "");
  const lls = sanitizeStreamUrl(rawLine.lls || "");

  if (!flv && !hls && !cmaf && !lls) return null;

  const params = parseSdkParams(rawLine.sdk_params ?? rawLine.sdkParams);
  return {
    flv: flv || null,
    hls: hls || null,
    cmaf: cmaf || null,
    lls: lls || null,
    vcodec: params.vcodec,
    resolution: params.resolution,
    bitrate: params.bitrate,
    fps: params.fps,
    gop: params.gop,
    sdkParams: params.raw,
  };
}

/**
 * 深度解析 `live_core_sdk_data.pull_data.stream_data` JSON 字符串（或已解析对象）。
 * 提取全档位（origin/uhd/hd/sd/ld/ao）、main/backup 双线路、FLV/HLS 与 sdk_params.VCodec。
 */
export function parseStreamDataJson(rawStreamData) {
  if (!rawStreamData) return null;
  let parsed = rawStreamData;
  if (typeof rawStreamData === "string") {
    const trimmed = rawStreamData.trim();
    if (!trimmed) return null;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return null;
    }
  }
  if (!isPlainObject(parsed)) return null;

  const tierMap = isPlainObject(parsed.data) ? parsed.data : parsed;
  if (!isPlainObject(tierMap)) return null;

  const qualities = {};
  let hasBackupLine = false;

  for (const [rawKey, rawTier] of Object.entries(tierMap)) {
    if (!isPlainObject(rawTier)) continue;
    // 跳过明显非档位的元数据字段（如 common）
    if (rawKey === "common" && !rawTier.main && !rawTier.backup) continue;

    const key = normalizeQualityKey(rawKey);
    if (!key) continue;

    const lines = {};
    for (const lineKey of STREAM_LINES) {
      const entry = parseLineEntry(rawTier[lineKey]);
      if (entry) {
        lines[lineKey] = entry;
        if (lineKey === "backup") hasBackupLine = true;
      }
    }

    if (!lines.main && !lines.backup) continue;

    qualities[key] = {
      key,
      rawKey,
      label: getQualityLabel(key),
      isAudioOnly: key === "ao",
      lines,
    };
  }

  const orderedQualities = sortQualityKeys(Object.keys(qualities));
  if (!orderedQualities.length) return null;

  return {
    common: isPlainObject(parsed.common) ? parsed.common : null,
    qualities,
    orderedQualities,
    hasBackupLine,
  };
}

function mergeLegacyMapsIntoQualities(qualities, flvMap, hlsMap) {
  const fill = (rawMap, proto) => {
    if (!isPlainObject(rawMap)) return;
    for (const [rawKey, rawUrl] of Object.entries(rawMap)) {
      const url = sanitizeStreamUrl(rawUrl);
      if (!url) continue;
      const key = normalizeQualityKey(rawKey);
      if (!key) continue;

      if (!qualities[key]) {
        qualities[key] = {
          key,
          rawKey,
          label: getQualityLabel(key),
          isAudioOnly: key === "ao",
          lines: {},
        };
      }
      if (!qualities[key].lines.main) {
        qualities[key].lines.main = {
          flv: null,
          hls: null,
          cmaf: null,
          lls: null,
          vcodec: null,
          resolution: null,
          bitrate: null,
          fps: null,
          gop: null,
          sdkParams: null,
        };
      }
      if (!qualities[key].lines.main[proto]) {
        qualities[key].lines.main[proto] = url;
      }
    }
  };

  fill(flvMap, "flv");
  fill(hlsMap, "hls");
}

function extractDefaultQuality(pullDataNode, streamUrl) {
  const sdkKey =
    pullDataNode?.options?.default_quality?.sdk_key ||
    pullDataNode?.options?.default_quality?.sdkKey ||
    streamUrl?.default_resolution ||
    null;
  if (!sdkKey) return null;
  return normalizeQualityKey(String(sdkKey)) || null;
}

function buildStreamFingerprint(parsedStream) {
  if (!parsedStream) return "";
  const parts = [];
  for (const qKey of parsedStream.orderedQualities) {
    const q = parsedStream.qualities[qKey];
    parts.push(
      `${qKey}:${q?.lines?.main?.flv || q?.lines?.main?.hls || ""}|${q?.lines?.backup?.flv || q?.lines?.backup?.hls || ""}`
    );
  }
  return parts.join(";");
}

function buildAudioOnlySummary(streams) {
  for (const s of streams) {
    const ao = s?.qualities?.ao;
    if (ao && (ao.lines?.main || ao.lines?.backup)) {
      return {
        streamId: s.id,
        main: ao.lines.main || null,
        backup: ao.lines.backup || null,
      };
    }
  }
  return null;
}

/**
 * 解析完整 `stream_url` 对象（涵盖 `live_core_sdk_data.pull_data`、`pull_datas` 双流与传统 `flv_pull_url`/`hls_pull_url_map`）。
 */
export function parseStreamUrlObject(streamUrl, meta = {}) {
  if (!isPlainObject(streamUrl)) return null;

  const sdk = isPlainObject(streamUrl.live_core_sdk_data)
    ? streamUrl.live_core_sdk_data
    : null;

  const streams = [];
  const seenFingerprints = new Set();

  // 1. 解析主 pull_data
  if (sdk?.pull_data?.stream_data) {
    const parsedPrimary = parseStreamDataJson(sdk.pull_data.stream_data);
    if (parsedPrimary) {
      const fp = buildStreamFingerprint(parsedPrimary);
      if (fp) seenFingerprints.add(fp);
      streams.push({
        id: "primary",
        label: "主画面",
        defaultQuality: extractDefaultQuality(sdk.pull_data, streamUrl),
        qualities: parsedPrimary.qualities,
        orderedQualities: parsedPrimary.orderedQualities,
        hasBackupLine: parsedPrimary.hasBackupLine,
        common: parsedPrimary.common,
      });
    }
  }

  // 2. 解析双流/多机位 pull_datas（支持对象字典与数组）
  const rawPullDatas = sdk?.pull_datas;
  if (isPlainObject(rawPullDatas) || Array.isArray(rawPullDatas)) {
    const entries = Array.isArray(rawPullDatas)
      ? rawPullDatas.map((item, idx) => [String(item?.stream_id || idx + 1), item])
      : Object.entries(rawPullDatas);

    let extraIndex = streams.length;
    for (const [streamKey, entry] of entries) {
      if (!isPlainObject(entry) || !entry.stream_data) continue;
      const parsed = parseStreamDataJson(entry.stream_data);
      if (!parsed) continue;
      const fp = buildStreamFingerprint(parsed);
      if (fp && seenFingerprints.has(fp)) continue;
      if (fp) seenFingerprints.add(fp);

      extraIndex += 1;
      const isFirst = streams.length === 0;
      const readableLabel = isFirst
        ? "主画面"
        : entry.name || entry.label || `辅画面 #${extraIndex}`;

      streams.push({
        id: String(streamKey || `stream_${extraIndex}`),
        label: String(readableLabel),
        defaultQuality: extractDefaultQuality(entry, streamUrl),
        qualities: parsed.qualities,
        orderedQualities: parsed.orderedQualities,
        hasBackupLine: parsed.hasBackupLine,
        common: parsed.common,
      });
    }
  }

  // 3. 回填传统 flv_pull_url / hls_pull_url_map（不覆写更丰富的 SDK main/backup）
  const hasLegacy =
    (isPlainObject(streamUrl.flv_pull_url) && Object.keys(streamUrl.flv_pull_url).length > 0) ||
    (isPlainObject(streamUrl.hls_pull_url_map) && Object.keys(streamUrl.hls_pull_url_map).length > 0);

  if (streams.length === 0 && hasLegacy) {
    const qualities = {};
    mergeLegacyMapsIntoQualities(qualities, streamUrl.flv_pull_url, streamUrl.hls_pull_url_map);
    const orderedQualities = sortQualityKeys(Object.keys(qualities));
    if (orderedQualities.length) {
      streams.push({
        id: "primary",
        label: "主画面",
        defaultQuality: extractDefaultQuality(null, streamUrl),
        qualities,
        orderedQualities,
        hasBackupLine: false,
        common: null,
      });
    }
  } else if (streams.length > 0 && hasLegacy) {
    mergeLegacyMapsIntoQualities(
      streams[0].qualities,
      streamUrl.flv_pull_url,
      streamUrl.hls_pull_url_map
    );
    streams[0].orderedQualities = sortQualityKeys(Object.keys(streams[0].qualities));
  }

  if (!streams.length) return null;

  const primary = streams[0];
  return {
    source: meta.source || "sdk",
    webRid: normalizeWebRid(meta.webRid),
    roomId: meta.roomId ? String(meta.roomId) : null,
    roomTitle: normalizeStr(meta.roomTitle || "") || null,
    anchorName: normalizeStr(meta.anchorName || "") || null,
    capturedAt: typeof meta.capturedAt === "number" ? meta.capturedAt : null,
    defaultQuality: primary.defaultQuality,
    qualities: primary.qualities,
    orderedQualities: primary.orderedQualities,
    hasBackupLine: streams.some((s) => s.hasBackupLine),
    hasDualStream: streams.length > 1,
    streams,
    audioOnly: buildAudioOnlySummary(streams),
  };
}

function findPrimaryStreamUrlAndMeta(obj) {
  if (!isPlainObject(obj)) return null;

  const roomNode =
    obj.room ||
    obj.roomInfo?.room ||
    (Array.isArray(obj.data?.data) ? obj.data.data[0] : null) ||
    obj.data?.room ||
    (Array.isArray(obj.data) ? obj.data[0] : null) ||
    null;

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

  let streamUrl = null;
  for (const cand of candidates) {
    if (isPlainObject(cand)) {
      streamUrl = cand;
      break;
    }
  }
  if (!streamUrl) return null;

  const webRid =
    normalizeWebRid(obj.webRid) ||
    normalizeWebRid(obj.web_rid) ||
    normalizeWebRid(obj.roomInfo?.web_rid) ||
    normalizeWebRid(obj.roomInfo?.webRid) ||
    normalizeWebRid(obj.data?.web_rid) ||
    normalizeWebRid(roomNode?.web_rid) ||
    null;

  const roomId =
    normalizeWebRid(roomNode?.id_str) ||
    normalizeWebRid(obj.data?.enter_room_id) ||
    normalizeWebRid(obj.roomInfo?.roomId) ||
    null;

  const roomTitle =
    normalizeStr(roomNode?.title || obj.roomInfo?.title || "") || null;

  const anchorName =
    normalizeStr(
      obj.data?.user?.nickname ||
        roomNode?.owner?.nickname ||
        obj.roomInfo?.anchor?.nickname ||
        obj.anchor?.nickname ||
        ""
    ) || null;

  return {
    streamUrl,
    webRid,
    roomId,
    roomTitle,
    anchorName,
  };
}

/**
 * 解析 `/webcast/room/web/enter/` JSON 响应、earlyHooks 缓存条目、roomInfo 或原始 stream_url / stream_data 字符串。
 */
export function parseRoomEnterStreamData(input, overrideMeta = {}) {
  if (!input) return null;

  // 允许直接传入 stream_data JSON 字符串
  if (typeof input === "string") {
    const parsed = parseStreamDataJson(input);
    if (!parsed) return null;
    return parseStreamUrlObject(
      { live_core_sdk_data: { pull_data: { stream_data: input } } },
      { source: "sdk", ...overrideMeta }
    );
  }

  if (!isPlainObject(input)) return null;

  const isCacheWrapper = isPlainObject(input.payload);
  const payload = isCacheWrapper ? input.payload : input;
  const capturedAt =
    overrideMeta.capturedAt ??
    (typeof input.capturedAt === "number" ? input.capturedAt : null);
  const outerWebRid = normalizeWebRid(overrideMeta.webRid ?? input.webRid);

  const found = findPrimaryStreamUrlAndMeta(payload);
  if (found) {
    return parseStreamUrlObject(found.streamUrl, {
      source: overrideMeta.source || "roomEnter",
      webRid: outerWebRid || found.webRid,
      roomId: found.roomId,
      roomTitle: found.roomTitle,
      anchorName: found.anchorName,
      capturedAt,
    });
  }

  // 兼容直接传入 { common, data: { origin: { main, backup } } }
  if (isPlainObject(payload.data) && !Array.isArray(payload.data)) {
    const directSdk = parseStreamDataJson(payload);
    if (directSdk) {
      return parseStreamUrlObject(
        { live_core_sdk_data: { pull_data: { stream_data: payload } } },
        {
          source: overrideMeta.source || "sdk",
          webRid: outerWebRid,
          capturedAt,
        }
      );
    }
  }

  return null;
}

/** 将 `src/lib/stream.js` 的旧版 `{ flv, hls }` 转换为统一 `StreamBundle` */
export function convertLegacyStreamsToBundle(legacyStreams, meta = {}) {
  if (!isPlainObject(legacyStreams)) return null;
  const hasFlv = isPlainObject(legacyStreams.flv) && Object.keys(legacyStreams.flv).length > 0;
  const hasHls = isPlainObject(legacyStreams.hls) && Object.keys(legacyStreams.hls).length > 0;
  if (!hasFlv && !hasHls) return null;

  return parseStreamUrlObject(
    {
      flv_pull_url: legacyStreams.flv || {},
      hls_pull_url_map: legacyStreams.hls || {},
    },
    {
      source: meta.source || "paceF-fallback",
      webRid: meta.webRid,
      capturedAt: meta.capturedAt ?? null,
    }
  );
}

/**
 * 从页面 SSR `window.__pace_f` 单遍深度提取流（复用 `stream.js` 的作用域解析引擎，
 * 提取 `live_core_sdk_data` 双线/VCodec/ao 及传统 `flv_pull_url`/`hls_pull_url_map`，零重复扫描）。
 */
export function extractRichStreamFromPaceF(chunks, webRid = null) {
  const rid = normalizeWebRid(webRid);
  return resolveScopedPaceFStream(
    chunks,
    rid,
    (obj, source) => parseRoomEnterStreamData(obj, { source, webRid: rid }),
    {
      onDirectObject: (directObj) => parseRoomEnterStreamData(directObj, { webRid: rid }),
    }
  );
}

/**
 * 统一解析入口：优先 `liveRoomEnter` / `cachedRoomEnter`，未命中时无缝回退 `paceF`。
 */
export function resolveStreamBundle({
  liveRoomEnter = null,
  cachedRoomEnter = null,
  paceF = null,
  webRid = null,
} = {}) {
  const rid = normalizeWebRid(webRid);

  const tryEnter = (entry, sourceLabel) => {
    if (!entry) return null;
    if (rid && entry.webRid && normalizeWebRid(entry.webRid) !== rid) {
      return null;
    }
    return parseRoomEnterStreamData(entry, { source: sourceLabel, webRid: rid });
  };

  const fromLive = tryEnter(liveRoomEnter, "roomEnter");
  if (fromLive) return fromLive;

  const fromCache = tryEnter(cachedRoomEnter, "roomEnter");
  if (fromCache) return fromCache;

  if (paceF) {
    return extractRichStreamFromPaceF(paceF, rid);
  }
  return null;
}

/**
 * 按画面（双流）、清晰度档位、CDN 线路（main/backup）与协议（flv/hls）挑选目标流。
 */
export function pickStreamVariant(
  bundle,
  {
    streamId = null,
    quality = null,
    line = "main",
    protocol = "flv",
    fallbackLine = true,
    fallbackProtocol = true,
  } = {}
) {
  if (!isPlainObject(bundle) || !Array.isArray(bundle.streams) || !bundle.streams.length) {
    return null;
  }

  const stream =
    (streamId && bundle.streams.find((s) => s.id === streamId)) || bundle.streams[0];
  if (!stream || !stream.orderedQualities?.length) return null;

  const requestedQuality = quality ? normalizeQualityKey(quality) : null;
  let chosenQuality =
    (requestedQuality && stream.qualities[requestedQuality] && requestedQuality) ||
    (stream.defaultQuality && stream.qualities[stream.defaultQuality] && stream.defaultQuality) ||
    stream.orderedQualities.find((q) => q !== "ao") ||
    stream.orderedQualities[0];

  const tier = stream.qualities[chosenQuality];
  if (!tier) return null;

  const reqLine = line === "backup" ? "backup" : "main";
  const altLine = reqLine === "main" ? "backup" : "main";

  let chosenLine = reqLine;
  let lineFallback = false;
  if (!tier.lines?.[reqLine]) {
    if (fallbackLine && tier.lines?.[altLine]) {
      chosenLine = altLine;
      lineFallback = true;
    } else {
      return null;
    }
  }

  const lineObj = tier.lines[chosenLine];
  if (!lineObj) return null;

  const reqProto = protocol === "hls" ? "hls" : "flv";
  const altProto = reqProto === "flv" ? "hls" : "flv";

  let chosenProto = reqProto;
  let protocolFallback = false;
  let url = lineObj[reqProto] || null;
  if (!url) {
    if (fallbackProtocol && lineObj[altProto]) {
      chosenProto = altProto;
      url = lineObj[altProto];
      protocolFallback = true;
    } else {
      return null;
    }
  }

  return {
    streamId: stream.id,
    streamLabel: stream.label,
    quality: chosenQuality,
    qualityLabel: tier.label,
    isAudioOnly: !!tier.isAudioOnly,
    line: chosenLine,
    lineLabel: STREAM_LINE_LABELS[chosenLine] || chosenLine,
    lineFallback,
    protocol: chosenProto,
    protocolFallback,
    url,
    flv: lineObj.flv || null,
    hls: lineObj.hls || null,
    vcodec: lineObj.vcodec || null,
    resolution: lineObj.resolution || null,
    bitrate: lineObj.bitrate || null,
    fps: lineObj.fps || null,
  };
}

/** 提取纯音频 `ao` 流地址（优先指定线路与 FLV，回退备线与 HLS） */
export function getAudioOnlyStream(bundle, preferredLine = "main") {
  if (!isPlainObject(bundle)) return null;
  const aoSummary = bundle.audioOnly || null;
  const order = preferredLine === "backup" ? ["backup", "main"] : ["main", "backup"];

  const pickFromMap = (linesObj) => {
    if (!isPlainObject(linesObj)) return null;
    for (const lineKey of order) {
      const entry = linesObj[lineKey];
      if (!entry) continue;
      const url = entry.flv || entry.hls || null;
      if (!url) continue;
      return {
        line: lineKey,
        protocol: entry.flv ? "flv" : "hls",
        url,
        flv: entry.flv || null,
        hls: entry.hls || null,
        vcodec: entry.vcodec || null,
        sdkParams: entry.sdkParams || null,
      };
    }
    return null;
  };

  if (aoSummary) {
    const picked = pickFromMap(aoSummary);
    if (picked) return picked;
  }

  const tier = bundle.qualities?.ao;
  if (tier?.lines) {
    return pickFromMap(tier.lines);
  }
  return null;
}

/**
 * 探测 xgplayer/抖音播放器 proxy 原型链上所有已验证的切流候选方法
 * （按实测原型优先级：`seamlessSwitch` / `playStream` / `switchURL` / `switchSrc`；
 * 严禁误采不可靠的播放列表方法 `playNext`）。
 */
export function detectPlayerSwitchMethods(proxy) {
  if (!proxy || typeof proxy !== "object") return [];
  const targets = [proxy];
  const pushTarget = (getter) => {
    try {
      const t = getter();
      if (t && typeof t === "object" && !targets.includes(t)) {
        targets.push(t);
      }
    } catch {}
  };
  pushTarget(() => proxy.player);
  pushTarget(() => proxy._player);

  const found = [];
  for (const target of targets) {
    for (const name of PLAYER_SWITCH_METHODS) {
      try {
        const fn = target[name];
        if (typeof fn === "function") {
          found.push({ name, target, fn });
        }
      } catch {}
    }
  }
  return found;
}

/**
 * 探测 xgplayer/抖音播放器 proxy 是否暴露已验证的切流方法
 * （`seamlessSwitch` / `playStream` / `switchURL` / `switchSrc`，排除不可靠的 `playNext`）。
 */
export function detectPlayerSwitchMethod(proxy) {
  const list = detectPlayerSwitchMethods(proxy);
  return list.length > 0 ? list[0] : null;
}

function normalizeUrlOriginPath(url) {
  const clean = sanitizeStreamUrl(url);
  if (!clean) return "";
  try {
    const parsed = new URL(clean);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return clean.split(/[?#]/)[0];
  }
}

function isUrlMatchingAudioOnly(currentUrl, beforeUrl, targetUrl) {
  const cur = sanitizeStreamUrl(currentUrl);
  if (!cur) return false;
  const tgt = sanitizeStreamUrl(targetUrl);
  const prev = sanitizeStreamUrl(beforeUrl);

  if (tgt && cur === tgt) return true;
  if (tgt && normalizeUrlOriginPath(cur) === normalizeUrlOriginPath(tgt)) return true;
  if (cur !== prev && /(?:^|[/_.-])ao(?:[._/?&#-]|$)/i.test(cur)) return true;
  return false;
}

/**
 * 校验 Tier 1 代理切流是否真实生效为纯音频 `ao`（零 DOM 依赖，纯 Node 可测）：
 * 1. 先检查媒体健康度（出现 `error` 或 `readyState < 2` 判定失败）；
 * 2. 必须命中至少一项正向证据：
 *    - `proxy-url-ao`：播放器当前 URL 已切换为目标 `ao` 流；
 *    - `video-dimensions-zero`：`videoWidth/videoHeight` 归零且切换前有画面（或媒体已就绪）；
 *    - `video-tracks-dropped`：活跃视频轨从 `>0` 降为 `0`；
 *    - `video-frames-stopped`：播放时间推进（>= 0.4s）且未暂停，但 `decodedFrames` 停止增长。
 */
export function verifyAudioOnlySwitch(before = {}, after = {}, targetUrl = "") {
  const b = isPlainObject(before) ? before : {};
  const a = isPlainObject(after) ? after : {};

  if (a.error) {
    return { verified: false, healthy: false, reason: "media-error", signals: [] };
  }

  const hasReadyState = a.readyState !== null && a.readyState !== undefined && Number.isFinite(Number(a.readyState));
  if (hasReadyState && Number(a.readyState) < 2) {
    return { verified: false, healthy: false, reason: "not-ready", signals: [] };
  }

  const signals = [];

  if (isUrlMatchingAudioOnly(a.proxyUrl, b.proxyUrl, targetUrl)) {
    signals.push("proxy-url-ao");
  }

  const beforeHasDims = (Number(b.videoWidth) || 0) > 0 || (Number(b.videoHeight) || 0) > 0;
  const afterZeroDims =
    a.videoWidth !== null &&
    a.videoWidth !== undefined &&
    Number(a.videoWidth) === 0 &&
    (a.videoHeight === null || a.videoHeight === undefined || Number(a.videoHeight) === 0);
  if (afterZeroDims && (beforeHasDims || (hasReadyState && Number(a.readyState) >= 2))) {
    signals.push("video-dimensions-zero");
  }

  const beforeTracks =
    b.videoTrackCount !== null && b.videoTrackCount !== undefined ? Number(b.videoTrackCount) : NaN;
  const afterTracks =
    a.videoTrackCount !== null && a.videoTrackCount !== undefined ? Number(a.videoTrackCount) : NaN;
  if (Number.isFinite(beforeTracks) && beforeTracks > 0 && Number.isFinite(afterTracks) && afterTracks === 0) {
    signals.push("video-tracks-dropped");
  }

  const beforeFrames =
    b.decodedFrames !== null && b.decodedFrames !== undefined ? Number(b.decodedFrames) : NaN;
  const afterFrames =
    a.decodedFrames !== null && a.decodedFrames !== undefined ? Number(a.decodedFrames) : NaN;
  const beforeTime =
    b.currentTime !== null && b.currentTime !== undefined ? Number(b.currentTime) : NaN;
  const afterTime =
    a.currentTime !== null && a.currentTime !== undefined ? Number(a.currentTime) : NaN;
  if (
    !a.paused &&
    Number.isFinite(beforeFrames) &&
    Number.isFinite(afterFrames) &&
    afterFrames <= beforeFrames &&
    Number.isFinite(beforeTime) &&
    Number.isFinite(afterTime) &&
    afterTime - beforeTime >= 0.4
  ) {
    signals.push("video-frames-stopped");
  }

  if (signals.length === 0) {
    return { verified: false, healthy: true, reason: "unverified-no-change", signals: [] };
  }

  return { verified: true, healthy: true, reason: "verified", signals };
}

/** 生成 Windows 主推外置播放器 PotPlayer 协议链接 `potplayer://<url>` */
export function buildPotPlayerUrl(streamUrl) {
  const clean = sanitizeStreamUrl(streamUrl);
  if (!clean) return "";
  return `potplayer://${clean}`;
}

function escapeDoubleQuoted(str) {
  return String(str)
    .replace(/[\r\n\x00-\x1f\x7f]+/g, "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
}

function sanitizeReferer(referer) {
  const raw = typeof referer === "string" ? referer : DEFAULT_REFERER;
  const firstLine = raw.split(/[\r\n]/)[0] || "";
  const cleaned = firstLine.replace(/[\x00-\x1f\x7f"\\]+/g, "").trim();
  if (!cleaned || !/^https?:\/\//i.test(cleaned)) return DEFAULT_REFERER;
  return cleaned;
}

function sanitizeFilenameSegment(webRid) {
  const raw = webRid === null || webRid === undefined ? "" : String(webRid).trim();
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "");
  return cleaned ? cleaned.slice(0, 64) : "live";
}

/**
 * 生成带 `Referer` 头且正确转义的 FFmpeg 录制/拉流命令：
 * `ffmpeg -headers "Referer: https://live.douyin.com/\r\n" -i "<url>" -c copy "douyin_<webRid>.flv"`
 */
export function buildFfmpegCommand(streamUrl, opts = {}) {
  const cleanUrl = sanitizeStreamUrl(streamUrl);
  if (!cleanUrl) return "";

  const referer = sanitizeReferer(opts.referer);
  const safeRid = sanitizeFilenameSegment(opts.webRid);
  const escapedUrl = escapeDoubleQuoted(cleanUrl);

  let ext = typeof opts.ext === "string" ? opts.ext.trim().replace(/[^a-zA-Z0-9]/g, "") : "";
  if (!ext) {
    const isHls = opts.protocol === "hls" || /\.m3u8(?:$|\?)/i.test(cleanUrl);
    ext = isHls ? "ts" : "flv";
  }

  return `ffmpeg -headers "Referer: ${referer}\\r\\n" -i "${escapedUrl}" -c copy "douyin_${safeRid}.${ext}"`;
}

// ==================== F014 缓冲延迟计算与平滑追帧状态机 ====================

/** 判断当前播放器是否运行在 WebCodecs `MediaStream` 实时流模式 */
export function isMediaStreamVideo(videoLike, proxy = null) {
  try {
    if (videoLike && typeof videoLike === "object" && Boolean(videoLike.srcObject)) {
      return true;
    }
  } catch {}
  try {
    if (
      proxy &&
      typeof proxy === "object" &&
      typeof proxy.coreType === "string" &&
      proxy.coreType.toLowerCase() === "mediastream"
    ) {
      return true;
    }
  } catch {}
  return false;
}

function readProxyBufferedRange(proxy) {
  if (!proxy || typeof proxy !== "object") return null;
  let range;
  try {
    if (typeof proxy.getBufferedRange !== "function") return null;
    range = proxy.getBufferedRange();
  } catch {
    return null;
  }
  if (!Array.isArray(range) || range.length < 2) return null;
  const start = Number(range[0]);
  const end = Number(range[1]);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (end <= 0 || end <= start) return null;
  return { start, end };
}

/**
 * 计算当前缓冲延迟（单位秒）：
 * 1. 优先探测 `proxy?.getBufferedRange?.()` 返回的有效 `[start, end]` 区间；
 * 2. 回退读取 `video.buffered.end(len - 1) - currentTime`；
 * 3. 若处于 WebCodecs `MediaStream`（`video.srcObject` / `proxy.coreType === "mediastream"`）且无可读缓冲区间，
 *    标记 `isMediaStream: true` 以供 HUD 展示「实时流」而非 `--`。
 */
export function computeBufferLatency(videoLike, proxy = null) {
  const mediaStream = isMediaStreamVideo(videoLike, proxy);
  const currentTime =
    videoLike && typeof videoLike === "object" ? Number(videoLike.currentTime) : NaN;
  const hasFiniteCurrentTime = Number.isFinite(currentTime);

  // 1. 优先探测 `_player.proxy.getBufferedRange()`（实测 C5 原型方法）
  const proxyRange = readProxyBufferedRange(proxy);
  if (proxyRange && hasFiniteCurrentTime) {
    const latencySec = Math.max(0, proxyRange.end - currentTime);
    return {
      valid: true,
      latencySec,
      bufferedStart: proxyRange.start,
      bufferedEnd: proxyRange.end,
      currentTime,
      source: "proxy",
      isMediaStream: mediaStream,
    };
  }

  if (!videoLike || typeof videoLike !== "object") {
    return {
      valid: false,
      latencySec: null,
      bufferedEnd: null,
      currentTime: null,
      source: mediaStream ? "mediastream" : "none",
      isMediaStream: mediaStream,
    };
  }

  // 2. 回退读取 `<video>.buffered`
  const buffered = videoLike.buffered;
  if (!buffered || !Number.isFinite(buffered.length) || buffered.length <= 0) {
    return {
      valid: false,
      latencySec: null,
      bufferedEnd: null,
      currentTime: hasFiniteCurrentTime ? currentTime : null,
      source: mediaStream ? "mediastream" : "none",
      isMediaStream: mediaStream,
    };
  }

  let bufferedEnd;
  try {
    bufferedEnd = Number(buffered.end(buffered.length - 1));
  } catch {
    return {
      valid: false,
      latencySec: null,
      bufferedEnd: null,
      currentTime: hasFiniteCurrentTime ? currentTime : null,
      source: mediaStream ? "mediastream" : "none",
      isMediaStream: mediaStream,
    };
  }
  if (!Number.isFinite(bufferedEnd) || !hasFiniteCurrentTime) {
    return {
      valid: false,
      latencySec: null,
      bufferedEnd: null,
      currentTime: null,
      source: mediaStream ? "mediastream" : "none",
      isMediaStream: mediaStream,
    };
  }
  const latencySec = Math.max(0, bufferedEnd - currentTime);
  return {
    valid: true,
    latencySec,
    bufferedEnd,
    currentTime,
    source: "video",
    isMediaStream: mediaStream,
  };
}

/** 格式化缓冲延迟显示文案（如 `1.8s` / `实时流` / `--`） */
export function formatLatencyText(latencySec, opts = {}) {
  if (latencySec === null || latencySec === undefined || !Number.isFinite(Number(latencySec))) {
    return opts?.isMediaStream ? "实时流" : "--";
  }
  return `${Math.max(0, Number(latencySec)).toFixed(1)}s`;
}

/** 检测用户是否在 PlaybackControl 中设置了非 1.0x 手动倍速（兼容 settings 与 video.dataset.dyexPlaybackRate） */
export function detectUserConfiguredSpeed(settings, videoLike = null) {
  const datasetRate = videoLike?.dataset?.dyexPlaybackRate;
  if (datasetRate !== undefined && datasetRate !== null && String(datasetRate).trim() !== "") {
    const n = Number(datasetRate);
    if (Number.isFinite(n) && n > 0) return n;
  }
  if (!isPlainObject(settings)) return null;
  const candidates = [settings.playbackRate, settings.videoSpeed, settings.playbackSpeed];
  for (const v of candidates) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

/**
 * 平滑追帧纯状态机单步转移（带迟滞区间防止与 xgplayer GapService 震荡）：
 * - 延迟严格 `> 3.0s` 时切 `1.25x` 追帧；
 * - 延迟严格 `< 1.0s` 时恢复 `1.0x`；
 * - 迟滞区间 `[1.0s, 3.0s]` 保持当前状态（未追帧不触发，追帧中继续追至 < 1.0s）；
 * - 若用户通过 PlaybackControl 或手动选择了非 `1.0x` 倍速，礼让绝不覆写。
 */
export function stepSmoothCatchup(prevState = { active: false }, input = {}) {
  const active = !!prevState?.active;
  const enabled = !!input.enabled;
  const paused = !!input.paused;
  const startThreshold =
    Number.isFinite(Number(input.startThreshold))
      ? Number(input.startThreshold)
      : CATCHUP_START_THRESHOLD_SEC;
  const stopThreshold =
    Number.isFinite(Number(input.stopThreshold))
      ? Number(input.stopThreshold)
      : CATCHUP_STOP_THRESHOLD_SEC;
  const catchupRate =
    Number.isFinite(Number(input.catchupRate)) && Number(input.catchupRate) > 1
      ? Number(input.catchupRate)
      : CATCHUP_RATE;

  const rawRate = Number(input.currentRate);
  const currentRate = Number.isFinite(rawRate) && rawRate > 0 ? rawRate : NORMAL_RATE;

  const isNearNormal = Math.abs(currentRate - NORMAL_RATE) <= RATE_EPSILON;
  const isNearCatchup = Math.abs(currentRate - catchupRate) <= RATE_EPSILON;

  const userSpeed =
    input.userSpeed !== undefined && input.userSpeed !== null && Number.isFinite(Number(input.userSpeed))
      ? Number(input.userSpeed)
      : null;
  const hasManualUserSpeedSetting =
    userSpeed !== null && Math.abs(userSpeed - NORMAL_RATE) > RATE_EPSILON;

  // 1. 用户配置了非 1.0x 手动倍速：绝对不覆写
  if (hasManualUserSpeedSetting) {
    return { active: false, rate: null, changed: false, reason: "user-speed" };
  }

  // 2. 检测运行时手动倍速修改（不依赖特定设置键名）
  if (!active && !isNearNormal) {
    return { active: false, rate: null, changed: false, reason: "user-speed" };
  }
  if (active && !isNearCatchup && !isNearNormal) {
    return { active: false, rate: null, changed: false, reason: "user-override" };
  }

  // 3. 开关关闭：若此前正在追帧且当前仍为追帧倍速，安全恢复 1.0x
  if (!enabled) {
    if (active && isNearCatchup) {
      return { active: false, rate: NORMAL_RATE, changed: true, reason: "disabled-restore" };
    }
    return { active: false, rate: null, changed: false, reason: "disabled" };
  }

  // 4. 暂停状态：释放追帧标记，防止恢复播放时残留 1.25x
  if (paused) {
    if (active && isNearCatchup) {
      return { active: false, rate: NORMAL_RATE, changed: true, reason: "paused-restore" };
    }
    return { active: false, rate: null, changed: false, reason: "paused" };
  }

  // 5. 缓冲未就绪：保持当前状态，不动倍速
  const latency = input.latencySec;
  if (latency === null || latency === undefined || !Number.isFinite(Number(latency))) {
    return { active, rate: null, changed: false, reason: "no-buffer" };
  }
  const latencySec = Number(latency);

  // 6. 迟滞区状态转移
  if (!active) {
    if (latencySec > startThreshold) {
      return {
        active: true,
        rate: catchupRate,
        changed: !isNearCatchup,
        reason: "engage",
      };
    }
    return { active: false, rate: null, changed: false, reason: "idle" };
  }

  // active === true
  if (latencySec < stopThreshold) {
    return {
      active: false,
      rate: NORMAL_RATE,
      changed: !isNearNormal,
      reason: "caught-up",
    };
  }

  // 位于 [stopThreshold, +∞) 维持追帧态（包含 [1.0s, 3.0s] 迟滞区）
  return {
    active: true,
    rate: catchupRate,
    changed: !isNearCatchup,
    reason: "hold",
  };
}

/** 创建带内部状态封装的平滑追帧状态机实例 */
export function createSmoothCatchupMachine(opts = {}) {
  let state = { active: false };
  return {
    getState() {
      return { ...state };
    },
    isActive() {
      return state.active;
    },
    reset() {
      state = { active: false };
    },
    step(input) {
      const next = stepSmoothCatchup(state, { ...opts, ...input });
      state = { active: next.active };
      return next;
    },
  };
}
