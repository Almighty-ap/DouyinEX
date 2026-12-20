/**
 * 统一实时事件总线：
 * - 类型化 pub/sub（支持 `{ signal }` 自动退订与基于消息 ID 的 LRU 去重）
 * - 内置 `__MESSAGE_INSTANCE__` 桥接（去重、防重复绑定）
 * - 预留 `registerSource(name, fn)` 插槽供 Wave 3 `WsBridge` 无缝接入
 */

export const EVENTS = Object.freeze({
  CHAT: "chat",
  EMOJI_CHAT: "emojiChat",
  GIFT: "gift",
  MEMBER: "member",
  LIKE: "like",
  SOCIAL: "social",
  ROOM_STATS: "roomStats",
  ROOM_USER_SEQ: "roomUserSeq",
  CONTROL: "control",
  ROOM_RANK: "roomRank",
  ROOM_ENTER: "roomEnter",
  FULLSCREEN_CHANGE: "fullscreenChange",
  ROUTE_CHANGE: "routeChange",
});

const MESSAGE_INSTANCE_MAP = Object.freeze([
  ["ChatMessage", EVENTS.CHAT],
  ["WebcastChatMessage", EVENTS.CHAT],
  ["EmojiChatMessage", EVENTS.EMOJI_CHAT],
  ["WebcastEmojiChatMessage", EVENTS.EMOJI_CHAT],
  ["GiftMessage", EVENTS.GIFT],
  ["WebcastGiftMessage", EVENTS.GIFT],
  ["MemberMessage", EVENTS.MEMBER],
  ["WebcastMemberMessage", EVENTS.MEMBER],
  ["LikeMessage", EVENTS.LIKE],
  ["WebcastLikeMessage", EVENTS.LIKE],
  ["SocialMessage", EVENTS.SOCIAL],
  ["WebcastSocialMessage", EVENTS.SOCIAL],
  ["RoomStatsMessage", EVENTS.ROOM_STATS],
  ["WebcastRoomStatsMessage", EVENTS.ROOM_STATS],
  ["RoomUserSeqMessage", EVENTS.ROOM_USER_SEQ],
  ["WebcastRoomUserSeqMessage", EVENTS.ROOM_USER_SEQ],
  ["ControlMessage", EVENTS.CONTROL],
  ["WebcastControlMessage", EVENTS.CONTROL],
  ["RoomRankMessage", EVENTS.ROOM_RANK],
  ["WebcastRoomRankMessage", EVENTS.ROOM_RANK],
]);

function extractMsgId(payload) {
  if (!payload || typeof payload !== "object") return null;
  const id =
    payload.msgId ??
    payload.msg_id ??
    payload.common?.msgId ??
    payload.common?.msg_id ??
    payload.payload?.common?.msgId ??
    payload.payload?.common?.msg_id;
  if (id === undefined || id === null || id === "") return null;
  return String(id);
}

/**
 * 创建事件总线实例。
 */
