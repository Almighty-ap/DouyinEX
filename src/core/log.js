/**
 * 极简零 DOM 核心日志工具（纯 Node / 浏览器通用，前缀 `[DouyinEX]`）：
 * - 替代核心模块的静默 `catch {}`，避免吞掉关键故障同时防止高频路径刷屏。
 */

const PREFIX = "[DouyinEX]";
const MAX_ONCE_KEYS = 200;
const warnedKeys = new Set();

function safeConsole(method, args) {
  try {
    if (typeof console !== "undefined" && typeof console[method] === "function") {
      console[method](...args);
    }
  } catch {}
}

function formatHead(tag, msg) {
  return tag ? `${PREFIX}[${tag}] ${msg}` : `${PREFIX} ${msg}`;
}

export function warn(tag, msg, err) {
  const head = formatHead(tag, msg);
  if (err !== undefined) safeConsole("warn", [head, err]);
  else safeConsole("warn", [head]);
}

export function error(tag, msg, err) {
  const head = formatHead(tag, msg);
  if (err !== undefined) safeConsole("error", [head, err]);
  else safeConsole("error", [head]);
}

export function warnOncePerKey(key, msg, err) {
  const k = String(key || msg || "default");
  if (warnedKeys.has(k)) return false;
  if (warnedKeys.size >= MAX_ONCE_KEYS) {
    const oldest = warnedKeys.values().next().value;
    warnedKeys.delete(oldest);
  }
  warnedKeys.add(k);
  warn(k, msg, err);
  return true;
}

export function resetLogWarningsForTest() {
  warnedKeys.clear();
}
