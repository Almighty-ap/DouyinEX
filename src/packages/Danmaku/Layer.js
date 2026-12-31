import layerCss from "./Layer.css";
import { storage } from "../../core/storage.js";
import { earlyHooks } from "../../core/earlyHooks.js";
import { eventBus, EVENTS } from "../../core/eventBus.js";
import * as coreStyles from "../../core/styles.js";
import { isElement } from "../../core/player.js";
import { chatSender } from "../../core/chatSender.js";
import { danmakuBridge } from "../../core/danmakuBridge.js";
import { parseKeywords, matchKeywords, createRepeatFilter } from "../../lib/filter.js";
import {
  extractBarrage,
  getLaneCount,
  pickLane,
  resolveArea,
  speedLevelToPps,
  clampSpeedMs,
  clampActionsOffset,
  resolveDanmakuStyle,
  createDanmakuHoverController,
} from "../../lib/barrage.js";
import { makeFavoriteButton } from "../Chat/collect.js";
import { toast } from "../../common/dom.js";

/**
 * 悬浮弹幕层接管（v0.2.0 模块化版本）：
 * 1. Light DOM 样式从 Panel.css 抽离为 Layer.css，通过 `ctx.styles.applyStyle(document.head, "dyex-dm-layer", layerCss)` 注入；
 * 2. Keepalive 安全：`dropStaleHover()` 统一调用 `ctx.earlyHooks.isRealDocumentFocused()` 而非裸 `document.hasFocus()`；
 * 3. BUG-9 修复：满屏裁切（`MAX_ITEMS`）当前悬停条目时先调用 `cancelLeave()` 并完整复位悬停状态；
 * 4. 接入 `ctx.danmakuBridge`（`runPreprocessors`、`getStyleOverrides`、`runPostRender`、`getHoverActions`），
 *    为 Wave 2 `DanmakuCombo` / `DanmakuStyle` 提供零耦合扩展槽；
 * 5. 订阅 `ctx.eventBus` (`"chat"`)，绑定全部定时器/监听至 `ctx.signal` / `ctx.setInterval`，SPA 切房零泄漏。
 */

const LAYER_STYLE_ID = "dyex-dm-layer";
const LAYER_ID = "dyex-dm-layer";
const ITEM_CLS = "dyex-dm-item";
const TEXT_CLS = "dyex-dm-text";
const ACTIONS_CLS = "dyex-dm-actions";
const POP_CLS = "dyex-dm-pop";
const PLUS_CLS = "dyex-dm-plus1";
const FAV_CLS = "dyex-dm-fav";
const ACTION_CLS = "dyex-dm-action";
const PLUGIN = ".CanvasDanmakuPlugin";
const MAX_ITEMS = 300;
const LANE_GAP_MS = 300;
const HOVER_GRACE_MS = 180;
const NATIVE_STYLE_ID = "dyex-dm-native-off";
const NATIVE_HIDDEN_CSS =
  ".CanvasDanmakuPlugin canvas, canvas.CanvasDanmakuPlugin, #DanmakuLayout canvas { visibility: hidden !important; pointer-events: none !important; }";

function notify(ctx, message, type = "info") {
  const bus = ctx?.eventBus || eventBus;
  if (bus?.listenerCount?.("ui:toast") > 0) {
    bus.emit("ui:toast", { message, msg: message, text: message, type });
    return;
  }
  toast(message, type);
}

function clampNum(v, min, max) {
  return Math.min(max, Math.max(min, v));
}

function pointerOver(el) {
  if (!isElement(el)) return false;
  try {
    return el.matches(":hover");
  } catch {
    return false;
  }
}

/** 弹幕插件是 React 组件，从 DOM 反查 fiber 拿到插件实例与绘制配置 */
function findComponent() {
  const el = document.querySelector(PLUGIN);
  if (!isElement(el)) return null;
  const key = Object.keys(el).find(
    (k) => k.startsWith("__reactFiber$") || k.startsWith("__reactInternalInstance$")
  );
  if (!key) return null;
  let fiber = el[key];
  for (let i = 0; i < 6 && fiber; i++) {
    const props = fiber.memoizedProps;
    if (props && props.store && props.player) return fiber;
    fiber = fiber.return;
  }
  return null;
}

