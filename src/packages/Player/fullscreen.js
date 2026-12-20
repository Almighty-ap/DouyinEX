import { waitFor, sleep } from "../../common/dom.js";
import { getSettings } from "../../common/settings.js";
import { win } from "../../common/env.js";
import { isElement, player as defaultPlayer } from "../../core/player.js";

let softFullActive = false;
/** 播放器原型上未被软全屏包装的原生 requestFullscreen，用于有手势时把软全屏升级为真全屏 */
let nativeRequestFull = null;
let fullGuardToken = 0;
let lastUserInputAt = 0;
let chatFoldedByUs = false;
let lastFullState = false;

/** 供原型补丁闭包访问当前活跃的 player 控制器与 eventBus（跨 SPA 切房始终保持同步） */
const activeBridge = {
  player: defaultPlayer,
  eventBus: null,
};

function setSoftFullState(active) {
  softFullActive = !!active;
  try {
    activeBridge.player?.setSoftFullscreen?.(softFullActive, activeBridge.eventBus);
  } catch {}
}

function getPlayerProxy(playerCtrl = activeBridge.player) {
  if (playerCtrl && typeof playerCtrl.getPlayerProxy === "function") {
    return playerCtrl.getPlayerProxy();
  }
  const doc = win.document || (typeof document !== "undefined" ? document : null);
  const el = doc?.querySelector?.(".douyin-player");
  if (!el) return null;
  const raw = el.wrappedJSObject || el;
  return raw._player?.proxy || null;
}

/**
 * 抖音完全全屏（H）底层依赖 player._player.proxy.requestFullscreen()。
 * 在进房自动触发（无用户手势）时，浏览器原生 Element.requestFullscreen() 会被拦截，
 * 而抖音内部直接吞掉了 reject 导致毫无反应。
 * 这里对播放器原型挂载软全屏兜底，并通过 core/player.js 统一广播全屏状态（修复 BUG-8）。
 */
function ensurePlayerFullPatch(playerCtrl = activeBridge.player) {
  const proxy = getPlayerProxy(playerCtrl);
  if (!proxy) return null;
  const proto = Object.getPrototypeOf(proxy);
  if (!proto || proto.__dyexFullPatched) return proxy;

  const origDesc = Object.getOwnPropertyDescriptor(proto, "fullscreen");
  const origReq = proto.requestFullscreen;
  const origExit = proto.exitFullscreen;

  try {
    Object.defineProperty(proto, "fullscreen", {
      configurable: true,
      get() {
        if (softFullActive) return true;
        return origDesc?.get
          ? origDesc.get.call(this)
          : !!(document.fullscreenElement || document.webkitFullscreenElement);
      },
    });
  } catch {}

  if (typeof origReq === "function") {
    nativeRequestFull = origReq;
    proto.requestFullscreen = function (...args) {
      const p = origReq.apply(this, args);
      if (p && typeof p.then === "function") {
        return p.then((res) => {
          if (!document.fullscreenElement && !document.webkitFullscreenElement) {
            setSoftFullState(true);
            try {
              this.emit("fullscreenchange", true);
            } catch {}
          } else {
            setSoftFullState(false);
          }
          return res;
        });
      }
      return p;
    };
  }

  if (typeof origExit === "function") {
    proto.exitFullscreen = function (...args) {
      if (softFullActive) {
        setSoftFullState(false);
        try {
          this.emit("fullscreenchange", false);
        } catch {}
      }
      if (document.fullscreenElement || document.webkitFullscreenElement) {
        return origExit.apply(this, args);
      }
      return Promise.resolve();
    };
  }

  proto.__dyexFullPatched = true;
  return proxy;
}

