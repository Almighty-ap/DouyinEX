/**
 * 分片持久化存储引擎：
 * - Schema 驱动校验与单键归一化（修复 BUG-5：loopMin >= 1000、loopMax >= loopMin、loopLimitMin >= 1）
 * - 幂等 schemaVersion 1 → 2 老键迁移（完整保留旧 "settings" / "dyex_settings" 作只读回滚备份）
 * - 保留 autoFull / autoWebFull 双向互斥与确定性通知顺序
 * - 多标签页同步（GM_addValueChangeListener 回退 storage 事件）与跨页 Leader Election
 * - 全量导入 / 导出 / 重置
 */

import {
  DM_AREAS,
  DM_AREA_DEFAULT,
  DM_SPEED_MIN,
  DM_SPEED_MAX,
  DM_SPEED_DEFAULT,
} from "../lib/barrage.js";
import { normalizeFavorites } from "../lib/favorites.js";
import { HISTORY_CAPACITY_MAX, normalizeHistory } from "../lib/history.js";
import { error as logError, warnOncePerKey } from "./log.js";

export const SCHEMA_VERSION = 2;

export const STORAGE_KEYS = Object.freeze({
  LEGACY_GM: "settings",
  LEGACY_LS: "dyex_settings",
  META: "dyex:meta",
  SETTINGS: "dyex:settings",
  FAVORITES: "dyex:favorites",
  HISTORY: "dyex:history",
  BLACKLIST: "dyex:blacklist",
  LOOP_PRESETS: "dyex:loopPresets",
  FOLLOW_WATCH: "dyex:followWatch",
  ROOM_PREFS: "dyex:roomPrefs",
});

export const SHARD_DEFAULTS = Object.freeze({
  [STORAGE_KEYS.FAVORITES]: () => [],
  [STORAGE_KEYS.HISTORY]: () => [],
  [STORAGE_KEYS.BLACKLIST]: () => ({ users: [], rooms: {} }),
  [STORAGE_KEYS.LOOP_PRESETS]: () => [],
  [STORAGE_KEYS.FOLLOW_WATCH]: () => [],
  [STORAGE_KEYS.ROOM_PREFS]: () => ({}),
});

const UNUSED_WATCH_SHARDS = new Set([
  STORAGE_KEYS.FOLLOW_WATCH,
  STORAGE_KEYS.ROOM_PREFS,
]);

const AREA_KEYS = DM_AREAS.map((a) => a.key);

export const BASE_SETTINGS_SCHEMA = Object.freeze({
  autoQuality: { type: "boolean", default: true },
  autoWebFull: { type: "boolean", default: false, mutex: "autoFull" },
  autoFull: { type: "boolean", default: false, mutex: "autoWebFull" },
  fullscreenFoldChat: { type: "boolean", default: true },
  hideGiftBar: { type: "boolean", default: false },
  wheelVolume: { type: "boolean", default: true },
  simpleMode: { type: "boolean", default: false },
  simpleRestore: { type: "any", default: null },
  autoLottery: { type: "boolean", default: false },
  autoLotteryFollow: { type: "boolean", default: false },
  ballPos: { type: "any", default: null },
  ballHidden: { type: "boolean", default: false },
  plus1: { type: "boolean", default: true },
  danmakuTakeover: { type: "boolean", default: true },
  dmFontSize: { type: "number", min: 12, max: 40, integer: true, default: 20 },
  dmOpacity: { type: "number", min: 20, max: 100, integer: true, default: 80 },
  dmSpeed: {
    type: "number",
    min: DM_SPEED_MIN,
    max: DM_SPEED_MAX,
    integer: true,
    default: DM_SPEED_DEFAULT,
  },
  dmArea: { type: "enum", enum: AREA_KEYS, default: DM_AREA_DEFAULT },
  dmFavorites: {
    type: "array",
    default: () => [],
    storage: STORAGE_KEYS.FAVORITES,
    normalize: normalizeFavorites,
  },
  dmAvoidOverlap: { type: "boolean", default: false },
  shieldKeywords: { type: "string", default: "" },
  shieldLevelBelow: { type: "number", min: 0, max: 80, integer: true, default: 0 },
  shieldEnter: { type: "boolean", default: false },
  shieldRepeat: { type: "boolean", default: false },
  loopTexts: { type: "string", default: "" },
  loopMin: { type: "number", min: 1000, max: 600000, integer: true, default: 3000 },
  loopMax: { type: "number", min: 1000, max: 600000, integer: true, default: 5000 },
  loopLimitMin: { type: "number", min: 1, max: 1440, integer: true, default: 5 },
  loopRandom: { type: "boolean", default: false },
  chatHistoryKeys: { type: "boolean", default: true },
  chatHistory: {
    type: "array",
    default: () => [],
    storage: STORAGE_KEYS.HISTORY,
    normalize: (raw) => normalizeHistory(raw, HISTORY_CAPACITY_MAX),
  },
});

function cloneDefault(def) {
  if (typeof def === "function") return def();
  if (Array.isArray(def)) return [...def];
  if (def && typeof def === "object") return { ...def };
  return def;
}

