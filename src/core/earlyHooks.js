/**
 * Stage 1（`@run-at document-start`，< 2ms）早期钩子中心。
 *
 * 硬约束：
 * 1. 严禁访问 `document.head` 或 `document.body`（`document-start` 时二者为 `null`）；
 * 2. 覆写 `document.hasFocus` 前必须缓存原生 `Document.prototype.hasFocus` 并暴露 `isRealDocumentFocused()`；
 * 3. `fetch` 嗅探必须 `response.clone()` + `toString()` 伪装，且对外暴露的 `liveFetch()` 始终调用实时 `targetWin.fetch`
 *    （确保走过 `bdms` 签名补丁，绝不调用缓存的裸 `origFetch`）；
 * 4. `XHR` 嗅探必须先校验 `xhr.responseType === "" || xhr.responseType === "text"` 再读 `responseText`，
 *    否则只传 `xhr.response` 防止 `InvalidStateError`。
 */

import { warnOncePerKey } from "./log.js";

const ENTER_URL_RE = /\/webcast\/room\/web\/enter\b/;
const ENTER_CACHE_MAX = 20;

function getDefaultWindow() {
  if (typeof unsafeWindow !== "undefined") return unsafeWindow;
  if (typeof window !== "undefined") return window;
  return globalThis;
}

function disguiseAsNative(fn, origFn, fallbackName = "") {
  try {
    const nativeStr =
      typeof origFn === "function"
        ? Function.prototype.toString.call(origFn)
        : `function ${fallbackName}() { [native code] }`;
    Object.defineProperty(fn, "toString", {
      value: () => nativeStr,
      configurable: true,
      writable: true,
      enumerable: false,
    });
    if (origFn && typeof origFn.name === "string") {
      Object.defineProperty(fn, "name", {
        value: origFn.name,
        configurable: true,
      });
    }
  } catch {}
  return fn;
}

function matchUrl(matcher, url, meta) {
  if (!matcher) return true;
  if (typeof matcher === "string") return url.includes(matcher);
  if (matcher instanceof RegExp) return matcher.test(url);
  if (typeof matcher === "function") {
    try {
      return !!matcher(url, meta);
    } catch {
      return false;
    }
  }
  return false;
}

function extractRequestUrl(input) {
  if (typeof input === "string") return input;
  if (input && typeof input.url === "string") return input.url;
  try {
    return String(input || "");
  } catch {
    return "";
  }
}

