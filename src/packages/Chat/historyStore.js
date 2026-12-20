import { storage, STORAGE_KEYS } from "../../core/storage.js";
import { normalizeHistory, pushHistory } from "../../lib/history.js";

/**
 * 「我发送过的弹幕」历史（F040，容量支持最高 200 条，分片键 `dyex:history`）：
 * 清洗与上限逻辑在 src/lib/history.js，本模块负责读写 `dyex:history` 分片与脚本自发标记。
 */

export const HISTORY_CAPACITY_MIN = 10;
export const HISTORY_CAPACITY_MAX = 200;

let selfSendAt = 0;

function resolveStorage(storeOrCtx) {
  if (!storeOrCtx) return storage;
  if (typeof storeOrCtx.getShard === "function") return storeOrCtx;
  if (storeOrCtx.storage && typeof storeOrCtx.storage.getShard === "function") {
    return storeOrCtx.storage;
  }
  return storage;
}

export function markSelfSend(now = Date.now()) {
  selfSendAt = now;
}

export function isSelfSendRecent(ms = 2000, now = Date.now()) {
  return now - selfSendAt < ms;
}

export function resetSelfSendForTest() {
  selfSendAt = 0;
}

export function getHistoryLimit(storeOrCtx) {
  const store = resolveStorage(storeOrCtx);
  const raw = Number(store.getSettings?.().chatHistoryMax);
  if (!Number.isFinite(raw) || raw <= 0) return HISTORY_CAPACITY_MAX;
  return Math.min(HISTORY_CAPACITY_MAX, Math.max(HISTORY_CAPACITY_MIN, Math.round(raw)));
}

export function getChatHistory(storeOrCtx) {
  const store = resolveStorage(storeOrCtx);
  const limit = getHistoryLimit(store);
  const raw = store.getShard(STORAGE_KEYS.HISTORY, []);
  return normalizeHistory(raw, limit);
}

export function recordSent(text, storeOrCtx) {
  const store = resolveStorage(storeOrCtx);
  const limit = getHistoryLimit(store);
  const cur = getChatHistory(store);
  const next = pushHistory(cur, text, limit);
  if (next.length === cur.length && next.every((v, i) => v === cur[i])) return false;
  store.setShard(STORAGE_KEYS.HISTORY, next);
  return true;
}

export function clearChatHistory(storeOrCtx) {
  const store = resolveStorage(storeOrCtx);
  store.setShard(STORAGE_KEYS.HISTORY, []);
}