/** 通过 tooltip 文案查找「网页全屏」按钮（原生类名带哈希，文案更稳定） */
function findWebFullButton(wantExit = false) {
  if (typeof document === "undefined") return null;
  const pattern = wantExit ? /^退出网页全屏$/ : /^网页全屏$/;
  const tips = Array.from(document.querySelectorAll(".douyin-player *")).filter(
    (el) => el.children.length === 0 && pattern.test(el.textContent.trim())
  );
  const tip = tips[0];
  if (!tip) return null;
  const slot = tip.closest("slot") || tip.parentElement?.parentElement?.parentElement;
  const svgIcon = slot ? slot.querySelector("svg")?.parentElement : null;
  return svgIcon || tip.closest("div[class*='douyin-player'], div");
}

/**
 * 查找「进入全屏」按钮。
 * 抖音 .douyin-player-fullscreen 的 React onClick 绑定在 <svg> 自身而非外层 div，
 * 且 SVGElement 没有原生 .click()，触发时必须对 svg 派发冒泡 MouseEvent("click")。
 */
function findFullButton() {
  if (typeof document === "undefined" || isNativeFullscreen()) return null;
  const root = document.querySelector(".douyin-player-fullscreen");
  if (root) {
    const pop = root.querySelector(".douyin-player-popup");
    if (pop && pop.textContent.includes("退出全屏")) return null;
    return root.querySelector("svg") || root.querySelector(".douyin-player-icon") || root;
  }
  const tips = Array.from(document.querySelectorAll(".douyin-player *")).filter(
    (el) => el.children.length === 0 && /^(进入)?全屏(\s*\(H\))?$/i.test(el.textContent.trim())
  );
  const tip = tips[0];
  if (!tip) return null;
  const slot = tip.closest("slot") || tip.parentElement?.parentElement?.parentElement;
  return (slot && slot.querySelector("svg")) || tip.closest("div[class*='douyin-player'], div");
}

function triggerClick(el) {
  if (!el) return false;
  try {
    el.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        view: win,
      })
    );
    return true;
  } catch {
    if (typeof el.click === "function") {
      el.click();
      return true;
    }
  }
  return false;
}

export function isNativeFullscreen(playerCtrl = activeBridge.player) {
  if (softFullActive) return true;
  if (playerCtrl && typeof playerCtrl.isFullscreen === "function") {
    return playerCtrl.isFullscreen();
  }
  if (typeof document === "undefined") return false;
  if (document.fullscreenElement || document.webkitFullscreenElement) return true;
  const tip = document.querySelector(".douyin-player-fullscreen .douyin-player-popup");
  if (tip && tip.textContent.includes("退出全屏")) return true;
  return false;
}

export function isFullMode(playerCtrl = activeBridge.player) {
  return isNativeFullscreen(playerCtrl);
}

export function isChatFolded() {
  if (typeof document === "undefined") return false;
  if (document.querySelector('.chat_room_fold, [class*="chat_room_fold"]')) return true;
  const rightBg =
    document.getElementById("RightBackgroundLayout") || document.getElementById("chatroom");
  if (!rightBg) return false;
  return rightBg.getBoundingClientRect().width < 20;
}

function findFoldChatBtn() {
  if (typeof document === "undefined") return null;
  const aud = document.querySelector(
    '#RightBackgroundLayout [data-e2e="live-room-audience"], #chatroom [data-e2e="live-room-audience"]'
  );
  if (aud && aud.parentElement) {
    const firstSvgBox = Array.from(aud.parentElement.children).find((el) => el.querySelector("svg"));
    if (firstSvgBox) return firstSvgBox;
  }
  return document.querySelector("#RightBackgroundLayout .KH9DQgyz, #chatroom .KH9DQgyz");
}

function findUnfoldChatBtn() {
  if (typeof document === "undefined") return null;
  const foldBox = document.querySelector('.chat_room_fold, [class*="chat_room_fold"]');
  if (!foldBox) return null;
  return foldBox.querySelector("svg")?.parentElement || foldBox;
}

async function clickFoldChatBtn(signal = null) {
  for (let i = 0; i < 5 && !signal?.aborted; i++) {
    if (isChatFolded()) return true;
    const btn = findFoldChatBtn();
    if (btn) {
      btn.click();
      chatFoldedByUs = true;
      await sleep(250, signal);
      if (isChatFolded()) return true;
    }
    await sleep(200, signal);
  }
  return false;
}