function extractWebRid(url, payload) {
  if (typeof url === "string") {
    const m = url.match(/[?&](?:live_)?web_rid=([^&#]+)/i);
    if (m && m[1]) {
      try {
        return decodeURIComponent(m[1]);
      } catch {
        return m[1];
      }
    }
  }
  const d = payload?.data;
  if (d?.enter_room_id) return String(d.enter_room_id);
  const first = Array.isArray(d?.data) ? d.data[0] : null;
  if (first?.id_str) return String(first.id_str);
  return null;
}

/**
 * 创建可独立实例化与测试的早期钩子容器。
 */
export function createEarlyHooks(targetWin = getDefaultWindow()) {
  const doc = targetWin?.document || (typeof document !== "undefined" ? document : null);

  // 在任何覆写前立即缓存原生 Document.prototype.hasFocus
  const nativeHasFocus =
    (targetWin?.Document?.prototype &&
      typeof targetWin.Document.prototype.hasFocus === "function" &&
      targetWin.Document.prototype.hasFocus) ||
    (doc && typeof doc.hasFocus === "function" && doc.hasFocus) ||
    null;

  const fetchSubs = new Set();
  const xhrSubs = new Set();
  const wsMsgSubs = new Set();
  const roomEnterSubs = new Set();

  const enterCacheByRid = new Map();
  let latestEnter = null;

  let installed = false;
  let fetchPatched = false;
  let xhrPatched = false;
  let wsPatched = false;
  let canvasPatched = false;
  let keepalivePatched = false;
  let keepaliveListenersAttached = false;

  let keepaliveEnabled = false;
  let blockP2PEnabled = false;
  let preserveDrawingBufferEnabled = false;
  const savedRtc = new Map();

  function recordRoomEnter(url, payload) {
    if (!payload || typeof payload !== "object") return;
    const webRid = extractWebRid(url, payload);
    const entry = {
      webRid,
      url,
      payload,
      capturedAt: Date.now(),
    };
    latestEnter = entry;
    if (webRid) {
      if (enterCacheByRid.has(webRid)) enterCacheByRid.delete(webRid);
      enterCacheByRid.set(webRid, entry);
      while (enterCacheByRid.size > ENTER_CACHE_MAX) {
        const oldestKey = enterCacheByRid.keys().next().value;
        enterCacheByRid.delete(oldestKey);
      }
    }
    roomEnterSubs.forEach((cb) => {
      try {
        cb(entry);
      } catch (err) {
        warnOncePerKey("earlyHooks:roomEnterSub", "roomEnter listener threw", err);
      }
    });
  }

  function isRealDocumentFocused() {
    if (!doc) return true;
    if (typeof nativeHasFocus === "function") {
      try {
        return !!nativeHasFocus.call(doc);
      } catch {
        return true;
      }
    }
    return true;
  }

  function patchFetch() {
    if (fetchPatched || !targetWin || typeof targetWin.fetch !== "function") return;
    const origFetch = targetWin.fetch;

    const wrappedFetch = function (...args) {
      const url = extractRequestUrl(args[0]);
      const method = String(args[1]?.method || args[0]?.method || "GET").toUpperCase();
      const promise = origFetch.apply(this || targetWin, args);

      if (fetchSubs.size > 0 && promise && typeof promise.then === "function") {
        const matched = [];
        for (const sub of fetchSubs) {
          if (matchUrl(sub.matcher, url, { method })) matched.push(sub);
        }
        if (matched.length > 0) {
          promise.then(
            (response) => {
              if (!response || typeof response.clone !== "function") return;
              for (const sub of matched) {
                let cloned = null;
                try {
                  cloned = response.clone();
                } catch {
                  continue;
                }
                try {
                  sub.cb({
                    url,
                    method,
                    status: response.status,
                    ok: response.ok,
                    headers: response.headers,
                    response: cloned,
                    getText: () => cloned.text(),
                    getJson: () => cloned.json(),
                    getArrayBuffer: () => cloned.arrayBuffer(),
                    args,
                  });
                } catch (err) {
                  warnOncePerKey("earlyHooks:fetchSub", "fetch subscriber threw", err);
                }
              }
            },
            () => {}
          );
        }
      }

      return promise;
    };

    disguiseAsNative(wrappedFetch, origFetch, "fetch");
    try {
      targetWin.fetch = wrappedFetch;
      fetchPatched = true;
    } catch (err) {
      warnOncePerKey("earlyHooks:patchFetch", "failed to patch fetch", err);
    }
  }

  function patchXhr() {
    if (xhrPatched || !targetWin || typeof targetWin.XMLHttpRequest !== "function") return;
    const proto = targetWin.XMLHttpRequest.prototype;
    if (!proto || typeof proto.open !== "function" || typeof proto.send !== "function") return;

    const metaMap = new WeakMap();
    const origOpen = proto.open;
    const origSend = proto.send;

    const wrappedOpen = function (method, url, ...rest) {
      metaMap.set(this, {
        method: String(method || "GET").toUpperCase(),
        url: String(url || ""),
      });
      return origOpen.call(this, method, url, ...rest);
    };

    const wrappedSend = function (...args) {
      if (xhrSubs.size > 0) {
        const info = metaMap.get(this) || { method: "GET", url: "" };
        const matched = [];
        for (const sub of xhrSubs) {
          if (matchUrl(sub.matcher, info.url, info)) matched.push(sub);
        }
        if (matched.length > 0 && typeof this.addEventListener === "function") {
          this.addEventListener("load", () => {
            const responseType = this.responseType || "";
            const isText = responseType === "" || responseType === "text";
            let responseText = null;
            let response = undefined;
            if (isText) {
              try {
                responseText = this.responseText;
                response = responseText;
              } catch {}
            } else {
              try {
                response = this.response;
              } catch {}
            }
            for (const sub of matched) {
              try {
                sub.cb({
                  url: info.url,
                  method: info.method,
                  status: this.status,
                  responseType,
                  responseText,
                  response,
                  xhr: this,
                });
              } catch (err) {
                warnOncePerKey("earlyHooks:xhrSub", "XHR subscriber threw", err);
              }
            }
          });
        }
      }
      return origSend.apply(this, args);
    };

    disguiseAsNative(wrappedOpen, origOpen, "open");
    disguiseAsNative(wrappedSend, origSend, "send");
    try {
      proto.open = wrappedOpen;
      try {
        proto.send = wrappedSend;
      } catch (sendErr) {
        try {
          proto.open = origOpen;
        } catch {}
        throw sendErr;
      }
      xhrPatched = true;
    } catch (err) {
      warnOncePerKey("earlyHooks:patchXhr", "failed to patch XMLHttpRequest", err);
    }
  }

  function patchWebSocket() {
    if (wsPatched || !targetWin || typeof targetWin.WebSocket !== "function") return;
    const OrigWS = targetWin.WebSocket;

    const WrappedWS = function WebSocket(url, protocols) {
      const ws =
        protocols !== undefined ? new OrigWS(url, protocols) : new OrigWS(url);
      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("message", (event) => {
          if (wsMsgSubs.size === 0) return;
          const wsUrl = String(ws.url || url || "");
          wsMsgSubs.forEach((cb) => {
            try {
              cb({ url: wsUrl, data: event.data, socket: ws, event });
            } catch (err) {
              warnOncePerKey("earlyHooks:wsSub", "WebSocket subscriber threw", err);
            }
          });
        });
      }
      return ws;
    };

    WrappedWS.prototype = OrigWS.prototype;
    for (const k of ["CONNECTING", "OPEN", "CLOSING", "CLOSED"]) {
      if (k in OrigWS) WrappedWS[k] = OrigWS[k];
    }
    try {
      Object.setPrototypeOf(WrappedWS, OrigWS);
    } catch {}
    disguiseAsNative(WrappedWS, OrigWS, "WebSocket");

    try {
      targetWin.WebSocket = WrappedWS;
      wsPatched = true;
    } catch (err) {
      warnOncePerKey("earlyHooks:patchWebSocket", "failed to patch WebSocket", err);
    }
  }

  function ensureKeepalivePatch() {
    if (keepalivePatched || !doc) return;

    const docProto = targetWin?.Document?.prototype || Object.getPrototypeOf(doc);
    const origHidden = docProto && Object.getOwnPropertyDescriptor(docProto, "hidden");
    const origVis = docProto && Object.getOwnPropertyDescriptor(docProto, "visibilityState");
    const origWebkitHidden = docProto && Object.getOwnPropertyDescriptor(docProto, "webkitHidden");
    const origWebkitVis =
      docProto && Object.getOwnPropertyDescriptor(docProto, "webkitVisibilityState");

    let patchFailed = false;

    const defineGetter = (prop, origDesc, fakeVal) => {
      try {
        Object.defineProperty(doc, prop, {
          configurable: true,
          get() {
            if (keepaliveEnabled) return fakeVal;
            if (origDesc && typeof origDesc.get === "function") {
              return origDesc.get.call(this);
            }
            return fakeVal === false ? false : "visible";
          },
        });
      } catch (err) {
        patchFailed = true;
        warnOncePerKey(`earlyHooks:keepalive:${prop}`, `failed to patch document.${prop}`, err);
      }
    };

    defineGetter("hidden", origHidden, false);
    defineGetter("visibilityState", origVis, "visible");
    if (origWebkitHidden || "webkitHidden" in doc) {
      defineGetter("webkitHidden", origWebkitHidden, false);
    }
    if (origWebkitVis || "webkitVisibilityState" in doc) {
      defineGetter("webkitVisibilityState", origWebkitVis, "visible");
    }

    const patchedHasFocus = function hasFocus() {
      if (keepaliveEnabled) return true;
      return isRealDocumentFocused();
    };
    disguiseAsNative(patchedHasFocus, nativeHasFocus, "hasFocus");
    try {
      Object.defineProperty(doc, "hasFocus", {
        configurable: true,
        writable: true,
        value: patchedHasFocus,
      });
    } catch (err) {
      patchFailed = true;
      warnOncePerKey("earlyHooks:keepalive:hasFocus", "failed to patch document.hasFocus", err);
    }

    if (!keepaliveListenersAttached) {
      const blockEvent = (e) => {
        if (!keepaliveEnabled) return;
        try {
          e.stopImmediatePropagation();
        } catch {}
      };
      if (typeof doc.addEventListener === "function") {
        doc.addEventListener("visibilitychange", blockEvent, true);
        doc.addEventListener("webkitvisibilitychange", blockEvent, true);
      }
      if (targetWin && typeof targetWin.addEventListener === "function") {
        targetWin.addEventListener("blur", blockEvent, true);
      }
      keepaliveListenersAttached = true;
    }

    if (!patchFailed) {
      keepalivePatched = true;
    }
  }

  function ensureCanvasPatch() {
    if (canvasPatched || !targetWin?.HTMLCanvasElement?.prototype) return;
    const proto = targetWin.HTMLCanvasElement.prototype;
    if (typeof proto.getContext !== "function") return;
    const origGetContext = proto.getContext;

    const wrappedGetContext = function (type, attrs, ...rest) {
      if (
        preserveDrawingBufferEnabled &&
        (type === "webgl" || type === "webgl2" || type === "experimental-webgl")
      ) {
        const mergedAttrs =
          attrs && typeof attrs === "object"
            ? { ...attrs, preserveDrawingBuffer: true }
            : { preserveDrawingBuffer: true };
        return origGetContext.call(this, type, mergedAttrs, ...rest);
      }
      return origGetContext.call(this, type, attrs, ...rest);
    };

    disguiseAsNative(wrappedGetContext, origGetContext, "getContext");
    try {
      proto.getContext = wrappedGetContext;
      canvasPatched = true;
    } catch (err) {
      warnOncePerKey("earlyHooks:patchCanvas", "failed to patch canvas getContext", err);
    }
  }

  function onFetchResponse(matcher, cb) {
    if (typeof cb !== "function") return () => {};
    patchFetch();
    const sub = { matcher, cb };
    fetchSubs.add(sub);
    return () => fetchSubs.delete(sub);
  }

  function onXhrResponse(matcher, cb) {
    if (typeof cb !== "function") return () => {};
    patchXhr();
    const sub = { matcher, cb };
    xhrSubs.add(sub);
    return () => xhrSubs.delete(sub);
  }

  function onWebSocketMessage(cb) {
    if (typeof cb !== "function") return () => {};
    patchWebSocket();
    wsMsgSubs.add(cb);
    return () => wsMsgSubs.delete(cb);
  }

  function enableKeepalive() {
    ensureKeepalivePatch();
    keepaliveEnabled = true;
  }

  function disableKeepalive() {
    keepaliveEnabled = false;
  }

  function isKeepaliveEnabled() {
    return keepaliveEnabled;
  }

  function enableBlockP2P() {
    if (!targetWin || blockP2PEnabled) return;
    let failed = false;
    for (const key of ["RTCPeerConnection", "webkitRTCPeerConnection", "mozRTCPeerConnection"]) {
      const hadKey = key in targetWin;
      if (hadKey && !savedRtc.has(key)) {
        savedRtc.set(key, targetWin[key]);
      }
      try {
        Object.defineProperty(targetWin, key, {
          value: undefined,
          configurable: true,
          writable: true,
        });
      } catch {
        try {
          targetWin[key] = undefined;
        } catch (err) {
          if (hadKey) {
            failed = true;
            warnOncePerKey(`earlyHooks:blockP2P:${key}`, `failed to disable ${key}`, err);
          }
        }
      }
    }
    if (!failed) {
      blockP2PEnabled = true;
    }
  }

  function disableBlockP2P() {
    if (!targetWin || (!blockP2PEnabled && savedRtc.size === 0)) return;
    blockP2PEnabled = false;
    for (const [key, orig] of savedRtc.entries()) {
      try {
        Object.defineProperty(targetWin, key, {
          value: orig,
          configurable: true,
          writable: true,
        });
      } catch {
        try {
          targetWin[key] = orig;
        } catch (err) {
          warnOncePerKey(`earlyHooks:restoreP2P:${key}`, `failed to restore ${key}`, err);
        }
      }
    }
    savedRtc.clear();
  }

  function enablePreserveDrawingBuffer() {
    ensureCanvasPatch();
    preserveDrawingBufferEnabled = true;
  }

  function disablePreserveDrawingBuffer() {
    preserveDrawingBufferEnabled = false;
  }

  /**
   * 始终调用页面当前实时的 `targetWin.fetch`（经 `bdms` 补丁签名后的版本），绝不绕回早期裸 `origFetch`。
   */
  function liveFetch(...args) {
    const fn = targetWin?.fetch;
    if (typeof fn !== "function") {
      return Promise.reject(new Error("liveFetch: fetch is unavailable in current environment"));
    }
    return fn.apply(targetWin, args);
  }

  function installEarlyHooks() {
    if (installed) return;
    installed = true;
    patchFetch();
    patchXhr();

    // 内置被动捕获 /webcast/room/web/enter/，供 Stage 2 StreamPro 等模块即取即用
    onFetchResponse(ENTER_URL_RE, ({ url, getJson }) => {
      getJson()
        .then((data) => recordRoomEnter(url, data))
        .catch(() => {});
    });

    onXhrResponse(ENTER_URL_RE, ({ url, responseType, responseText, response }) => {
      try {
        if (responseType === "json" && response && typeof response === "object") {
          recordRoomEnter(url, response);
        } else if (typeof responseText === "string" && responseText.trim()) {
          recordRoomEnter(url, JSON.parse(responseText));
        }
      } catch (err) {
        warnOncePerKey("earlyHooks:xhrEnterParse", "failed to parse /enter/ XHR payload", err);
      }
    });
  }

  function getCachedRoomEnter(webRid) {
    if (webRid !== undefined && webRid !== null && String(webRid).trim() !== "") {
      return enterCacheByRid.get(String(webRid)) || null;
    }
    return latestEnter;
  }

  function getLatestRoomEnter() {
    return latestEnter;
  }

  function onRoomEnterPayload(cb) {
    if (typeof cb !== "function") return () => {};
    roomEnterSubs.add(cb);
    return () => roomEnterSubs.delete(cb);
  }

  return {
    installEarlyHooks,
    onFetchResponse,
    onXhrResponse,
    onWebSocketMessage,
    liveFetch,
    enableKeepalive,
    disableKeepalive,
    isKeepaliveEnabled,
    enableBlockP2P,
    disableBlockP2P,
    enablePreserveDrawingBuffer,
    disablePreserveDrawingBuffer,
    isRealDocumentFocused,
    getCachedRoomEnter,
    getLatestRoomEnter,
    onRoomEnterPayload,
  };
}

export const earlyHooks = createEarlyHooks();

export const installEarlyHooks = () => earlyHooks.installEarlyHooks();
export const onFetchResponse = (matcher, cb) => earlyHooks.onFetchResponse(matcher, cb);
export const onXhrResponse = (matcher, cb) => earlyHooks.onXhrResponse(matcher, cb);
export const onWebSocketMessage = (cb) => earlyHooks.onWebSocketMessage(cb);
export const liveFetch = (...args) => earlyHooks.liveFetch(...args);
export const enableKeepalive = () => earlyHooks.enableKeepalive();
export const disableKeepalive = () => earlyHooks.disableKeepalive();
export const isKeepaliveEnabled = () => earlyHooks.isKeepaliveEnabled();
export const enableBlockP2P = () => earlyHooks.enableBlockP2P();
export const disableBlockP2P = () => earlyHooks.disableBlockP2P();
export const enablePreserveDrawingBuffer = () => earlyHooks.enablePreserveDrawingBuffer();
export const disablePreserveDrawingBuffer = () => earlyHooks.disablePreserveDrawingBuffer();
export const isRealDocumentFocused = () => earlyHooks.isRealDocumentFocused();
export const getCachedRoomEnter = (webRid) => earlyHooks.getCachedRoomEnter(webRid);
export const getLatestRoomEnter = () => earlyHooks.getLatestRoomEnter();
export const onRoomEnterPayload = (cb) => earlyHooks.onRoomEnterPayload(cb);
