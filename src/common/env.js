/**
 * 运行环境兼容层（纯 Node 安全）。
 */

export const hasGM = typeof GM_getValue === "function";

export const win =
  typeof unsafeWindow !== "undefined"
    ? unsafeWindow
    : typeof window !== "undefined"
      ? window
      : globalThis;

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