async function foldChatWithRetry(ctx = null) {
  const readSettings = ctx?.getSettings || getSettings;
  const signal = ctx?.signal || null;
  if (signal?.aborted || !isFullMode(ctx?.player) || !readSettings().fullscreenFoldChat) return;
  await clickFoldChatBtn(signal);
}

/**
 * 临时展开评论区，返回一个「折回去」的还原函数（向后兼容 Chat/send.js）。
 */
export async function ensureChatPanelOpen(signal = null) {
  if (!isChatFolded()) return null;
  const btn = findUnfoldChatBtn();
  if (!btn) return null;
  btn.click();
  for (let i = 0; i < 10 && !signal?.aborted; i++) {
    await sleep(150, signal);
    if (!isChatFolded()) break;
  }
  if (isChatFolded()) return null;
  return async () => {
    await clickFoldChatBtn(signal);
  };
}

async function unfoldChatIfNeeded(signal = null) {
  if (!chatFoldedByUs) return;
  chatFoldedByUs = false;
  for (let i = 0; i < 4 && !signal?.aborted; i++) {
    if (!isChatFolded()) return;
    const btn = findUnfoldChatBtn();
    if (btn) {
      btn.click();
      await sleep(250, signal);
      if (!isChatFolded()) return;
    }
    await sleep(200, signal);
  }
}

function checkFullscreenChatFold(ctx = null, forcedFullState = null) {
  const readSettings = ctx?.getSettings || getSettings;
  const signal = ctx?.signal || null;
  const nowFull = forcedFullState !== null ? !!forcedFullState : isFullMode(ctx?.player);
  if (nowFull && !lastFullState) {
    lastFullState = true;
    if (readSettings().fullscreenFoldChat && !isChatFolded()) {
      foldChatWithRetry(ctx);
    }
  } else if (!nowFull && lastFullState) {
    lastFullState = false;
    unfoldChatIfNeeded(signal);
  }
}

/**
 * 软全屏期间的第一次可信用户手势，升级为浏览器原生真全屏。
 * FIX BUG-4：使用跨 realm 安全的 isElement(e.target) 替代裸 instanceof Element。
 */
function upgradeSoftFull(e) {
  if (!softFullActive || !e.isTrusted || !nativeRequestFull) return;
  if (document.fullscreenElement || document.webkitFullscreenElement) return;
  if (e.type === "keydown" && (e.key === "Escape" || /^h$/i.test(e.key))) return;
  if (isElement(e.target) && e.target.closest(".douyin-player-fullscreen")) return;
  const proxy = getPlayerProxy();
  if (!proxy) return;
  try {
    const p = nativeRequestFull.call(proxy);
    if (p && typeof p.then === "function") {
      p.then(() => {
        if (document.fullscreenElement || document.webkitFullscreenElement) {
          setSoftFullState(false);
        }
      }).catch(() => {});
    }
  } catch {}
}

function exitFullIfNeeded() {
  const proxy = ensurePlayerFullPatch();
  if (proxy && isNativeFullscreen() && typeof proxy.exitFullscreen === "function") {
    proxy.exitFullscreen();
    return;
  }
  if (softFullActive) {
    setSoftFullState(false);
  }
  if (document.fullscreenElement && typeof document.exitFullscreen === "function") {
    document.exitFullscreen().catch(() => {});
  }
}

async function waitUntil(fn, timeout = 15000, interval = 200, signal = null) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    if (signal?.aborted) return false;
    if (fn()) return true;
    await sleep(interval, signal);
  }
  return !signal?.aborted && !!fn();
}

async function tryEnterFull(signal = null) {
  if (signal?.aborted) return false;
  const proxy = ensurePlayerFullPatch();
  const btn = findFullButton();
  if (btn) triggerClick(btn);
  else if (proxy && typeof proxy.requestFullscreen === "function") proxy.requestFullscreen();
  await sleep(300, signal);
  return !signal?.aborted && isNativeFullscreen();
}

