/**
 * DouyinEX 配置备份、严格校验、分片过滤与重置白名单纯逻辑模块。
 * 零 DOM / 零 GM_* / 零外部依赖，可在纯 Node 环境下完整单测。
 */

export const BACKUP_FORMAT = "douyinex-backup";
export const BACKUP_APP = "DouyinEX";
export const BACKUP_SCHEMA_VERSION = 2;
export const MAX_BACKUP_BYTES = 2 * 1024 * 1024; // 2 MiB 硬上限
export const MAX_OBJECT_DEPTH = 16;

export const FORBIDDEN_KEYS = Object.freeze(["__proto__", "constructor", "prototype"]);
const FORBIDDEN_KEY_SET = new Set(FORBIDDEN_KEYS);

export const KNOWN_SHARD_KEYS = Object.freeze([
  "dyex:favorites",
  "dyex:history",
  "dyex:blacklist",
  "dyex:loopPresets",
  "dyex:followWatch",
  "dyex:roomPrefs",
]);

export const SHARD_METADATA = Object.freeze({
  "dyex:favorites": Object.freeze({ label: "弹幕收藏", kind: "array", userData: true }),
  "dyex:history": Object.freeze({ label: "发送历史", kind: "array", userData: true }),
  "dyex:blacklist": Object.freeze({ label: "拉黑名单", kind: "object", userData: true }),
  "dyex:loopPresets": Object.freeze({ label: "循环弹幕预设", kind: "array", userData: true }),
  "dyex:followWatch": Object.freeze({ label: "关注开播提醒", kind: "array", userData: true }),
  "dyex:roomPrefs": Object.freeze({ label: "房间偏好记忆", kind: "object", userData: false }),
});

/** 映射至分片的 setting 字段，防止局部导入时被 normalizeSettingsObject 意外清空 */
const SHARD_TO_SETTING_FIELD = Object.freeze({
  "dyex:favorites": "dmFavorites",
  "dyex:history": "chatHistory",
});

export const DEFAULT_KEEP_SHARDS = Object.freeze(["dyex:favorites", "dyex:history"]);

function isPlainObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/** 计算字符串 UTF-8 字节长度（纯 Node 与浏览器通用） */
export function getUtf8ByteLength(str) {
  const s = String(str ?? "");
  if (typeof Buffer !== "undefined" && typeof Buffer.byteLength === "function") {
    return Buffer.byteLength(s, "utf8");
  }
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(s).length;
  }
  return s.length * 2;
}

/** 递归检测原型污染键、循环引用与超深嵌套 */
function inspectObjectSafety(value, path = "$", depth = 0, seen = new Set()) {
  if (depth > MAX_OBJECT_DEPTH) {
    return {
      ok: false,
      code: "MAX_DEPTH_EXCEEDED",
      error: `配置嵌套深度超过上限 (${MAX_OBJECT_DEPTH})`,
      path,
    };
  }

  if (value === null) return { ok: true };
  const t = typeof value;
  if (t === "boolean" || t === "string") return { ok: true };
  if (t === "number") {
    if (!Number.isFinite(value)) {
      return {
        ok: false,
        code: "INVALID_VALUE_TYPE",
        error: `包含非法数值 (${String(value)}) @ ${path}`,
        path,
      };
    }
    return { ok: true };
  }
  if (t !== "object") {
    return {
      ok: false,
      code: "INVALID_VALUE_TYPE",
      error: `包含不支持的数据类型 (${t}) @ ${path}`,
      path,
    };
  }

  if (seen.has(value)) {
    return {
      ok: false,
      code: "CIRCULAR_REFERENCE",
      error: `检测到循环引用 @ ${path}`,
      path,
    };
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i += 1) {
        const res = inspectObjectSafety(value[i], `${path}[${i}]`, depth + 1, seen);
        if (!res.ok) return res;
      }
      return { ok: true };
    }

    if (!isPlainObject(value)) {
      return {
        ok: false,
        code: "INVALID_VALUE_TYPE",
        error: `仅允许纯对象结构 @ ${path}`,
        path,
      };
    }

    const keys = Object.getOwnPropertyNames(value);
    for (const key of keys) {
      if (FORBIDDEN_KEY_SET.has(key)) {
        return {
          ok: false,
          code: "PROTOTYPE_POLLUTION",
          error: `检测到不安全的属性键 "${key}"，已拒绝导入`,
          key,
          path: `${path}.${key}`,
        };
      }
      const res = inspectObjectSafety(value[key], `${path}.${key}`, depth + 1, seen);
      if (!res.ok) return res;
    }
    return { ok: true };
  } finally {
    seen.delete(value);
  }
}