function readPluginState(fiber) {
  let inst = null;
  let config = null;
  let hook = fiber.memoizedState;
  while (hook) {
    const st = hook.memoizedState;
    if (
      st &&
      st.current &&
      typeof st.current.send === "function" &&
      st.current.danmakuManagerInMainThread
    ) {
      inst = st.current;
    }
    if (st && typeof st === "object" && "fontSize" in st && "speed" in st) {
      config = st;
    }
    hook = hook.next;
  }
  return { inst, config };
}

/** 挂载悬浮弹幕层实例，返回清理函数（绑定至 ctx.signal 与 SPA 房间生命周期） */
export function mountDanmakuLayer(ctx = {}) {
  const doc = ctx.doc || (typeof document !== "undefined" ? document : null);
  const store = ctx.storage || storage;
  const hooks = ctx.earlyHooks || earlyHooks;
  const bus = ctx.eventBus || eventBus;
  const styleSvc = ctx.styles || coreStyles;
  const sender = ctx.chatSender || chatSender;
  const bridge = ctx.danmakuBridge || danmakuBridge;
  const signal = ctx.signal || null;

  const registerInterval =
    typeof ctx.setInterval === "function" ? ctx.setInterval : (fn, ms) => setInterval(fn, ms);
  const clearInt =
    typeof ctx.clearInterval === "function" ? ctx.clearInterval : (id) => clearInterval(id);
  const rafFn =
    typeof ctx.requestAnimationFrame === "function"
      ? ctx.requestAnimationFrame
      : typeof requestAnimationFrame === "function"
        ? (cb) => requestAnimationFrame(cb)
        : null;
  const cancelRafFn =
    typeof ctx.cancelAnimationFrame === "function"
      ? ctx.cancelAnimationFrame
      : typeof cancelAnimationFrame === "function"
        ? (id) => cancelAnimationFrame(id)
        : null;
  const ResizeObserverCtor =
    ctx.ResizeObserverCtor !== undefined
      ? ctx.ResizeObserverCtor
      : typeof ResizeObserver === "function"
        ? ResizeObserver
        : null;

  const getS = () => (typeof ctx.getSettings === "function" ? ctx.getSettings() : store.getSettings());
  let cleaned = false;
  const isAborted = () => !!signal?.aborted || cleaned;

  let hookedInst = null;
  let hookedOrigSend = null;
  let hookedWrappedSend = null;
  let nativeCfg = null;
  let nativeHiddenApplied = false;

  const users = new Map(); // msg_id -> { level, nickname, id }
  const isRepeat = createRepeatFilter(10000);
  let rules = [];
  let rulesRaw = null;
  let lanes = [];
  let laneKey = "";
  const anims = new WeakMap();

  // 容器尺寸缓存（ResizeObserver 驱动，避免每条弹幕同步读 clientWidth/clientHeight）
  let observedLayer = null;
  let layerResizeObserver = null;
  let cachedCw = 0;
  let cachedCh = 0;

  // rAF 批处理队列（写-读-写三阶段消除每条弹幕强制同步回流）
  let pendingBatch = [];
  let batchRafId = null;
  let batchTimerId = null;

  // 仅在存在悬停条目时按需运行的 250ms 悬停失焦巡检定时器
  let hoverId = null;

  function startHoverTimer() {
    if (isAborted() || hoverId !== null) return;
    hoverId = registerInterval(dropStaleHover, 250);
  }

  function stopHoverTimer() {
    if (hoverId !== null) {
      clearInt(hoverId);
      hoverId = null;
    }
  }

  function disconnectLayerResizeObserver() {
    if (layerResizeObserver) {
      try {
        layerResizeObserver.disconnect();
      } catch {}
      layerResizeObserver = null;
    }
    observedLayer = null;
    cachedCw = 0;
    cachedCh = 0;
  }

  function syncLayerSizeCache(layer) {
    if (!isElement(layer)) return;
    const w = layer.clientWidth || 0;
    const h = layer.clientHeight || 0;
    if (w > 0) cachedCw = w;
    if (h > 0) cachedCh = h;
  }

  function attachLayerResizeObserver(layer) {
    if (!isElement(layer)) return;
    if (observedLayer === layer && layer.isConnected !== false) return;
    disconnectLayerResizeObserver();
    observedLayer = layer;
    syncLayerSizeCache(layer);

    if (typeof ResizeObserverCtor === "function") {
      try {
        layerResizeObserver = new ResizeObserverCtor((entries) => {
          const entry = entries && entries[0];
          const rect = entry?.contentRect;
          if (rect && rect.width > 0 && rect.height > 0) {
            cachedCw = rect.width;
            cachedCh = rect.height;
          } else if (observedLayer && observedLayer.isConnected !== false) {
            syncLayerSizeCache(observedLayer);
          }
        });
        layerResizeObserver.observe(layer);
      } catch {
        layerResizeObserver = null;
      }
    }
  }

  function notifyBatchDrop(item) {
    const fn = item?._dyexOnBatchDrop;
    if (typeof fn === "function") {
      try {
        fn();
      } catch {}
    }
  }

  function cancelPendingBatch() {
    if (batchRafId !== null && typeof cancelRafFn === "function") {
      try {
        cancelRafFn(batchRafId);
      } catch {}
      batchRafId = null;
    }
    if (batchTimerId !== null) {
      clearTimeout(batchTimerId);
      batchTimerId = null;
    }
    const dropped = pendingBatch;
    pendingBatch = [];
    for (let i = 0; i < dropped.length; i += 1) {
      notifyBatchDrop(dropped[i]?.item);
    }
  }

  function refreshRules() {
    const raw = getS().shieldKeywords;
    if (raw !== rulesRaw) {
      rulesRaw = raw;
      rules = parseKeywords(raw);
    }
  }

  function placeActions(el, layer) {
    if (!isElement(el) || !isElement(layer)) return;
    const row = el.querySelector(`.${ACTIONS_CLS}`);
    if (!row) return;
    const prevDx = Number(row.dataset.dyexDx) || 0;
    const prevDy = Number(row.dataset.dyexDy) || 0;
    const rr = row.getBoundingClientRect();
    const ir = el.getBoundingClientRect();
    const lr = layer.getBoundingClientRect();
    const { dx, dy } = clampActionsOffset({
      rowLeft: rr.left - prevDx,
      rowTop: rr.top - prevDy,
      rowWidth: rr.width,
      rowHeight: rr.height,
      rowBottom: rr.top - prevDy + rr.height,
      layerLeft: lr.left,
      layerRight: lr.right,
      layerTop: lr.top,
      layerBottom: lr.bottom,
      itemTop: ir.top,
    });
    if (dx === prevDx && dy === prevDy) return;
    row.dataset.dyexDx = String(dx);
    row.dataset.dyexDy = String(dy);
    row.style.transform = dx || dy ? `translate(${dx}px, ${dy}px)` : "";
  }

  const hoverCtrl = createDanmakuHoverController({
    graceMs: HOVER_GRACE_MS,
    isConnected: (el) => isElement(el) && el.isConnected,
    isPointerOver: (el) => pointerOver(el),
    // Keepalive 安全：永远通过缓存的原生 hasFocus 判定真实文档焦点，绝不调裸 document.hasFocus()
    isFocused: () =>
      typeof hooks.isRealDocumentFocused === "function" ? hooks.isRealDocumentFocused() : true,
    onEnter(el, layer) {
      el.classList.add("is-hover");
      layer?.classList?.add("is-hovering");
      const anim = anims.get(el);
      if (anim) {
        try {
          anim.pause();
        } catch {}
      }
      startHoverTimer();
    },
    onRelease(el, layer) {
      el.classList.remove("is-hover");
      layer?.classList?.remove("is-hovering");
      const row = el.querySelector?.(`.${ACTIONS_CLS}`);
      if (row) {
        row.style.transform = "";
        delete row.dataset.dyexDx;
        delete row.dataset.dyexDy;
      }
      const anim = anims.get(el);
      if (anim && anim.playState === "paused") {
        try {
          anim.play();
        } catch {}
      }
      stopHoverTimer();
    },
    onPlaceActions: placeActions,
  });

  function dropStaleHover() {
    if (isAborted() || !hoverCtrl.getHoverEl()) {
      stopHoverTimer();
      return;
    }
    const layer = doc?.getElementById?.(LAYER_ID) || null;
    hoverCtrl.dropStale(layer);
    if (!hoverCtrl.getHoverEl()) stopHoverTimer();
  }

  function currentBaseStyle(s, itemColor) {
    const area = resolveArea(s.dmArea);
    const n = nativeCfg;

    const nativeFont = n && Number(n.fontSize);
    const fontSize =
      Number.isFinite(nativeFont) && nativeFont > 0
        ? Math.round(clampNum(nativeFont, 8, 80))
        : Math.round(clampNum(Number(s.dmFontSize) || 20, 8, 80));

    const nativeOpacity = n && Number(n.opacity);
    const opacity = Number.isFinite(nativeOpacity)
      ? clampNum(nativeOpacity, 0.05, 1)
      : clampNum((Number(s.dmOpacity) || 80) / 100, 0.05, 1);

    const nativeMs = n && Number(n.speed);
    const speedMs = Number.isFinite(nativeMs) && nativeMs > 0 ? clampSpeedMs(nativeMs) : null;

    const nativeStart =
      n && n.area && Number.isFinite(Number(n.area.start))
        ? clampNum(Number(n.area.start), 0, 0.9)
        : area.start;
    const nativeRate = n && Number(n.maxHeightRate);
    const hasNativeArea =
      (Number.isFinite(nativeRate) && nativeRate > 0) ||
      (n && n.area && Number.isFinite(Number(n.area.end)));
    const areaEnd = hasNativeArea
      ? clampNum(
          nativeStart +
            (Number.isFinite(nativeRate) && nativeRate > 0 ? nativeRate : Number(n.area.end)),
          0.1,
          1
        )
      : area.end;

    return {
      fontSize,
      opacity,
      speedMs,
      fallbackPps: speedLevelToPps(s.dmSpeed),
      area: null,
      areaStart: nativeStart,
      areaEnd,
      color: itemColor || "#fff",
      stripBackground: false,
    };
  }

  function shouldHide(text, level) {
    const s = getS();
    if (
      s.shieldLevelBelow > 0 &&
      level !== null &&
      Number.isFinite(level) &&
      level < s.shieldLevelBelow
    ) {
      return true;
    }
    if (rules.length && matchKeywords(text, rules)) return true;
    if (s.shieldRepeat && isRepeat(text)) return true;
    return false;
  }

  function ensureLayer() {
    if (!doc) return null;
    const existing = doc.getElementById?.(LAYER_ID);
    if (existing && existing.isConnected !== false) {
      attachLayerResizeObserver(existing);
      return existing;
    }
    const host =
      doc.getElementById?.("DanmakuLayout") || doc.querySelector?.(".douyin-player");
    if (!host) return null;
    const layer = doc.createElement("div");
    layer.id = LAYER_ID;
    host.append(layer);
    laneKey = "";
    attachLayerResizeObserver(layer);
    return layer;
  }

  function makePlusBtn(text) {
    const btn = doc.createElement("span");
    btn.className = PLUS_CLS;
    btn.textContent = "+1";
    btn.title = "跟发这条弹幕";
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      // BUG-7 修复：+1 跟发属于快捷动作，默认 record: false 不污染手动发送历史
      const ok = await sender.sendChat(text, {
        record: false,
        source: "plus1",
        allowExpand: true,
      });
      if (!ok) notify(ctx, "发送失败：请确认已登录抖音，且聊天输入框可用", "error");
    });
    return btn;
  }

  function makeBridgeActionBtn(spec, item, el, layer) {
    const btn = doc.createElement("span");
    btn.className = spec.className ? `${ACTION_CLS} ${spec.className}` : ACTION_CLS;
    btn.textContent = spec.label || spec.text || spec.id || "";
    if (spec.title) btn.title = spec.title;
    if (spec.bg || spec.background) btn.style.background = spec.bg || spec.background;
    if (spec.color) btn.style.color = spec.color;
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      const handler = spec.onClick || spec.action || spec.handler;
      if (typeof handler === "function") {
        try {
          handler(item, { el, layer, ctx, event: e });
        } catch {}
      }
    });
    return btn;
  }

  function flushBatch() {
    batchRafId = null;
    if (batchTimerId !== null) {
      clearTimeout(batchTimerId);
      batchTimerId = null;
    }
    if (isAborted() || !pendingBatch.length) {
      const dropped = pendingBatch;
      pendingBatch = [];
      for (let i = 0; i < dropped.length; i += 1) {
        notifyBatchDrop(dropped[i]?.item);
      }
      return;
    }

    const batch = pendingBatch;
    pendingBatch = [];

    const layer = ensureLayer();
    if (!layer) {
      for (let i = 0; i < batch.length; i += 1) {
        notifyBatchDrop(batch[i]?.item);
      }
      return;
    }

    // Phase 1（纯 DOM 写）：统一裁切超额旧节点，并通过 DocumentFragment 一次性挂载本帧全部新弹幕
    const overflow = layer.childElementCount + batch.length - MAX_ITEMS;
    if (overflow > 0) {
      for (let i = 0; i < overflow; i += 1) {
        const oldest = layer.firstElementChild;
        if (!oldest) break;
        hoverCtrl.beforeRemove(layer, oldest);
        const oldAnim = anims.get(oldest);
        if (oldAnim) {
          try {
            oldAnim.cancel();
          } catch {}
        }
        oldest.remove();
      }
    }

    if (typeof doc.createDocumentFragment === "function") {
      const frag = doc.createDocumentFragment();
      for (let i = 0; i < batch.length; i += 1) {
        frag.append(batch[i].el);
      }
      layer.append(frag);
    } else {
      for (let i = 0; i < batch.length; i += 1) {
        layer.append(batch[i].el);
      }
    }

    // Phase 2（集中布局读）：复用 ResizeObserver 缓存尺寸 + 单次循环读取全部 offsetWidth（每帧最多 1 次回流）
    if (!cachedCw || !cachedCh) {
      syncLayerSizeCache(layer);
    }
    const cw = cachedCw || layer.clientWidth || 1;
    const ch = cachedCh || layer.clientHeight || 1;
    const widths = new Array(batch.length);
    for (let i = 0; i < batch.length; i += 1) {
      widths[i] = batch[i].el.offsetWidth || 40;
    }

    // Phase 3（纯 DOM 写 & 动画派发）：分配轨道、设置 top 并启动 WAAPI 动画
    const s = getS();
    const now = Date.now();
    for (let i = 0; i < batch.length; i += 1) {
      const { item, st, el, body, actions, imgCount } = batch[i];
      const fontSize = st.fontSize;
      const width = widths[i];
      const reserveWidth = width + imgCount * Math.ceil(fontSize * 1.2);
      const laneH = Math.round(fontSize * 1.5);
      const start = Math.max(0, st.areaStart * ch);
      const spanRate = Math.max(0.05, Math.min(1, st.areaEnd) - Math.max(0, st.areaStart));
      const laneCount = getLaneCount({ height: ch, channelHeight: laneH, maxHeightRate: spanRate });

      const key = `${cw}x${ch}x${fontSize}x${start}x${laneCount}`;
      if (key !== laneKey) {
        laneKey = key;
        lanes = new Array(laneCount).fill(0);
      }

      const { lane, startAt, drop } = pickLane({
        lanes,
        now,
        avoidOverlap: !!s.dmAvoidOverlap,
      });
      if (drop) {
        notifyBatchDrop(item);
        el.remove();
        continue;
      }

      el.style.top = `${Math.round(start + lane * laneH)}px`;

      const duration = st.speedMs
        ? Math.max(1000, st.speedMs)
        : Math.max(1500, ((cw + width) / st.fallbackPps) * 1000);
      const pps = (cw + width) / (duration / 1000);
      lanes[lane] = Math.max(lanes[lane] || 0, startAt + (reserveWidth / pps) * 1000 + LANE_GAP_MS);

      const anim = el.animate(
        [{ transform: `translateX(${cw}px)` }, { transform: `translateX(${-width}px)` }],
        { duration, delay: startAt - now, easing: "linear", fill: "both" }
      );
      anims.set(el, anim);
      anim.onfinish = () => {
        hoverCtrl.beforeRemove(layer, el);
        el.remove();
      };
      el.addEventListener("mouseenter", () => hoverCtrl.begin(layer, el));
      el.addEventListener("mouseleave", () => hoverCtrl.scheduleEnd(layer, el));

      // 5. 接入 danmakuBridge 后置渲染钩子（标准签名 runPostRender(el, item, api)）
      bridge.runPostRender(el, item, {
        anim,
        layer,
        bodyEl: body,
        actionsEl: actions,
        style: st,
        cw,
        width,
        duration,
        startAt,
        remove: () => {
          hoverCtrl.beforeRemove(layer, el);
          try {
            anim.cancel();
          } catch {}
          el.remove();
        },
      });
    }
  }

  function scheduleBatchFlush() {
    if (isAborted() || batchRafId !== null || batchTimerId !== null) return;
    // 后台标签页或无 rAF 环境回退短定时器，防止 rAF 暂停导致待发队列无限堆积
    const isHidden = doc?.hidden === true;
    if (!isHidden && typeof rafFn === "function") {
      try {
        batchRafId = rafFn(flushBatch);
        return;
      } catch {
        batchRafId = null;
      }
    }
    batchTimerId = setTimeout(flushBatch, 16);
  }

  function renderItem(rawItem) {
    const layer = ensureLayer();
    if (!layer || !doc) return false;

    const s = getS();

    // 1. 接入 danmakuBridge 预处理器（支持 Wave 2 DanmakuCombo 返回 { suppress: true } / { action: "consume"|"drop" } / false）
    const pre = bridge.runPreprocessors(rawItem, {
      layer,
      roomEpoch: ctx.roomEpoch,
      webRid: ctx.webRid,
      settings: s,
      batched: true,
    });
    if (
      pre.drop ||
      pre.item?.suppress === true ||
      pre.item?.drop === true ||
      pre.item?.action === "drop" ||
      pre.item?.action === "consume"
    ) {
      notifyBatchDrop(pre.item);
      return true;
    }
    const item = pre.item && typeof pre.item === "object" ? pre.item : rawItem;

    // 2. 接入 danmakuBridge 样式覆写（字号 / 描边 / 单色 / 区域 / 去炫彩底框）
    const baseStyle = currentBaseStyle(s, item.color);
    const mergedOverrides = bridge.getStyleOverrides(baseStyle, {
      item,
      settings: s,
      nativeCfg,
    });
    const st = resolveDanmakuStyle(baseStyle, {
      ...mergedOverrides,
      ...(Number.isFinite(Number(item.fontSize)) ? { fontSize: Number(item.fontSize) } : {}),
    });

    const fontSize = st.fontSize;
    const el = doc.createElement("span");
    const cls = [ITEM_CLS];
    if (item.isSelf) cls.push("is-self");
    if (st.stripBackground) cls.push("is-strip-bg");
    el.className = cls.join(" ");
    el.dataset.dyexDmText = item.text || "";
    if (item.id) el.dataset.dyexDmId = item.id;
    el.style.fontSize = `${fontSize}px`;
    el.style.opacity = String(st.opacity);
    el.style.color = st.color;
    if (st.textShadow !== null) el.style.textShadow = st.textShadow;
    if (st.fontWeight) el.style.fontWeight = st.fontWeight;
    if (st.fontFamily) el.style.fontFamily = st.fontFamily;
    if (st.stripBackground) {
      el.dataset.dyexStripBg = "1";
    }

    // 文字单独一层：宽度测量与轨道占用都以它为准（下面的操作行悬停才展开，不参与测量）
    const body = doc.createElement("span");
    body.className = TEXT_CLS;
    const parts = Array.isArray(item.parts) ? item.parts : [];
    let imgCount = 0;
    for (const p of parts) {
      if (!p) continue;
      if (p.type === "text" && p.text) {
        body.append(doc.createTextNode(p.text));
      } else if (p.type === "image" && p.src) {
        const img = doc.createElement("img");
        img.src = p.src;
        img.alt = "";
        body.append(img);
        imgCount += 1;
      }
    }
    if (!body.childNodes.length && item.text) {
      body.append(doc.createTextNode(item.text));
    }
    el.append(body);

    let actions = null;
    if (item.allowPlus1 && item.text) {
      actions = doc.createElement("span");
      actions.className = `${ACTIONS_CLS} ${POP_CLS}`;
      if (s.plus1) actions.append(makePlusBtn(item.text));
      actions.append(makeFavoriteButton(FAV_CLS, item.text, ctx));
      // 3. 接入 danmakuBridge 悬停扩展动作（如 Phase 2 复制 / 拉黑快捷按钮）
      const extraActions = bridge.getHoverActions(item);
      for (const spec of extraActions) {
        actions.append(makeBridgeActionBtn(spec, item, el, layer));
      }
      el.append(actions);
    }

    if (pendingBatch.length >= MAX_ITEMS) {
      notifyBatchDrop(pendingBatch.shift()?.item);
    }
    pendingBatch.push({ item, st, el, body, actions, imgCount });
    scheduleBatchFlush();
    return true;
  }

  function accept(payload) {
    if (isAborted() || !getS().danmakuTakeover) return false;
    const b = extractBarrage(payload);
    if (!b.text && !b.hasImage) return false;

    const u = users.get(b.id) || null;
    const level = u && u.level !== undefined && u.level !== null ? Number(u.level) : null;

    if (b.isGift) {
      if (getS().simpleMode) return true;
      return renderItem({
        id: b.id,
        text: b.text,
        parts: b.content,
        color: payload?.color || "#fff",
        isSelf: b.isSelf,
        isGift: true,
        hasImage: b.hasImage,
        allowPlus1: false,
        level,
        nickname: u?.nickname || "",
        userId: u?.id || "",
        payload,
        createdAt: Date.now(),
      });
    }

    if (!b.text) {
      return renderItem({
        id: b.id,
        text: "",
        parts: b.content,
        color: payload?.color || "#fff",
        isSelf: b.isSelf,
        isGift: false,
        hasImage: b.hasImage,
        allowPlus1: false,
        level,
        nickname: u?.nickname || "",
        userId: u?.id || "",
        payload,
        createdAt: Date.now(),
      });
    }

    refreshRules();
    if (!b.isSelf && shouldHide(b.text, level)) return true;

    return renderItem({
      id: b.id,
      text: b.text,
      parts: b.content,
      color: payload?.color || "#fff",
      isSelf: b.isSelf,
      isGift: false,
      hasImage: b.hasImage,
      allowPlus1: true,
      level,
      nickname: u?.nickname || "",
      userId: u?.id || "",
      payload,
      createdAt: Date.now(),
    });
  }

  function restoreHookedInst() {
    if (hookedInst && hookedOrigSend && hookedInst.send === hookedWrappedSend) {
      try {
        hookedInst.send = hookedOrigSend;
      } catch {}
    }
    hookedInst = null;
    hookedOrigSend = null;
    hookedWrappedSend = null;
  }

  function hookSend(inst) {
    restoreHookedInst();
    const orig = inst.send;
    const wrapped = function (payload) {
      if (isAborted() || !getS().danmakuTakeover) return orig.call(this, payload);
      queueMicrotask(() => {
        if (isAborted()) return;
        let handled = false;
        try {
          handled = accept(payload);
        } catch {
          handled = false;
        }
        if (!handled) {
          try {
            orig.call(inst, payload);
          } catch {
            /* 插件已销毁 */
          }
        }
      });
    };
    inst.send = wrapped;
    hookedInst = inst;
    hookedOrigSend = orig;
    hookedWrappedSend = wrapped;
  }

  function clearLayer(removeNode = false) {
    cancelPendingBatch();
    stopHoverTimer();
    const layer = doc?.getElementById?.(LAYER_ID) || null;
    hoverCtrl.reset(layer);
    if (layer) {
      layer.replaceChildren?.();
      layer.classList?.remove?.("is-hovering");
      if (removeNode) {
        disconnectLayerResizeObserver();
        layer.remove();
      }
    } else if (removeNode) {
      disconnectLayerResizeObserver();
    }
    lanes = [];
    laneKey = "";
  }

  function setNativeHidden(hidden) {
    if (!doc || !doc.head) return;
    if (hidden) {
      if (!nativeHiddenApplied) {
        styleSvc.applyStyle(doc.head, NATIVE_STYLE_ID, NATIVE_HIDDEN_CSS);
        nativeHiddenApplied = true;
      }
    } else if (nativeHiddenApplied) {
      styleSvc.removeStyle(doc.head, NATIVE_STYLE_ID);
      nativeHiddenApplied = false;
    }
  }

  function tick() {
    if (isAborted()) return;
    try {
      if (hoverCtrl.getHoverEl()) dropStaleHover();
      const fiber = findComponent();
      if (!fiber) return;
      const { inst, config } = readPluginState(fiber);
      if (config) nativeCfg = config;
      if (inst && inst !== hookedInst) {
        hookSend(inst);
      }
      if (getS().danmakuTakeover && inst) {
        ensureLayer();
        setNativeHidden(true);
      } else {
        setNativeHidden(false);
      }
    } catch {
      /* 页面结构变化时忽略，下次 tick 重试 */
    }
  }

  // 注入 Light DOM 弹幕样式至 document.head
  if (doc && doc.head) {
    styleSvc.applyStyle(doc.head, LAYER_STYLE_ID, layerCss);
  }

  // 订阅统一事件总线 "chat" 事件（兼容 __MESSAGE_INSTANCE__ 与 Wave 3 WsBridge 结构）
  const unsubChat = bus.on(
    EVENTS.CHAT,
    (m) => {
      if (isAborted() || !m) return;
      const u = m.payload?.user || m.user;
      const msgId = m.msg_id ?? m.msgId ?? m.common?.msg_id ?? m.common?.msgId;
      if (u && msgId !== undefined && msgId !== null && msgId !== "") {
        const level = u.level ?? u.payGrade?.level ?? u.pay_grade?.level ?? null;
        users.set(String(msgId), {
          level,
          nickname: u.nickname || u.nickName || "",
          id: String(u.id_str || u.idStr || u.id || ""),
        });
        while (users.size > 600) users.delete(users.keys().next().value);
      }
    },
    { signal }
  );

  const tickId = registerInterval(tick, 1000);

  const unsubSetting = (ctx.onSettingChange || store.onSettingChange)((key, value) => {
    if (isAborted() || key !== "danmakuTakeover") return;
    if (!value) {
      clearLayer(false);
      setNativeHidden(false);
    } else {
      tick();
    }
  });

  tick();

  const dispose = () => {
    if (cleaned) return;
    cleaned = true;
    stopHoverTimer();
    cancelPendingBatch();
    if (typeof ctx.setInterval !== "function") {
      clearInt(tickId);
    }
    unsubChat?.();
    if (typeof ctx.onSettingChange !== "function") {
      unsubSetting?.();
    }
    restoreHookedInst();
    clearLayer(true);
    setNativeHidden(false);
    if (doc && doc.head) {
      styleSvc.removeStyle(doc.head, LAYER_STYLE_ID);
    }
    users.clear();
    nativeCfg = null;
  };

  if (ctx._exposeTestApi) {
    ctx._exposeTestApi({ accept, renderItem, flushBatch, hoverCtrl });
  }

  ctx.onCleanup?.(dispose);
  return dispose;
}

/** 向后兼容入口 */
export function initDanmakuLayer(ctx) {
  return mountDanmakuLayer(ctx);
}