function recentUserInput(ms = 1500) {
  return Date.now() - lastUserInputAt < ms;
}

export async function autoWebFull(opts = {}) {
  const signal = opts.signal || null;
  const readSettings = opts.getSettings || getSettings;
  const waitFn = opts.waitFor || ((sel, t) => waitFor(sel, t, 300, signal));

  if (signal?.aborted) return false;
  if (isNativeFullscreen()) {
    exitFullIfNeeded();
  }
  if (opts.immediate) {
    const immediateBtn = findWebFullButton(false);
    if (immediateBtn) {
      immediateBtn.click();
      return true;
    }
  }
  const player = await waitFn(".douyin-player", 20000);
  if (signal?.aborted || !player || !readSettings().autoWebFull) return false;
  if (!opts.immediate) await sleep(1500, signal);
  if (signal?.aborted || !readSettings().autoWebFull) return false;
  const btn = findWebFullButton(false);
  if (btn) {
    btn.click();
    return true;
  }
  return false;
}

/**
 * 自动完全全屏 + 8 秒 TheaterPlugin 冲突看门狗（支持 ctx.signal 在 SPA 切房时立即终止）。
 */
export async function autoFull(opts = {}) {
  const signal = opts.signal || null;
  const readSettings = opts.getSettings || getSettings;
  const waitFn = opts.waitFor || ((sel, t) => waitFor(sel, t, 300, signal));
  const ctx = opts.ctx || null;

  const token = ++fullGuardToken;
  const alive = () => !signal?.aborted && token === fullGuardToken && !!readSettings().autoFull;

  if (!alive()) return false;
  if (isNativeFullscreen()) {
    checkFullscreenChatFold(ctx, true);
    return true;
  }

  if (opts.immediate) {
    if (await tryEnterFull(signal)) {
      checkFullscreenChatFold(ctx, true);
      return true;
    }
  }

  if (!(await waitFn(".douyin-player", 20000)) || !alive()) return false;
  const pluginReady = () => !!(findWebFullButton(false) || findWebFullButton(true));
  await waitUntil(pluginReady, 15000, 200, signal);
  if (!alive()) return false;
  if (!opts.immediate) await sleep(800, signal);
  if (!alive()) return false;

  let entered = false;
  for (let i = 0; i < 6 && alive(); i++) {
    if (isNativeFullscreen() || (await tryEnterFull(signal))) {
      entered = true;
      break;
    }
    await sleep(400, signal);
  }
  if (!entered || !alive()) return false;
  checkFullscreenChatFold(ctx, true);

  // 看门狗：8 秒内被抖音 TheaterPlugin 意外退全屏则自动重试（最多 3 次）
  let retries = 0;
  const guardEnd = Date.now() + 8000;
  while (Date.now() < guardEnd && alive()) {
    await sleep(300, signal);
    if (!alive()) break;
    if (isNativeFullscreen()) continue;
    if (recentUserInput()) break;
    if (retries >= 3) break;
    retries++;
    await sleep(600, signal);
    if (!alive() || recentUserInput()) break;
    if (await tryEnterFull(signal)) checkFullscreenChatFold(ctx, true);
  }
  return !signal?.aborted && isNativeFullscreen();
}

/**
 * FIX BUG-6：若开启自动最高画质，等待当前 roomEpoch 的 `"quality:settled"` 事件（上限 4s），
 * 强制将自动全屏串行在自动画质切换之后，避免网页全屏重排干扰画质菜单点击。
 */