function isPlainObject(v) {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

function clampNum(value, min, max, fallback, integer = true) {
  const n = value === undefined ? NaN : Number(value);
  if (!Number.isFinite(n)) return fallback;
  let out = integer ? Math.round(n) : n;
  if (typeof min === "number" && Number.isFinite(min)) out = Math.max(min, out);
  if (typeof max === "number" && Number.isFinite(max)) out = Math.min(max, out);
  return out;
}

/** 按单个字段 Schema 清洗取值 */
export function normalizeFieldValue(key, value, fieldSchema) {
  if (!fieldSchema) return value;
  const fallback = cloneDefault(fieldSchema.default);

  if (typeof fieldSchema.normalize === "function") {
    return fieldSchema.normalize(value === undefined ? fallback : value);
  }

  switch (fieldSchema.type) {
    case "boolean":
      return value === undefined ? !!fallback : !!value;
    case "number": {
      if (value === undefined) return fallback;
      return clampNum(
        value,
        fieldSchema.min,
        fieldSchema.max,
        fallback,
        fieldSchema.integer !== false
      );
    }
    case "string":
      return value === undefined || value === null ? String(fallback ?? "") : String(value);
    case "enum": {
      const allowed = Array.isArray(fieldSchema.enum) ? fieldSchema.enum : [];
      return allowed.includes(value) ? value : fallback;
    }
    case "array":
      return Array.isArray(value) ? [...value] : Array.isArray(fallback) ? [...fallback] : [];
    case "object":
      return isPlainObject(value) ? { ...value } : isPlainObject(fallback) ? { ...fallback } : fallback;
    case "any":
    default:
      return value === undefined ? fallback : value;
  }
}

export function buildDefaultsFromSchema(schema) {
  const out = {};
  for (const [key, def] of Object.entries(schema)) {
    out[key] = cloneDefault(def.default);
  }
  return out;
}

export const DEFAULTS = Object.freeze(buildDefaultsFromSchema(BASE_SETTINGS_SCHEMA));

/** 创建基于内存 Map 的存储适配器（供纯 Node 单测使用） */
export function createMemoryBackend(initial = {}, { mode = "gm" } = {}) {
  const map = new Map(Object.entries(initial));
  const changeListeners = new Map(); // key -> Set<fn>

  return {
    mode,
    get(key, fallback = undefined) {
      return map.has(key) ? structuredClone(map.get(key)) : fallback;
    },
    set(key, value) {
      map.set(key, structuredClone(value));
      return true;
    },
    has(key) {
      return map.has(key);
    },
    remove(key) {
      map.delete(key);
    },
    getLegacy() {
      if (mode === "localStorage") {
        return map.has(STORAGE_KEYS.LEGACY_LS)
          ? structuredClone(map.get(STORAGE_KEYS.LEGACY_LS))
          : null;
      }
      if (map.has(STORAGE_KEYS.LEGACY_GM)) {
        return structuredClone(map.get(STORAGE_KEYS.LEGACY_GM));
      }
      if (map.has(STORAGE_KEYS.LEGACY_LS)) {
        return structuredClone(map.get(STORAGE_KEYS.LEGACY_LS));
      }
      return null;
    },
    addChangeListener(key, fn) {
      if (!changeListeners.has(key)) changeListeners.set(key, new Set());
      changeListeners.get(key).add(fn);
      return () => changeListeners.get(key)?.delete(fn);
    },
    /** 测试辅助：模拟其他标签页修改存储键 */
    simulateRemoteChange(key, newValue) {
      const oldValue = map.has(key) ? structuredClone(map.get(key)) : undefined;
      map.set(key, structuredClone(newValue));
      const set = changeListeners.get(key);
      if (set) {
        for (const fn of set) {
          fn(key, oldValue, structuredClone(newValue), true);
        }
      }
    },
    _dump() {
      return Object.fromEntries(
        Array.from(map.entries()).map(([k, v]) => [k, structuredClone(v)])
      );
    },
  };
}

/** 创建浏览器 / 油猴环境存储适配器（自动在 GM_* 与 localStorage 间回退，Node 下回退内存） */
export function createRuntimeBackend() {
  const hasGM =
    typeof GM_getValue === "function" && typeof GM_setValue === "function";
  const hasLS = typeof localStorage !== "undefined";

  if (!hasGM && !hasLS) {
    return createMemoryBackend({}, { mode: "memory" });
  }

  if (hasGM) {
    return {
      mode: "gm",
      get(key, fallback = undefined) {
        try {
          const val = GM_getValue(key, undefined);
          return val === undefined ? fallback : val;
        } catch {
          return fallback;
        }
      },
      set(key, value) {
        try {
          GM_setValue(key, value);
          return true;
        } catch (err) {
          warnOncePerKey(`storage:gmSet:${key}`, `GM_setValue failed for ${key}`, err);
          return false;
        }
      },
      has(key) {
        try {
          return GM_getValue(key, undefined) !== undefined;
        } catch {
          return false;
        }
      },
      getLegacy() {
        try {
          const val = GM_getValue(STORAGE_KEYS.LEGACY_GM, null);
          return isPlainObject(val) ? val : null;
        } catch {
          return null;
        }
      },
      addChangeListener(key, fn) {
        if (typeof GM_addValueChangeListener !== "function") return () => {};
        try {
          const id = GM_addValueChangeListener(key, (name, oldVal, newVal, remote) => {
            fn(name, oldVal, newVal, !!remote);
          });
          return () => {
            if (typeof GM_removeValueChangeListener === "function") {
              try {
                GM_removeValueChangeListener(id);
              } catch {}
            }
          };
        } catch {
          return () => {};
        }
      },
    };
  }

  // localStorage 回退
  return {
    mode: "localStorage",
    get(key, fallback = undefined) {
      try {
        const raw = localStorage.getItem(key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem(key, JSON.stringify(value));
        return true;
      } catch (err) {
        warnOncePerKey(`storage:lsSet:${key}`, `localStorage.setItem failed for ${key}`, err);
        return false;
      }
    },
    has(key) {
      try {
        return localStorage.getItem(key) !== null;
      } catch {
        return false;
      }
    },
    getLegacy() {
      try {
        const raw = localStorage.getItem(STORAGE_KEYS.LEGACY_LS);
        if (raw === null) return null;
        const parsed = JSON.parse(raw);
        return isPlainObject(parsed) ? parsed : null;
      } catch {
        return null;
      }
    },
    addChangeListener(key, fn) {
      if (typeof window === "undefined" || typeof window.addEventListener !== "function") {
        return () => {};
      }
      const handler = (e) => {
        if (!e || e.key !== key) return;
        let oldVal;
        let newVal;
        try {
          oldVal = e.oldValue === null ? undefined : JSON.parse(e.oldValue);
        } catch {}
        if (e.newValue === null) {
          newVal = undefined;
        } else {
          try {
            newVal = JSON.parse(e.newValue);
          } catch (err) {
            warnOncePerKey(`storage:lsParse:${key}`, `ignored malformed storage event for ${key}`, err);
            return;
          }
        }
        fn(key, oldVal, newVal, true);
      };
      window.addEventListener("storage", handler);
      return () => window.removeEventListener("storage", handler);
    },
  };
}

/**
 * 创建可独立实例化与测试的存储中心。
 */
export function createStorage({ backend = createRuntimeBackend(), schema = {} } = {}) {
  const fullSchema = { ...BASE_SETTINGS_SCHEMA, ...schema };
  const settingListeners = new Set();
  const shardListeners = new Map(); // shardKey -> Set<fn>
  const backendUnsubs = new Map(); // storageKey -> unsubFn
  let cache = null;
  let cachedSnapshot = null;
  let migratedChecked = false;

  function invalidateSnapshot() {
    cachedSnapshot = null;
  }

  function buildImmutableSnapshot(obj) {
    const snap = {};
    for (const [k, v] of Object.entries(obj)) {
      if (Array.isArray(v)) {
        snap[k] = Object.freeze([...v]);
      } else if (isPlainObject(v)) {
        snap[k] = Object.freeze({ ...v });
      } else {
        snap[k] = v;
      }
    }
    return Object.freeze(snap);
  }

  function emitListeners(set, label, ...args) {
    if (!set || set.size === 0) return;
    for (const fn of Array.from(set)) {
      try {
        fn(...args);
      } catch (err) {
        logError("storage", `${label} listener threw`, err);
      }
    }
  }

  function hasKey(storageKey) {
    if (typeof backend.has === "function") {
      try {
        return !!backend.has(storageKey);
      } catch {}
    }
    return backend.get(storageKey, undefined) !== undefined;
  }

  function getShardDefault(shardKey) {
    const fn = SHARD_DEFAULTS[shardKey];
    if (fn) return fn();
    for (const field of Object.values(fullSchema)) {
      if (field.storage === shardKey) return cloneDefault(field.default);
    }
    return null;
  }

  function getAllKnownShardKeys() {
    const keys = new Set(Object.keys(SHARD_DEFAULTS));
    for (const field of Object.values(fullSchema)) {
      if (field.storage) keys.add(field.storage);
    }
    return Array.from(keys);
  }

  function getShardedFieldMap() {
    const map = new Map(); // fieldKey -> shardKey
    for (const [k, def] of Object.entries(fullSchema)) {
      if (def.storage) map.set(k, def.storage);
    }
    return map;
  }

  function normalizeSettingsObject(raw = {}) {
    const src = isPlainObject(raw) ? raw : {};
    const merged = { ...src };

    for (const [key, fieldSchema] of Object.entries(fullSchema)) {
      merged[key] = normalizeFieldValue(key, src[key], fieldSchema);
    }

    // 互斥约束：autoFull 与 autoWebFull 同开时 autoFull 胜出
    if (merged.autoFull && merged.autoWebFull) {
      merged.autoWebFull = false;
    }

    // BUG-5 跨字段不变量：loopMax >= loopMin
    if (
      typeof merged.loopMin === "number" &&
      typeof merged.loopMax === "number" &&
      merged.loopMax < merged.loopMin
    ) {
      merged.loopMax = merged.loopMin;
    }

    return merged;
  }

  function splitSettingsForPersist(obj) {
    const sharded = getShardedFieldMap();
    const core = { schemaVersion: SCHEMA_VERSION };
    for (const [k, v] of Object.entries(obj)) {
      if (sharded.has(k)) continue;
      core[k] = v;
    }
    return core;
  }

  /**
   * 跨标签页防 Lost-Update 合并落盘：
   * 写入前先读取后端最新 `dyex:settings`，仅覆盖本次变更键，避免覆盖其他标签页并发修改的不同键。
   */
  function persistCoreSettings(stateObj, changedKeys = null) {
    const sharded = getShardedFieldMap();
    if (Array.isArray(changedKeys) && changedKeys.length > 0) {
      const latestRaw = backend.get(STORAGE_KEYS.SETTINGS, null);
      const merged = isPlainObject(latestRaw)
        ? { ...latestRaw, schemaVersion: SCHEMA_VERSION }
        : splitSettingsForPersist(stateObj);
      for (const shardedField of sharded.keys()) {
        delete merged[shardedField];
      }
      for (const k of changedKeys) {
        if (k === "schemaVersion" || sharded.has(k)) continue;
        merged[k] = stateObj[k];
      }
      return backend.set(STORAGE_KEYS.SETTINGS, merged);
    }
    return backend.set(STORAGE_KEYS.SETTINGS, splitSettingsForPersist(stateObj));
  }

  /**
   * 幂等 schemaVersion 1 → 2 迁移：
   * - 读取 v0.1.6 旧键（GM "settings" / localStorage "dyex_settings"）；
   * - 迁移全部存量键值至 `dyex:settings` 及分片键；
   * - 永不删除或改写旧键（保留为只读回滚备份）。
   */
  function migrateIfNeeded() {
    if (migratedChecked) return { migrated: false, version: SCHEMA_VERSION };
    migratedChecked = true;

    const existingSettings = backend.get(STORAGE_KEYS.SETTINGS, null);
    const existingMeta = backend.get(STORAGE_KEYS.META, null);
    if (
      (isPlainObject(existingSettings) && Number(existingSettings.schemaVersion) >= SCHEMA_VERSION) ||
      (isPlainObject(existingMeta) && Number(existingMeta.schemaVersion) >= SCHEMA_VERSION)
    ) {
      return { migrated: false, version: SCHEMA_VERSION };
    }

    const legacy = typeof backend.getLegacy === "function" ? backend.getLegacy() : null;
    if (!isPlainObject(legacy)) {
      return { migrated: false, version: SCHEMA_VERSION };
    }

    // 复制全部存量键值，确保 simpleRestore / ballPos / shieldKeywords / loopLines 等零丢失
    const migratedInput = { ...legacy };

    // 兼容 loopLines（旧或变体字段）→ 同步保留并补齐 loopTexts
    let migratedLoopPresets = Array.isArray(legacy.loopPresets) ? [...legacy.loopPresets] : [];
    if (legacy.loopLines !== undefined) {
      const linesArray = Array.isArray(legacy.loopLines)
        ? legacy.loopLines.map((s) => String(s ?? "").trim()).filter(Boolean)
        : String(legacy.loopLines || "")
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
      if (!migratedInput.loopTexts && linesArray.length) {
        migratedInput.loopTexts = linesArray.join("\n");
      }
      if (!migratedLoopPresets.length && linesArray.length) {
        migratedLoopPresets = [{ id: "migrated-default", name: "默认预设", lines: linesArray }];
      }
    }

    const normalized = normalizeSettingsObject(migratedInput);

    // 拆分并写入 6 个标准分片键（不覆盖已存在的新分片值）
    const favorites = normalized.dmFavorites;
    const history = normalized.chatHistory;
    const blacklist =
      legacy.blacklist !== undefined
        ? legacy.blacklist
        : getShardDefault(STORAGE_KEYS.BLACKLIST);
    const followWatch =
      legacy.followWatch !== undefined
        ? legacy.followWatch
        : getShardDefault(STORAGE_KEYS.FOLLOW_WATCH);
    const roomPrefs =
      legacy.roomPrefs !== undefined
        ? legacy.roomPrefs
        : getShardDefault(STORAGE_KEYS.ROOM_PREFS);

    // 避免把大数组/已分片字段冗余写入 dyex:settings
    const coreSettings = splitSettingsForPersist(normalized);
    delete coreSettings.blacklist;
    delete coreSettings.loopPresets;
    delete coreSettings.followWatch;
    delete coreSettings.roomPrefs;

    backend.set(STORAGE_KEYS.SETTINGS, coreSettings);
    const setShardIfMissing = (shardKey, val) => {
      if (!hasKey(shardKey)) backend.set(shardKey, val);
    };
    setShardIfMissing(STORAGE_KEYS.FAVORITES, favorites);
    setShardIfMissing(STORAGE_KEYS.HISTORY, history);
    setShardIfMissing(STORAGE_KEYS.BLACKLIST, blacklist);
    setShardIfMissing(STORAGE_KEYS.LOOP_PRESETS, migratedLoopPresets);
    setShardIfMissing(STORAGE_KEYS.FOLLOW_WATCH, followWatch);
    setShardIfMissing(STORAGE_KEYS.ROOM_PREFS, roomPrefs);
    backend.set(STORAGE_KEYS.META, {
      schemaVersion: SCHEMA_VERSION,
      migratedFrom: 1,
      migratedAt: Date.now(),
    });

    return { migrated: true, from: 1, to: SCHEMA_VERSION };
  }

  function watchStorageKey(storageKey) {
    if (typeof backend.addChangeListener !== "function") return;
    if (backendUnsubs.has(storageKey)) return;
    const unsub = backend.addChangeListener(storageKey, (_name, _oldVal, newVal, remote) => {
      if (!remote) return;
      if (storageKey === STORAGE_KEYS.SETTINGS) {
        if (newVal === undefined || !isPlainObject(newVal)) {
          warnOncePerKey(
            "storage:remoteSettingsInvalid",
            "ignored invalid remote settings payload"
          );
          return;
        }
        const prev = cache ? { ...cache } : load();
        const mergedRaw = { ...newVal };
        for (const [fieldKey] of getShardedFieldMap()) {
          mergedRaw[fieldKey] = prev[fieldKey];
        }
        const next = normalizeSettingsObject(mergedRaw);
        cache = next;
        invalidateSnapshot();
        const allKeys = new Set([...Object.keys(prev), ...Object.keys(next)]);
        const sharded = getShardedFieldMap();
        for (const k of allKeys) {
          if (sharded.has(k) || k === "schemaVersion") continue;
          if (JSON.stringify(prev[k]) !== JSON.stringify(next[k])) {
            emitListeners(settingListeners, `setting(${k})`, k, next[k], { remote: true });
          }
        }
        return;
      }

      if (newVal === undefined) {
        warnOncePerKey(
          `storage:remoteShardInvalid:${storageKey}`,
          `ignored undefined remote shard payload for ${storageKey}`
        );
        return;
      }

      // 分片键远端同步
      const normalizedShardVal = normalizeShardValue(storageKey, newVal);
      if (cache) {
        for (const [fieldKey, shardKey] of getShardedFieldMap()) {
          if (shardKey === storageKey) {
            cache[fieldKey] = normalizedShardVal;
            invalidateSnapshot();
            emitListeners(settingListeners, `setting(${fieldKey})`, fieldKey, normalizedShardVal, {
              remote: true,
            });
          }
        }
      }
      emitListeners(shardListeners.get(storageKey), `shard(${storageKey})`, normalizedShardVal, {
        remote: true,
        key: storageKey,
      });
    });
    backendUnsubs.set(storageKey, unsub);
  }

  function ensureSyncWatchers() {
    if (typeof backend.addChangeListener !== "function") return;

    watchStorageKey(STORAGE_KEYS.SETTINGS);
    for (const shardKey of getAllKnownShardKeys()) {
      if (UNUSED_WATCH_SHARDS.has(shardKey)) continue;
      watchStorageKey(shardKey);
    }
  }

  function normalizeShardValue(shardKey, value) {
    for (const [fieldKey, def] of Object.entries(fullSchema)) {
      if (def.storage === shardKey) {
        return normalizeFieldValue(fieldKey, value, def);
      }
    }
    return value === undefined ? getShardDefault(shardKey) : value;
  }

  function load() {
    if (cache) return cache;
    migrateIfNeeded();
    ensureSyncWatchers();

    const rawSettings = backend.get(STORAGE_KEYS.SETTINGS, {});
    const combined = isPlainObject(rawSettings) ? { ...rawSettings } : {};
    delete combined.schemaVersion;

    for (const [fieldKey, shardKey] of getShardedFieldMap()) {
      const shardVal = backend.get(shardKey, undefined);
      if (shardVal !== undefined) combined[fieldKey] = shardVal;
    }

    cache = normalizeSettingsObject(combined);
    invalidateSnapshot();
    return cache;
  }

  /**
   * 极轻 Stage 1 单键读取：未加载全量缓存时直接读取核心设置，不触发迁移、分片读取或跨页监听挂载。
   */
  function peekFlag(key, fallback = undefined) {
    if (cache) {
      return cache[key] !== undefined ? cache[key] : fallback;
    }
    const rawSettings = backend.get(STORAGE_KEYS.SETTINGS, null);
    const src = isPlainObject(rawSettings)
      ? rawSettings
      : typeof backend.getLegacy === "function"
        ? backend.getLegacy()
        : null;
    const fieldSchema = fullSchema[key];
    if (isPlainObject(src) && Object.prototype.hasOwnProperty.call(src, key) && src[key] !== undefined) {
      return fieldSchema ? normalizeFieldValue(key, src[key], fieldSchema) : src[key];
    }
    if (fallback !== undefined) return fallback;
    return fieldSchema ? cloneDefault(fieldSchema.default) : undefined;
  }

  function getSettings() {
    const s = load();
    if (!cachedSnapshot) {
      cachedSnapshot = buildImmutableSnapshot(s);
    }
    return cachedSnapshot;
  }

  function setSetting(key, value) {
    const s = load();
    const fieldSchema = fullSchema[key];
    let normalizedVal = fieldSchema ? normalizeFieldValue(key, value, fieldSchema) : value;

    const notifications = [];
    const changedCoreKeys = [];

    // BUG-5 跨字段不变量：loopMin / loopMax 协同校验
    if (key === "loopMax" && typeof s.loopMin === "number" && normalizedVal < s.loopMin) {
      normalizedVal = s.loopMin;
    }

    // 互斥开关处理（严格保留先通知被关闭项、再通知当前项的顺序）
    const peer = normalizedVal ? fieldSchema?.mutex : null;
    const peerChanged = !!(peer && s[peer]);
    if (peerChanged) {
      s[peer] = false;
      changedCoreKeys.push(peer);
      notifications.push([peer, false]);
    }

    s[key] = normalizedVal;
    if (!fieldSchema?.storage) {
      changedCoreKeys.push(key);
    }
    notifications.push([key, normalizedVal]);

    let bumpedLoopMax = false;
    if (key === "loopMin" && typeof s.loopMax === "number" && s.loopMax < normalizedVal) {
      s.loopMax = normalizedVal;
      bumpedLoopMax = true;
      changedCoreKeys.push("loopMax");
      notifications.push(["loopMax", normalizedVal]);
    }

    invalidateSnapshot();

    // 分片写入或主设置合并落盘
    if (fieldSchema?.storage) {
      backend.set(fieldSchema.storage, normalizedVal);
      emitListeners(
        shardListeners.get(fieldSchema.storage),
        `shard(${fieldSchema.storage})`,
        normalizedVal,
        { remote: false, key: fieldSchema.storage }
      );
      if (peerChanged || bumpedLoopMax) {
        persistCoreSettings(s, changedCoreKeys);
      }
    } else {
      persistCoreSettings(s, changedCoreKeys);
    }

    for (const [k, v] of notifications) {
      emitListeners(settingListeners, `setting(${k})`, k, v);
    }

    return normalizedVal;
  }

  /**
   * 原子批量更新多个设置键：仅执行一次主设置合并落盘，避免多键连写引发 N 次全量序列化。
   */
  function setSettings(patch) {
    if (!isPlainObject(patch)) return getSettings();
    const entries = Object.entries(patch);
    if (entries.length === 0) return getSettings();

    const s = load();
    const notifications = [];
    const changedCoreKeys = new Set();
    const changedShards = new Map();

    for (const [key, value] of entries) {
      if (key === "schemaVersion") continue;
      const fieldSchema = fullSchema[key];
      let normalizedVal = fieldSchema ? normalizeFieldValue(key, value, fieldSchema) : value;

      if (key === "loopMax" && typeof s.loopMin === "number" && normalizedVal < s.loopMin) {
        normalizedVal = s.loopMin;
      }

      const peer = normalizedVal ? fieldSchema?.mutex : null;
      if (peer && s[peer]) {
        s[peer] = false;
        changedCoreKeys.add(peer);
        notifications.push([peer, false]);
      }

      s[key] = normalizedVal;
      if (fieldSchema?.storage) {
        changedShards.set(fieldSchema.storage, normalizedVal);
      } else {
        changedCoreKeys.add(key);
      }
      notifications.push([key, normalizedVal]);

      if (key === "loopMin" && typeof s.loopMax === "number" && s.loopMax < normalizedVal) {
        s.loopMax = normalizedVal;
        changedCoreKeys.add("loopMax");
        notifications.push(["loopMax", normalizedVal]);
      }
    }

    invalidateSnapshot();

    if (changedCoreKeys.size > 0) {
      persistCoreSettings(s, Array.from(changedCoreKeys));
    }
    for (const [shardKey, val] of changedShards.entries()) {
      backend.set(shardKey, val);
      emitListeners(shardListeners.get(shardKey), `shard(${shardKey})`, val, {
        remote: false,
        key: shardKey,
      });
    }

    const deduped = [];
    const lastIdxByKey = new Map();
    for (const pair of notifications) {
      const prevIdx = lastIdxByKey.get(pair[0]);
      if (prevIdx !== undefined) {
        deduped[prevIdx] = pair;
      } else {
        lastIdxByKey.set(pair[0], deduped.length);
        deduped.push(pair);
      }
    }
    for (const [k, v] of deduped) {
      emitListeners(settingListeners, `setting(${k})`, k, v);
    }

    return getSettings();
  }

  function onSettingChange(fn) {
    settingListeners.add(fn);
    return () => settingListeners.delete(fn);
  }

  function getShard(shardKey, fallback) {
    migrateIfNeeded();
    ensureSyncWatchers();
    const raw = backend.get(shardKey, undefined);
    if (raw === undefined) {
      return fallback !== undefined ? fallback : getShardDefault(shardKey);
    }
    return normalizeShardValue(shardKey, raw);
  }

  function setShard(shardKey, value) {
    migrateIfNeeded();
    ensureSyncWatchers();
    const normalized = normalizeShardValue(shardKey, value);
    backend.set(shardKey, normalized);

    // 同步回映射了该分片的 setting 字段
    for (const [fieldKey, def] of Object.entries(fullSchema)) {
      if (def.storage === shardKey) {
        if (cache) {
          cache[fieldKey] = normalized;
          invalidateSnapshot();
        }
        emitListeners(settingListeners, `setting(${fieldKey})`, fieldKey, normalized);
      }
    }

    emitListeners(shardListeners.get(shardKey), `shard(${shardKey})`, normalized, {
      remote: false,
      key: shardKey,
    });
    return normalized;
  }

  function onShardChange(shardKey, fn) {
    ensureSyncWatchers();
    watchStorageKey(shardKey);
    if (!shardListeners.has(shardKey)) shardListeners.set(shardKey, new Set());
    shardListeners.get(shardKey).add(fn);
    return () => shardListeners.get(shardKey)?.delete(fn);
  }

  function registerSettingsSchema(extraSchema = {}) {
    if (!isPlainObject(extraSchema)) return;
    let changed = false;
    for (const [key, def] of Object.entries(extraSchema)) {
      if (!isPlainObject(def)) continue;
      fullSchema[key] = { ...def };
      changed = true;
      if (cache) {
        if (def.storage) {
          const raw = backend.get(def.storage, undefined);
          const candidate = raw !== undefined ? raw : cache[key];
          cache[key] = normalizeFieldValue(key, candidate, def);
        } else {
          cache[key] = normalizeFieldValue(key, cache[key], def);
        }
        invalidateSnapshot();
      }
    }
    if (changed && cache) ensureSyncWatchers();
  }

  function exportAllConfig() {
    const s = load();
    const settingsCopy = splitSettingsForPersist(s);
    delete settingsCopy.schemaVersion;

    const shards = {};
    for (const shardKey of getAllKnownShardKeys()) {
      shards[shardKey] = getShard(shardKey);
    }

    return {
      app: "DouyinEX",
      schemaVersion: SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      settings: settingsCopy,
      shards,
    };
  }

  function importAllConfig(input) {
    let parsed = input;
    if (typeof input === "string") {
      try {
        parsed = JSON.parse(input);
      } catch (err) {
        throw new Error(`Invalid JSON config: ${err.message}`);
      }
    }
    if (!isPlainObject(parsed)) {
      throw new Error("Invalid config payload: expected a JSON object");
    }
    if (parsed.app !== undefined && parsed.app !== "DouyinEX") {
      throw new Error(`Unsupported config app: ${String(parsed.app)}`);
    }

    let incomingSettings;
    let incomingShards = {};

    if (parsed.settings !== undefined || parsed.shards !== undefined) {
      if (parsed.settings !== undefined && !isPlainObject(parsed.settings)) {
        throw new Error("Invalid config payload: settings must be an object");
      }
      if (parsed.shards !== undefined && !isPlainObject(parsed.shards)) {
        throw new Error("Invalid config payload: shards must be an object");
      }
      incomingSettings = parsed.settings || {};
      incomingShards = parsed.shards || {};
    } else {
      // 兼容直接导入平铺设置对象（v1 格式备份）
      const knownKeys = Object.keys(fullSchema);
      const hasKnown = Object.keys(parsed).some((k) => knownKeys.includes(k));
      if (!hasKnown) {
        throw new Error("Invalid config payload: no recognized DouyinEX settings found");
      }
      incomingSettings = parsed;
    }

    const prev = { ...load() };
    const mergedForNorm = { ...incomingSettings };
    for (const [fieldKey, shardKey] of getShardedFieldMap()) {
      if (shardKey in incomingShards) {
        mergedForNorm[fieldKey] = incomingShards[shardKey];
      }
    }

    // 事务化校验：全部归一化无错后再落地写入
    const nextSettings = normalizeSettingsObject(mergedForNorm);
    const nextShards = {};
    for (const [shardKey, val] of Object.entries(incomingShards)) {
      if (!shardKey.startsWith("dyex:")) continue;
      nextShards[shardKey] = normalizeShardValue(shardKey, val);
    }
    for (const [fieldKey, shardKey] of getShardedFieldMap()) {
      nextShards[shardKey] = nextSettings[fieldKey];
    }

    cache = nextSettings;
    invalidateSnapshot();
    backend.set(STORAGE_KEYS.SETTINGS, splitSettingsForPersist(nextSettings));
    for (const [shardKey, val] of Object.entries(nextShards)) {
      backend.set(shardKey, val);
      emitListeners(shardListeners.get(shardKey), `shard(${shardKey})`, val, {
        remote: false,
        key: shardKey,
      });
    }

    const updatedKeys = [];
    for (const k of new Set([...Object.keys(prev), ...Object.keys(nextSettings)])) {
      if (JSON.stringify(prev[k]) !== JSON.stringify(nextSettings[k])) {
        updatedKeys.push(k);
        emitListeners(settingListeners, `setting(${k})`, k, nextSettings[k]);
      }
    }

    return {
      ok: true,
      updatedKeys,
      shardsUpdated: Object.keys(nextShards),
    };
  }

  function resetAllConfig({ keepShards = [], keepKeys = [], includeShards = true } = {}) {
    const prev = { ...load() };
    const keepKeySet = new Set(keepKeys);
    const keepShardSet = new Set(keepShards);

    const defaults = buildDefaultsFromSchema(fullSchema);
    for (const k of keepKeySet) {
      if (k in prev) defaults[k] = prev[k];
    }
    for (const [fieldKey, shardKey] of getShardedFieldMap()) {
      if (keepShardSet.has(shardKey) || !includeShards) {
        defaults[fieldKey] = prev[fieldKey];
      }
    }

    const next = normalizeSettingsObject(defaults);
    cache = next;
    invalidateSnapshot();
    backend.set(STORAGE_KEYS.SETTINGS, splitSettingsForPersist(next));

    if (includeShards) {
      for (const shardKey of getAllKnownShardKeys()) {
        if (keepShardSet.has(shardKey)) continue;
        const defVal = getShardDefault(shardKey);
        backend.set(shardKey, defVal);
        emitListeners(shardListeners.get(shardKey), `shard(${shardKey})`, defVal, {
          remote: false,
          key: shardKey,
        });
      }
    }

    for (const k of new Set([...Object.keys(prev), ...Object.keys(next)])) {
      if (JSON.stringify(prev[k]) !== JSON.stringify(next[k])) {
        emitListeners(settingListeners, `setting(${k})`, k, next[k]);
      }
    }

    return getSettings();
  }

  function resetSettingsCacheForTest(initial = {}) {
    migratedChecked = true;
    cache = normalizeSettingsObject(initial);
    invalidateSnapshot();
    return getSettings();
  }

  function destroy() {
    for (const unsub of backendUnsubs.values()) {
      try {
        unsub();
      } catch {}
    }
    backendUnsubs.clear();
  }

  return {
    SCHEMA_VERSION,
    STORAGE_KEYS,
    get schema() {
      return { ...fullSchema };
    },
    normalizeSettings: normalizeSettingsObject,
    migrateIfNeeded,
    registerSettingsSchema,
    peekFlag,
    getSettings,
    setSetting,
    setSettings,
    onSettingChange,
    getShard,
    setShard,
    onShardChange,
    exportAllConfig,
    importAllConfig,
    resetAllConfig,
    resetSettingsCacheForTest,
    destroy,
  };
}

/**
 * 跨标签页选主（Leader Election）：
 * 优先 BroadcastChannel + localStorage 心跳租约锁；无 BroadcastChannel 时自动纯 localStorage 选主。
 */
export function createLeaderElection(
  name,
  {
    leaseMs = 10000,
    heartbeatMs = 3000,
    BroadcastChannelCtor = typeof BroadcastChannel === "function" ? BroadcastChannel : null,
    storage = typeof localStorage !== "undefined" ? localStorage : null,
    now = () => Date.now(),
    tabId = `tab_${Math.random().toString(36).slice(2, 10)}_${Date.now().toString(36)}`,
  } = {}
) {
  const lockKey = `dyex:leader:${name}`;
  const channelName = `dyex-leader-${name}`;
  const leaderListeners = new Set();
  const messageListeners = new Set();
  let channel = null;
  let timer = null;
  let leader = false;
  let running = false;

  function setLeaderState(next) {
    if (leader === next) return;
    leader = next;
    leaderListeners.forEach((fn) => {
      try {
        fn(leader);
      } catch {}
    });
  }

  function readLease() {
    if (!storage) return null;
    try {
      const raw = storage.getItem(lockKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed.tabId === "string" ? parsed : null;
    } catch {
      return null;
    }
  }

  function writeLease(ts) {
    if (!storage) return;
    try {
      storage.setItem(lockKey, JSON.stringify({ tabId, expiresAt: ts + leaseMs, updatedAt: ts }));
    } catch {}
  }

  function tryAcquireOrRenew() {
    const ts = now();
    if (!storage) {
      // 无 localStorage 时单页或纯 BroadcastChannel 模式下默认成主
      setLeaderState(true);
      channel?.postMessage({ type: "heartbeat", tabId, ts });
      return true;
    }
    const cur = readLease();
    if (!cur || cur.tabId === tabId || cur.expiresAt <= ts) {
      writeLease(ts);
      // 回读确认无并发写入冲突
      const verify = readLease();
      const won = !verify || verify.tabId === tabId;
      setLeaderState(won);
      if (won) channel?.postMessage({ type: "heartbeat", tabId, ts });
      return won;
    }
    setLeaderState(false);
    return false;
  }

  function handleUnload() {
    stop();
  }

  function start() {
    if (running) return leader;
    running = true;

    if (BroadcastChannelCtor) {
      try {
        channel = new BroadcastChannelCtor(channelName);
        channel.onmessage = (e) => {
          const msg = e && e.data;
          if (!msg || msg.tabId === tabId) return;
          if (msg.type === "heartbeat") {
            if (!storage) {
              // 纯通道模式按 tabId 字典序裁决，避免双主
              if (msg.tabId < tabId) setLeaderState(false);
            } else {
              const cur = readLease();
              if (cur && cur.tabId !== tabId && cur.expiresAt > now()) {
                setLeaderState(false);
              }
            }
          } else if (msg.type === "resign") {
            tryAcquireOrRenew();
          } else if (msg.type === "broadcast") {
            messageListeners.forEach((fn) => {
              try {
                fn(msg.payload, msg);
              } catch {}
            });
          }
        };
      } catch {
        channel = null;
      }
    }

    tryAcquireOrRenew();
    timer = setInterval(tryAcquireOrRenew, heartbeatMs);

    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      window.addEventListener("pagehide", handleUnload);
      window.addEventListener("beforeunload", handleUnload);
    }

    return leader;
  }

  function stop() {
    if (!running) return;
    running = false;
    clearInterval(timer);
    timer = null;

    if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
      window.removeEventListener("pagehide", handleUnload);
      window.removeEventListener("beforeunload", handleUnload);
    }

    const wasLeader = leader;
    if (wasLeader && storage) {
      const cur = readLease();
      if (cur && cur.tabId === tabId) {
        try {
          storage.removeItem(lockKey);
        } catch {}
      }
    }
    if (wasLeader && channel) {
      try {
        channel.postMessage({ type: "resign", tabId, ts: now() });
      } catch {}
    }
    if (channel) {
      try {
        channel.close();
      } catch {}
      channel = null;
    }
    setLeaderState(false);
  }

  return {
    tabId,
    start,
    stop,
    isLeader: () => leader,
    tick: tryAcquireOrRenew,
    onLeaderChange(fn) {
      leaderListeners.add(fn);
      return () => leaderListeners.delete(fn);
    },
    broadcast(payload) {
      if (channel) {
        try {
          channel.postMessage({ type: "broadcast", tabId, payload, ts: now() });
        } catch {}
      }
    },
    onMessage(fn) {
      messageListeners.add(fn);
      return () => messageListeners.delete(fn);
    },
  };
}

// 默认全局单例（供所有模块与 common/settings.js 共享）
export const storage = createStorage();

export const normalizeSettings = (raw) => storage.normalizeSettings(raw);
export const registerSettingsSchema = (s) => storage.registerSettingsSchema(s);
export const peekFlag = (k, fallback) => storage.peekFlag(k, fallback);
export const getSettings = () => storage.getSettings();
export const setSetting = (k, v) => storage.setSetting(k, v);
export const setSettings = (patch) => storage.setSettings(patch);
export const onSettingChange = (fn) => storage.onSettingChange(fn);
export const getShard = (k, fallback) => storage.getShard(k, fallback);
export const setShard = (k, v) => storage.setShard(k, v);
export const onShardChange = (k, fn) => storage.onShardChange(k, fn);
export const exportAllConfig = () => storage.exportAllConfig();
export const importAllConfig = (json) => storage.importAllConfig(json);
export const resetAllConfig = (opts) => storage.resetAllConfig(opts);
export const resetSettingsCacheForTest = (init) => storage.resetSettingsCacheForTest(init);
