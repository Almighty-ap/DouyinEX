import { win, copyText } from "../../common/env.js";
import { toast, waitFor, sleep } from "../../common/dom.js";
import { earlyHooks } from "../../core/earlyHooks.js";
import { parseLiveRoute } from "../../core/router.js";
import {
  extractStreamFromPaceF,
  parseStreamsFromRoomEnter,
  pickUrl,
  listQualities,
  QUALITY_LABEL,
} from "../../lib/stream.js";

function showToast(ctx, msg, type = "info") {
  if (ctx?.eventBus?.listenerCount?.("ui:toast") > 0) {
    ctx.eventBus.emit("ui:toast", { message: msg, msg, text: msg, type });
    return;
  }
  toast(msg, type);
}

function resolveWebRid(ctxOrWebRid) {
  if (typeof ctxOrWebRid === "string" && ctxOrWebRid.trim()) {
    return ctxOrWebRid.trim();
  }
  if (ctxOrWebRid && typeof ctxOrWebRid === "object") {
    if (ctxOrWebRid.webRid) return String(ctxOrWebRid.webRid);
    const route = ctxOrWebRid.router?.getCurrentRoute?.();
    if (route?.webRid) return String(route.webRid);
  }
  if (typeof location !== "undefined" && location?.href) {
    return parseLiveRoute(location.href).webRid;
  }
  return null;
}

/**
 * 读取当前直播间流地址（FIX BUG-2）：
 * 1. 优先读 `earlyHooks.getCachedRoomEnter(webRid)`（SPA 切房 XHR/fetch 捕获的主真源）；
 * 2. 未命中时回退至按 `webRid` / `"roomInfo"` 作用域提取的 `window.__pace_f`。
 */
export function getStreams(ctxOrOpts = null) {
  const webRid = resolveWebRid(ctxOrOpts);
  const hooks =
    (ctxOrOpts && typeof ctxOrOpts === "object" && ctxOrOpts.earlyHooks) || earlyHooks;

  if (hooks && typeof hooks.getCachedRoomEnter === "function") {
    const cached = hooks.getCachedRoomEnter(webRid);
    if (cached) {
      const fromEnter = parseStreamsFromRoomEnter(cached);
      if (fromEnter) return fromEnter;
    }
  }

  return extractStreamFromPaceF(win.__pace_f, webRid);
}

/** 复制直播流。quality 为空时取最高档；type: flv | hls */
export async function copyStream(type = "flv", quality = null, ctx = null) {
  const streams = getStreams(ctx);
  const picked = pickUrl(streams, type, quality);
  if (!picked) {
    showToast(ctx, "未获取到直播流（房间未开播或页面数据未就绪）", "error");
    return false;
  }
  await copyText(picked.url);
  showToast(ctx, `已复制 ${QUALITY_LABEL[picked.quality]} ${type.toUpperCase()} 地址`, "success");
  return true;
}

export function getStreamMenuItems(ctx = null) {
  const streams = getStreams(ctx);
  const items = [];
  for (const type of ["flv", "hls"]) {
    for (const q of listQualities(streams, type)) {
      items.push({ type, quality: q.quality, label: `${q.label} ${type.toUpperCase()}` });
    }
  }
  return items;
}

/** 自动切换到最高可用画质：从上到下依次点击，直到当前画质文案发生变化或到末尾（支持 AbortSignal） */
export async function autoHighestQuality(opts = {}) {
  const signal = opts?.signal || null;
  const waitFn = opts?.waitFor || ((sel, t) => waitFor(sel, t, 300, signal));
  if (signal?.aborted) return false;

  const current = await waitFn('[data-e2e="quality"]', 20000);
  if (signal?.aborted) return false;
  const selector = document.querySelector('[data-e2e="quality-selector"]');
  if (!current || !selector) return false;

  const before = current.textContent.trim();
  // 带「登录即享」角标的档位需要登录，点击会弹出登录框，必须跳过。
  // 注意不能看可见性：未登录时角标也是 visibility:hidden（悬停才显示）；
  // 已登录时角标节点不在 DOM 中，所以只判断节点是否存在。
  const isLoginGated = (el) =>
    Array.from(el.parentElement?.children || []).some(
      (sib) => sib !== el && sib.textContent.includes("登录即享")
    );
  const options = Array.from(selector.querySelectorAll("div")).filter(
    (el) =>
      el.children.length === 0 &&
      /原画|蓝光|超清|高清|标清/.test(el.textContent) &&
      !isLoginGated(el)
  );
  if (!options.length) return false;
  if (options[0].textContent.trim() === before) return true; // 已是最高档

  for (const opt of options) {
    if (signal?.aborted) return false;
    if (opt.textContent.trim() === before) return true;
    opt.click();
    await sleep(1200, signal);
    if (signal?.aborted) return false;
    const now = document.querySelector('[data-e2e="quality"]')?.textContent.trim();
    if (now && now !== before) return true;
  }
  return false;
}