export function waitForQualitySettled(ctx, timeoutMs = 4000) {
  if (!ctx || ctx.signal?.aborted) return Promise.resolve();
  if (!ctx.getSettings?.().autoQuality) return Promise.resolve();
  if (!ctx.eventBus || typeof ctx.eventBus.on !== "function") return Promise.resolve();

  const targetEpoch = ctx.roomEpoch;
  return new Promise((resolve) => {
    let settled = false;
    let timerId = null;
    let unsub = () => {};

    const done = () => {
      if (settled) return;
      settled = true;
      if (timerId !== null) clearTimeout(timerId);
      unsub();
      ctx.signal?.removeEventListener?.("abort", done);
      resolve();
    };

    unsub = ctx.eventBus.on(
      "quality:settled",
      (payload) => {
        if (!payload || payload.roomEpoch === undefined || payload.roomEpoch === targetEpoch) {
          done();
        }
      },
      { signal: ctx.signal }
    );

    ctx.signal?.addEventListener?.("abort", done, { once: true });
    timerId = setTimeout(done, timeoutMs);
  });
}

/** 挂载 `legacy-fullscreen` 模块，所有事件监听、定时与异步流程均绑定至 ctx.signal */
export function mountFullscreen(ctx) {
  activeBridge.player = ctx.player || defaultPlayer;
  activeBridge.eventBus = ctx.eventBus || null;

  const { signal } = ctx;

  // 1. 监听用户手势升级软全屏 & 记录最近人工输入时间（区分人工退全屏 vs 插件退全屏）
  const onUserInput = (e) => {
    if (e.isTrusted) lastUserInputAt = Date.now();
    upgradeSoftFull(e);
  };
  document.addEventListener("pointerdown", onUserInput, { capture: true, signal });
  document.addEventListener("keydown", onUserInput, { capture: true, signal });

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && softFullActive) {
        exitFullIfNeeded();
      }
    },
    { signal }
  );

  // 2. 同步原生全屏事件回统一 player 控制器（修复 BUG-8）
  const onNativeFsChange = () => {
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      if (softFullActive) setSoftFullState(false);
    }
    ctx.player?.reconcileFullscreen?.(ctx.eventBus);
  };
  document.addEventListener("fullscreenchange", onNativeFsChange, { signal });
  document.addEventListener("webkitfullscreenchange", onNativeFsChange, { signal });

  // 3. 经 core/player.js 统一订阅全屏状态变化，驱动全屏自动折叠评论区（零 500ms 轮询泄漏）
  lastFullState = isFullMode(ctx.player);
  if (lastFullState && ctx.getSettings().fullscreenFoldChat && !isChatFolded()) {
    foldChatWithRetry(ctx);
  }
  ctx.player?.onFullscreenChange?.(
    (state) => checkFullscreenChatFold(ctx, state.isFullscreen),
    { signal }
  );

  // 4. 响应面板开关实时切换
  ctx.onSettingChange((key, val) => {
    if (signal.aborted) return;
    if (key === "autoFull") {
      if (val) {
        autoFull({ immediate: true, signal, waitFor: ctx.waitFor, getSettings: ctx.getSettings, ctx });
      } else if (!ctx.getSettings().autoWebFull) {
        exitFullIfNeeded();
      }
    } else if (key === "autoWebFull") {
      if (val) {
        autoWebFull({ immediate: true, signal, waitFor: ctx.waitFor, getSettings: ctx.getSettings });
      } else {
        const exitBtn = findWebFullButton(true);
        if (exitBtn) exitBtn.click();
      }
    } else if (key === "fullscreenFoldChat") {
      if (isFullMode(ctx.player)) {
        if (val && !isChatFolded()) foldChatWithRetry(ctx);
        else if (!val) unfoldChatIfNeeded(signal);
      }
    }
  });

  // 5. FIX BUG-6：每次进房 / SPA 切房（绑定 ctx.roomEpoch & ctx.signal）串行于自动画质之后触发
  const initialSettings = ctx.getSettings();
  if (initialSettings.autoFull || initialSettings.autoWebFull) {
    (async () => {
      await waitForQualitySettled(ctx, 4000);
      if (signal.aborted) return;
      const latest = ctx.getSettings();
      if (latest.autoFull) {
        await autoFull({ signal, waitFor: ctx.waitFor, getSettings: ctx.getSettings, ctx });
      } else if (latest.autoWebFull) {
        await autoWebFull({ signal, waitFor: ctx.waitFor, getSettings: ctx.getSettings });
      }
    })();
  }
}