/** 深度安全拷贝，剔除任何潜在危险键 */
function safeClone(value, depth = 0) {
  if (depth > MAX_OBJECT_DEPTH || value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => safeClone(item, depth + 1));
  }
  const out = {};
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEY_SET.has(key)) continue;
    out[key] = safeClone(value[key], depth + 1);
  }
  return out;
}

function normalizeVersion(version) {
  const raw = typeof version === "string" ? version.trim().replace(/^v/i, "") : "";
  const cleaned = raw
    .replace(/[^0-9A-Za-z._-]/g, "")
    .replace(/\.{2,}/g, ".")
    .replace(/^[._-]+|[._-]+$/g, "");
  return cleaned || "0.2.0";
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

/**
 * 构建备份文件名：`douyinex-backup-v0.2.0-YYYYMMDD.json`
 */
export function buildBackupFilename({ version = "0.2.0", date = new Date(), utc = false } = {}) {
  const cleanVer = normalizeVersion(version);
  let d = date instanceof Date ? date : new Date(date);
  if (Number.isNaN(d.getTime())) d = new Date();

  const year = utc ? d.getUTCFullYear() : d.getFullYear();
  const month = pad2((utc ? d.getUTCMonth() : d.getMonth()) + 1);
  const day = pad2(utc ? d.getUTCDate() : d.getDate());
  return `douyinex-backup-v${cleanVer}-${year}${month}${day}.json`;
}

/**
 * 按白名单过滤分片对象（用于局部导入或选择性导出）。
 */
export function filterBackupShards(shards, allowedShards = null) {
  const src = isPlainObject(shards) ? shards : {};
  const hasFilter = allowedShards !== null && allowedShards !== undefined;
  const allowSet = hasFilter
    ? new Set(
        Array.from(allowedShards).filter(
          (k) => typeof k === "string" && k.startsWith("dyex:") && !FORBIDDEN_KEY_SET.has(k)
        )
      )
    : null;

  const filtered = {};
  const includedKeys = [];
  const skippedKeys = [];

  for (const key of Object.keys(src)) {
    if (FORBIDDEN_KEY_SET.has(key) || !key.startsWith("dyex:")) {
      skippedKeys.push(key);
      continue;
    }
    if (allowSet && !allowSet.has(key)) {
      skippedKeys.push(key);
      continue;
    }
    filtered[key] = safeClone(src[key]);
    includedKeys.push(key);
  }

  return { shards: filtered, includedKeys, skippedKeys };
}

/**
 * 构造标准 DouyinEX 配置备份信封。
 */
export function createBackupEnvelope(
  rawExport = {},
  { version = "0.2.0", exportedAt = null, includeShards = null } = {}
) {
  const src = isPlainObject(rawExport) ? rawExport : {};
  const rawSettings = isPlainObject(src.settings) ? src.settings : {};
  const rawShards = isPlainObject(src.shards) ? src.shards : {};

  let isoTime;
  if (typeof exportedAt === "string" && !Number.isNaN(Date.parse(exportedAt))) {
    isoTime = new Date(exportedAt).toISOString();
  } else if (exportedAt instanceof Date && !Number.isNaN(exportedAt.getTime())) {
    isoTime = exportedAt.toISOString();
  } else if (typeof src.exportedAt === "string" && !Number.isNaN(Date.parse(src.exportedAt))) {
    isoTime = new Date(src.exportedAt).toISOString();
  } else {
    isoTime = new Date().toISOString();
  }

  const cleanSettings = safeClone(rawSettings);
  delete cleanSettings.schemaVersion;

  const { shards: cleanShards } = filterBackupShards(rawShards, includeShards);

  return {
    format: BACKUP_FORMAT,
    app: BACKUP_APP,
    version: normalizeVersion(version),
    schemaVersion: BACKUP_SCHEMA_VERSION,
    exportedAt: isoTime,
    settings: cleanSettings,
    shards: cleanShards,
  };
}

/**
 * 序列化为美化后的 JSON 备份文本。
 */
export function serializeBackup(rawExport, opts = {}) {
  const indent = Number.isInteger(opts.indent) && opts.indent >= 0 ? opts.indent : 2;
  const envelope = createBackupEnvelope(rawExport, opts);
  return JSON.stringify(envelope, null, indent);
}

function validateSettingFieldType(key, value, fieldSchema) {
  if (!fieldSchema || typeof fieldSchema !== "object") return null;
  switch (fieldSchema.type) {
    case "boolean":
      return typeof value === "boolean" ? null : `配置项 "${key}" 应为布尔值`;
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? null
        : `配置项 "${key}" 应为有限数字`;
    case "string":
      return typeof value === "string" ? null : `配置项 "${key}" 应为字符串`;
    case "enum": {
      const allowed = Array.isArray(fieldSchema.enum) ? fieldSchema.enum : [];
      return allowed.includes(value) ? null : `配置项 "${key}" 取值不在允许范围内`;
    }
    case "array":
      return Array.isArray(value) ? null : `配置项 "${key}" 应为数组`;
    case "object":
      return value === null || isPlainObject(value) ? null : `配置项 "${key}" 应为对象`;
    case "any":
    default:
      return null;
  }
}

function validateShardValue(shardKey, value) {
  const meta = SHARD_METADATA[shardKey];
  if (!meta) {
    // 未知 dyex:* 分片只要是数组或纯对象即可放行，便于前向兼容
    if (!Array.isArray(value) && !isPlainObject(value)) {
      return `分片 "${shardKey}" 必须为数组或对象`;
    }
    return null;
  }

  if (meta.kind === "array" && !Array.isArray(value)) {
    return `分片 "${shardKey}" (${meta.label}) 必须为数组`;
  }
  if (meta.kind === "object" && !isPlainObject(value)) {
    return `分片 "${shardKey}" (${meta.label}) 必须为对象`;
  }

  if (shardKey === "dyex:blacklist") {
    if (value.users !== undefined && !Array.isArray(value.users)) {
      return `分片 "dyex:blacklist" 的 users 字段必须为数组`;
    }
    if (value.rooms !== undefined && !isPlainObject(value.rooms)) {
      return `分片 "dyex:blacklist" 的 rooms 字段必须为对象`;
    }
  }

  return null;
}

/**
 * 严格校验备份载荷（支持 JSON 字符串或已解析对象）。
 * 任何畸形 JSON、非法结构、原型污染键、类型错误或超大体积均直接拒绝，不修改现有配置。
 */
export function validateBackupPayload(
  input,
  {
    maxBytes = MAX_BACKUP_BYTES,
    allowedShards = null,
    knownSettingSchema = null,
  } = {}
) {
  const byteLimit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0
    ? Number(maxBytes)
    : MAX_BACKUP_BYTES;

  let parsed;
  let byteLength = 0;

  if (typeof input === "string") {
    const trimmed = input.trim();
    if (!trimmed) {
      return { ok: false, code: "EMPTY_INPUT", error: "备份内容为空" };
    }
    byteLength = getUtf8ByteLength(input);
    if (byteLength > byteLimit) {
      return {
        ok: false,
        code: "PAYLOAD_TOO_LARGE",
        error: `备份体积 (${Math.ceil(byteLength / 1024)} KB) 超过上限 (${Math.ceil(byteLimit / 1024)} KB)`,
        byteLength,
        maxBytes: byteLimit,
      };
    }
    try {
      parsed = JSON.parse(trimmed);
    } catch (err) {
      return {
        ok: false,
        code: "INVALID_JSON",
        error: `JSON 语法错误：${err?.message || "无法解析"}`,
      };
    }
  } else if (isPlainObject(input)) {
    parsed = input;
  } else {
    return {
      ok: false,
      code: "INVALID_ROOT_TYPE",
      error: "备份根节点必须为 JSON 对象",
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      code: "INVALID_ROOT_TYPE",
      error: "备份根节点必须为 JSON 对象",
    };
  }

  // 先做全树原型污染 / 类型安全 / 嵌套深度检查
  const safety = inspectObjectSafety(parsed);
  if (!safety.ok) return safety;

  // 若输入是对象，也检查序列化后的体积上限
  if (typeof input !== "string") {
    try {
      byteLength = getUtf8ByteLength(JSON.stringify(parsed));
    } catch {
      return { ok: false, code: "INVALID_JSON", error: "无法序列化备份对象" };
    }
    if (byteLength > byteLimit) {
      return {
        ok: false,
        code: "PAYLOAD_TOO_LARGE",
        error: `备份体积 (${Math.ceil(byteLength / 1024)} KB) 超过上限 (${Math.ceil(byteLimit / 1024)} KB)`,
        byteLength,
        maxBytes: byteLimit,
      };
    }
  }

  // 校验信封标识（支持标准 format="douyinex-backup" 与 storage.exportAllConfig 原生 app="DouyinEX"）
  const hasFormat = parsed.format !== undefined;
  const hasApp = parsed.app !== undefined;
  if (hasFormat && parsed.format !== BACKUP_FORMAT) {
    return {
      ok: false,
      code: "UNSUPPORTED_FORMAT",
      error: `不支持的备份格式：${String(parsed.format)}`,
    };
  }
  if (hasApp && parsed.app !== BACKUP_APP) {
    return {
      ok: false,
      code: "UNSUPPORTED_APP",
      error: `非 DouyinEX 备份文件：${String(parsed.app)}`,
    };
  }
  if (!hasFormat && !hasApp) {
    return {
      ok: false,
      code: "MISSING_STRUCTURE",
      error: "缺少 DouyinEX 备份标识（format / app）",
    };
  }

  // 校验 schemaVersion
  if (parsed.schemaVersion !== undefined) {
    if (
      typeof parsed.schemaVersion !== "number" ||
      !Number.isInteger(parsed.schemaVersion) ||
      parsed.schemaVersion < 1 ||
      parsed.schemaVersion > BACKUP_SCHEMA_VERSION
    ) {
      return {
        ok: false,
        code: "UNSUPPORTED_SCHEMA_VERSION",
        error: `不支持的配置结构版本：${String(parsed.schemaVersion)}（当前支持 1~${BACKUP_SCHEMA_VERSION}）`,
      };
    }
  } else {
    return {
      ok: false,
      code: "MISSING_STRUCTURE",
      error: "缺少必需字段 schemaVersion",
    };
  }

  // 校验 exportedAt（可选，但如果存在必须为有效日期字符串）
  if (parsed.exportedAt !== undefined) {
    if (typeof parsed.exportedAt !== "string" || Number.isNaN(Date.parse(parsed.exportedAt))) {
      return {
        ok: false,
        code: "INVALID_EXPORTED_AT",
        error: "exportedAt 字段必须为有效的 ISO 日期字符串",
      };
    }
  }

  // 必须至少包含 settings 或 shards 之一
  const hasSettings = parsed.settings !== undefined;
  const hasShards = parsed.shards !== undefined;
  if (!hasSettings && !hasShards) {
    return {
      ok: false,
      code: "MISSING_STRUCTURE",
      error: "备份缺少 settings 与 shards 数据区",
    };
  }

  // 校验 settings
  const cleanSettings = {};
  if (hasSettings) {
    if (!isPlainObject(parsed.settings)) {
      return {
        ok: false,
        code: "INVALID_SETTINGS_TYPE",
        error: "settings 字段必须为 JSON 对象",
      };
    }
    const schema = isPlainObject(knownSettingSchema) ? knownSettingSchema : null;
    for (const key of Object.keys(parsed.settings)) {
      if (!key.trim() || key === "schemaVersion") continue;
      const val = parsed.settings[key];
      if (schema && Object.prototype.hasOwnProperty.call(schema, key)) {
        const typeErr = validateSettingFieldType(key, val, schema[key]);
        if (typeErr) {
          return {
            ok: false,
            code: "INVALID_SETTING_VALUE",
            error: typeErr,
            key,
          };
        }
      }
      cleanSettings[key] = safeClone(val);
    }
  }

  // 校验 shards
  const rawValidShards = {};
  if (hasShards) {
    if (!isPlainObject(parsed.shards)) {
      return {
        ok: false,
        code: "INVALID_SHARDS_TYPE",
        error: "shards 字段必须为 JSON 对象",
      };
    }
    for (const shardKey of Object.keys(parsed.shards)) {
      if (!shardKey.startsWith("dyex:")) {
        return {
          ok: false,
          code: "INVALID_SHARD_KEY",
          error: `非法的分片键名："${shardKey}"（必须以 "dyex:" 开头）`,
          key: shardKey,
        };
      }
      const shardErr = validateShardValue(shardKey, parsed.shards[shardKey]);
      if (shardErr) {
        return {
          ok: false,
          code: "INVALID_SHARD_TYPE",
          error: shardErr,
          key: shardKey,
        };
      }
      rawValidShards[shardKey] = safeClone(parsed.shards[shardKey]);
    }
  }

  const {
    shards: filteredShards,
    includedKeys: shardKeys,
    skippedKeys: skippedShardKeys,
  } = filterBackupShards(rawValidShards, allowedShards);

  const settingKeys = Object.keys(cleanSettings);
  const payload = {
    format: BACKUP_FORMAT,
    app: BACKUP_APP,
    version: normalizeVersion(parsed.version),
    schemaVersion: parsed.schemaVersion,
    exportedAt: parsed.exportedAt || null,
    settings: cleanSettings,
    shards: filteredShards,
  };

  return {
    ok: true,
    payload,
    stats: {
      settingKeys,
      settingCount: settingKeys.length,
      shardKeys,
      shardCount: shardKeys.length,
      skippedShardKeys,
      byteLength,
    },
  };
}

/**
 * 将已校验的（可能仅含部分分片的）备份载荷与当前导出合并，
 * 确保 `ctx.storage.importAllConfig` 不会把未选中的分片（如收藏/历史）意外清空。
 */
export function mergePartialImportPayload(
  validatedPayload,
  currentExport = {},
  { importSettings = true, allowedShards = null } = {}
) {
  const incoming = isPlainObject(validatedPayload) ? validatedPayload : {};
  const current = isPlainObject(currentExport) ? currentExport : {};

  const curSettings = isPlainObject(current.settings) ? safeClone(current.settings) : {};
  const curShards = isPlainObject(current.shards) ? safeClone(current.shards) : {};

  const incSettings =
    importSettings && isPlainObject(incoming.settings) ? safeClone(incoming.settings) : {};
  const { shards: incShards, includedKeys: importedShardKeys } = filterBackupShards(
    incoming.shards,
    allowedShards
  );

  const finalSettings = importSettings ? { ...curSettings, ...incSettings } : { ...curSettings };
  const finalShards = { ...curShards };
  const preservedShardKeys = [];

  for (const shardKey of Object.keys(curShards)) {
    if (Object.prototype.hasOwnProperty.call(incShards, shardKey)) {
      finalShards[shardKey] = incShards[shardKey];
    } else {
      preservedShardKeys.push(shardKey);
      // 防止 incoming.settings 中夹带同名分片字段覆写未选中的分片
      const mappedField = SHARD_TO_SETTING_FIELD[shardKey];
      if (mappedField && Object.prototype.hasOwnProperty.call(finalSettings, mappedField)) {
        delete finalSettings[mappedField];
      }
    }
  }

  // 合并备份中新增但当前导出尚未初始化的分片
  for (const shardKey of importedShardKeys) {
    finalShards[shardKey] = incShards[shardKey];
  }

  return {
    payload: {
      format: BACKUP_FORMAT,
      app: BACKUP_APP,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      settings: finalSettings,
      shards: finalShards,
    },
    importedSettingKeys: importSettings ? Object.keys(incSettings) : [],
    importedShardKeys,
    preservedShardKeys,
  };
}

/**
 * 计算重置白名单参数（可直接透传给 `ctx.storage.resetAllConfig`）。
 */
export function computeResetOptions({
  includeShards = true,
  keepFavorites = true,
  keepHistory = true,
  keepBlacklist = false,
  keepLoopPresets = false,
  keepFollowWatch = false,
  keepRoomPrefs = false,
  keepShards = [],
  keepKeys = [],
} = {}) {
  const shardSet = new Set();

  if (keepFavorites) shardSet.add("dyex:favorites");
  if (keepHistory) shardSet.add("dyex:history");
  if (keepBlacklist) shardSet.add("dyex:blacklist");
  if (keepLoopPresets) shardSet.add("dyex:loopPresets");
  if (keepFollowWatch) shardSet.add("dyex:followWatch");
  if (keepRoomPrefs) shardSet.add("dyex:roomPrefs");

  if (Array.isArray(keepShards) || keepShards instanceof Set) {
    for (const key of keepShards) {
      if (typeof key === "string" && key.startsWith("dyex:") && !FORBIDDEN_KEY_SET.has(key)) {
        shardSet.add(key);
      }
    }
  }

  const keySet = new Set();
  if (Array.isArray(keepKeys) || keepKeys instanceof Set) {
    for (const key of keepKeys) {
      if (typeof key === "string" && key.trim() && !FORBIDDEN_KEY_SET.has(key)) {
        keySet.add(key.trim());
      }
    }
  }

  const finalIncludeShards = !!includeShards;
  const finalKeepShards = Array.from(shardSet);
  const finalKeepKeys = Array.from(keySet);
  const resetShards = finalIncludeShards
    ? KNOWN_SHARD_KEYS.filter((k) => !shardSet.has(k))
    : [];

  return {
    includeShards: finalIncludeShards,
    keepShards: finalKeepShards,
    keepKeys: finalKeepKeys,
    resetShards,
  };
}
