/**
 * 运行环境兼容层（向后兼容 v0.1.6 调用方，纯 Node 安全）。
 */

export const hasGM = typeof GM_getValue === "function";
const PREFIX = "dyex_";

export const win =
  typeof unsafeWindow !== "undefined"
    ? unsafeWindow
    : typeof window !== "undefined"
      ? window
      : globalThis;

export function getValue(key, def) {
  if (hasGM) return GM_getValue(key, def);
  try {
    if (typeof localStorage === "undefined") return def;
    const raw = localStorage.getItem(PREFIX + key);
    return raw === null ? def : JSON.parse(raw);
  } catch {
    return def;
  }
}

export function setValue(key, value) {
  if (hasGM) return GM_setValue(key, value);
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(PREFIX + key, JSON.stringify(value));
    }
  } catch {}
}

export function copyText(text) {
  if (typeof GM_setClipboard === "function") {
    GM_setClipboard(text);
    return Promise.resolve();
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    return navigator.clipboard.writeText(text);
  }
  return Promise.reject(new Error("Clipboard API unavailable"));
}