export function createEventBus({ dedupeMax = 2000 } = {}) {
  const listeners = new Map(); // event -> Set<fn>
  const seenKeys = new Set();
  const sources = new Map(); // name -> { controller, dispose }
  const hookedInstances = new WeakMap(); // mi -> { signal }

  function markSeen(key) {
    if (seenKeys.has(key)) return false;
    seenKeys.add(key);
    while (seenKeys.size > dedupeMax) {
      const oldest = seenKeys.values().next().value;
      seenKeys.delete(oldest);
    }
    return true;
  }

  function off(event, fn) {
    const set = listeners.get(event);
    if (!set) return;
    set.delete(fn);
    if (set.size === 0) listeners.delete(event);
  }

  function on(event, fn, { signal } = {}) {
    if (typeof fn !== "function") return () => {};
    if (signal?.aborted) return () => {};

    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event).add(fn);

    const unsub = () => {
      off(event, fn);
      signal?.removeEventListener?.("abort", unsub);
    };

    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", unsub, { once: true });
    }
    return unsub;
  }

  function once(event, fn, { signal } = {}) {
    if (typeof fn !== "function" || signal?.aborted) return () => {};
    let unsub = () => {};
    const wrapped = (payload, meta) => {
      unsub();
      fn(payload, meta);
    };
    unsub = on(event, wrapped, { signal });
    return unsub;
  }

  function emit(event, payload, meta = {}) {
    const dedupeKey =
      meta.dedupeKey !== undefined
        ? meta.dedupeKey
        : meta.dedupe
          ? extractMsgId(payload)
          : null;

    if (dedupeKey !== null && dedupeKey !== undefined && dedupeKey !== "") {
      const composite = `${event}:${dedupeKey}`;
      if (!markSeen(composite)) return false;
    }

    const set = listeners.get(event);
    if (!set || set.size === 0) return true;
    for (const fn of Array.from(set)) {
      try {
        fn(payload, meta);
      } catch {}
    }
    return true;
  }

  /**
   * 桥接抖音页面原生 `unsafeWindow.__MESSAGE_INSTANCE__`（自动防重复挂钩、SPA 切房可更新 signal、按 `msg_id` 去重）。
   */
  function connectMessageInstance(targetWin, { signal } = {}) {
    const mi = targetWin?.__MESSAGE_INSTANCE__;
    if (!mi || typeof mi.on !== "function") return false;
    const existing = hookedInstances.get(mi);
    if (existing) {
      existing.signal = signal || null;
      return true;
    }
    const state = { signal: signal || null };
    hookedInstances.set(mi, state);

    for (const [nativeName, busEvent] of MESSAGE_INSTANCE_MAP) {
      try {
        mi.on(nativeName, (raw) => {
          if (state.signal?.aborted) return;
          const list = Array.isArray(raw) ? raw : [raw];
          for (const item of list) {
            if (!item) continue;
            const msgId = extractMsgId(item);
            emit(busEvent, item, {
              source: "messageInstance",
              nativeEvent: nativeName,
              dedupeKey: msgId,
            });
          }
        });
      } catch {}
    }
    return true;
  }

  /**
   * 注册可插拔数据源（如 Wave 3 `WsBridge`）。同名重注册会自动清理旧源。
   */
  function registerSource(name, startFn) {
    if (!name || typeof startFn !== "function") return () => {};
    unregisterSource(name);

    const controller = new AbortController();
    const record = { controller, dispose: null };
    sources.set(name, record);

    const sourceEmit = (event, payload, meta = {}) => {
      if (controller.signal.aborted) return false;
      return emit(event, payload, {
        source: name,
        dedupe: true,
        ...meta,
      });
    };

    try {
      const ret = startFn({ emit: sourceEmit, bus: api, signal: controller.signal });
      if (typeof ret === "function") record.dispose = ret;
      else if (ret && typeof ret.dispose === "function") record.dispose = () => ret.dispose();
    } catch {}

    return () => unregisterSource(name);
  }

  function unregisterSource(name) {
    const existing = sources.get(name);
    if (!existing) return;
    sources.delete(name);
    try {
      existing.controller.abort();
    } catch {}
    if (typeof existing.dispose === "function") {
      try {
        existing.dispose();
      } catch {}
    }
  }

  function clear() {
    for (const name of Array.from(sources.keys())) {
      unregisterSource(name);
    }
    listeners.clear();
    seenKeys.clear();
  }

  const api = {
    EVENTS,
    on,
    once,
    off,
    emit,
    connectMessageInstance,
    registerSource,
    unregisterSource,
    getSourceNames: () => Array.from(sources.keys()),
    listenerCount: (event) => listeners.get(event)?.size || 0,
    clear,
  };

  return api;
}

export const eventBus = createEventBus();

export const on = (event, fn, opts) => eventBus.on(event, fn, opts);
export const once = (event, fn, opts) => eventBus.once(event, fn, opts);
export const off = (event, fn) => eventBus.off(event, fn);
export const emit = (event, payload, meta) => eventBus.emit(event, payload, meta);
export const registerSource = (name, fn) => eventBus.registerSource(name, fn);
export const connectMessageInstance = (win, opts) => eventBus.connectMessageInstance(win, opts);
