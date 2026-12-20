/**
 * DOM 辅助兼容层（委派核心样式与跨 realm 判定，纯 Node 安全）。
 */

import { applyStyle, removeStyle } from "../core/styles.js";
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

export function randomInt(min, max) {
  if (max < min) [min, max] = [max, min];
  return Math.floor(Math.random() * (max - min + 1)) + min;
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

/** 注入/更新 Light DOM 样式（无 document.head 时静默跳过，兼容 document-start） */
export function injectStyle(id, css) {
  if (typeof document === "undefined" || !document.head) return null;
  if (!css) {
    removeStyle(document.head, id);
    return null;
  }
  return applyStyle(document.head, id, css);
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
