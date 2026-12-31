/**
 * DOM 辅助兼容层（委派跨 realm 判定，纯 Node 安全）。
 */

import { isElement } from "../core/player.js";

export { isElement };

export function sleep(ms, signal = null) {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(t);
      resolve();
    };
    const t = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

/** 轮询等待选择器出现，超时或 signal 中止返回 null */
export async function waitFor(selector, timeout = 15000, interval = 300, signal = null) {
  if (typeof document === "undefined" || signal?.aborted) return null;
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (signal?.aborted) return null;
    const el = document.querySelector(selector);
    if (el) return el;
    await sleep(interval, signal);
  }
  return signal?.aborted ? null : document.querySelector(selector);
}

let toastTimer = null;
export function toast(msg, type = "info") {
  if (typeof document === "undefined") return;
  const host = document.fullscreenElement || document.webkitFullscreenElement || document.body;
  if (!host) return;
  let el = document.getElementById("dyex-toast");
  if (!el) {
    el = document.createElement("div");
    el.id = "dyex-toast";
  }
  if (el.parentNode !== host) {
    host.appendChild(el);
  }
  el.textContent = msg;
  el.dataset.type = type;
  el.classList.add("is-show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("is-show"), 2000);
}
