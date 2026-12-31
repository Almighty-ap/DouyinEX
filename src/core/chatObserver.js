/**
 * 共享公屏列表观察者服务（纯 Node 可单测，跨 realm `nodeType === 1` 安全）：
 * - 统一托管 `.webcast-chatroom___list` 的单一重建巡检器与单一懒加载 `MutationObserver`；
 * - 仅当至少存在 1 个 `isActive() === true` 的订阅者时挂载 `MutationObserver`，全部失活时立即 `disconnect()`；
 * - 每批 DOM 变更仅做一次 `.webcast-chatroom___item` 去重收集，再分发给所有活跃订阅者；
 * - 额外暴露 `onListChange(cb)` 供悬停操作条、底部进场条、历史重绑等低频结构感知复用。
 */

function isDomElement(node) {
  return !!node && typeof node === "object" && node.nodeType === 1;
}

export const DEFAULT_CHAT_LIST_SELECTOR = ".webcast-chatroom___list";
export const DEFAULT_CHAT_ITEM_SELECTOR = ".webcast-chatroom___item";
export const DEFAULT_CHAT_OBSERVER_POLL_MS = 1500;

function getDefaultDoc() {
  return typeof document !== "undefined" ? document : null;
}

function getDefaultMutationObserver() {
  return typeof MutationObserver === "function" ? MutationObserver : null;
}

/** 仅向上收集 node 自身或其祖先 `.webcast-chatroom___item`（严禁向下 querySelectorAll） */
export function collectEnclosingChatItem(
  node,
  outSet,
  itemSelector = DEFAULT_CHAT_ITEM_SELECTOR
) {
  if (!node || !outSet) return;
  const targetEl = isDomElement(node)
    ? node
    : isDomElement(node.parentElement)
      ? node.parentElement
      : isDomElement(node.parentNode)
        ? node.parentNode
        : null;
  if (!targetEl) return;

  try {
    if (typeof targetEl.matches === "function" && targetEl.matches(itemSelector)) {
      outSet.add(targetEl);
    }
  } catch {}
  try {
    const ancestor =
      typeof targetEl.closest === "function" ? targetEl.closest(itemSelector) : null;
    if (isDomElement(ancestor)) outSet.add(ancestor);
  } catch {}
}

/** 从单个变更节点（Element 或 Text）收集关联的 `.webcast-chatroom___item` 元素至 outSet */
export function collectChatItemsFromNode(
  node,
  outSet,
  itemSelector = DEFAULT_CHAT_ITEM_SELECTOR,
  { includeDescendants = true } = {}
) {
  if (!node || !outSet) return;
  collectEnclosingChatItem(node, outSet, itemSelector);
  if (includeDescendants && isDomElement(node)) {
    try {
      const found = node.querySelectorAll?.(itemSelector);
      if (found) {
        for (let i = 0; i < found.length; i += 1) {
          if (isDomElement(found[i])) outSet.add(found[i]);
        }
      }
    } catch {}
  }
}

/**
 * 创建可独立实例化与纯 Node 单测的共享公屏观察者。
 */
export function createChatObserver({
  doc = null,
  MutationObserverCtor = undefined,
  setIntervalFn = (fn, ms) => setInterval(fn, ms),
  clearIntervalFn = (id) => clearInterval(id),
  listSelector = DEFAULT_CHAT_LIST_SELECTOR,
  itemSelector = DEFAULT_CHAT_ITEM_SELECTOR,
  pollMs = DEFAULT_CHAT_OBSERVER_POLL_MS,
} = {}) {
  const resolveDoc = () => doc || getDefaultDoc();
  const resolveMO = () =>
    MutationObserverCtor !== undefined ? MutationObserverCtor : getDefaultMutationObserver();

  const subscribers = new Map(); // id -> { id, isActive, onItems, onListChange, includeSecondaryLists, signal, unsub }
  const listListeners = new Set(); // cb(listEl)
  const secondaryObservers = new Map(); // Element -> MutationObserver
  let seq = 0;
  let listEl = null;
  let observer = null;
  let pollTimer = null;
  let destroyed = false;
  let attachCount = 0;
  let batchCount = 0;

  function isNodeConnected(el) {
    return isDomElement(el) && el.isConnected !== false;
  }

  function safeIsActive(sub) {
    if (!sub) return false;
    if (sub.signal?.aborted) return false;
    if (typeof sub.isActive !== "function") return true;
    try {
      return !!sub.isActive();
    } catch {
      return false;
    }
  }

  function safeIncludeSecondary(sub) {
    if (!sub || sub.signal?.aborted) return false;
    if (typeof sub.includeSecondaryLists === "function") {
      try {
        return !!sub.includeSecondaryLists();
      } catch {
        return false;
      }
    }
    return !!sub.includeSecondaryLists;
  }

  function countActiveSubscribers() {
    let count = 0;
    for (const sub of subscribers.values()) {
      if (safeIsActive(sub)) count += 1;
    }
    return count;
  }

  function countActiveSecondarySubscribers() {
    let count = 0;
    for (const sub of subscribers.values()) {
      if (safeIsActive(sub) && safeIncludeSecondary(sub)) count += 1;
    }
    return count;
  }

  function disconnectObserver() {
    if (observer) {
      try {
        observer.disconnect();
      } catch {}
      observer = null;
    }
  }

  function disconnectSecondaryObserver(el) {
    const mo = secondaryObservers.get(el);
    if (!mo) return;
    try {
      mo.disconnect();
    } catch {}
    secondaryObservers.delete(el);
  }

  function disconnectAllSecondaryObservers() {
    for (const mo of secondaryObservers.values()) {
      try {
        mo.disconnect();
      } catch {}
    }
    secondaryObservers.clear();
  }

  function stopPoller() {
    if (pollTimer !== null && pollTimer !== undefined) {
      try {
        clearIntervalFn(pollTimer);
      } catch {}
      pollTimer = null;
    }
  }

  function notifyListChanged(nextList) {
    for (const cb of Array.from(listListeners)) {
      try {
        cb(nextList);
      } catch {}
    }
    for (const sub of Array.from(subscribers.values())) {
      if (sub.signal?.aborted || typeof sub.onListChange !== "function") continue;
      try {
        sub.onListChange(nextList);
      } catch {}
    }
  }

  function dispatchItems(touched, sourceList, { secondaryOnly = false } = {}) {
    if (!touched || touched.size === 0) return;
    batchCount += 1;

    for (const sub of Array.from(subscribers.values())) {
      if (!safeIsActive(sub) || typeof sub.onItems !== "function") continue;
      if (secondaryOnly && !safeIncludeSecondary(sub)) continue;
      try {
        sub.onItems(touched, sourceList);
      } catch {}
    }
  }

  function handleMutations(mutations, { sourceList = listEl, isSecondary = false } = {}) {
    if (destroyed) return;
    if (isSecondary) {
      if (countActiveSecondarySubscribers() === 0) {
        disconnectAllSecondaryObservers();
        return;
      }
    } else if (countActiveSubscribers() === 0) {
      disconnectObserver();
      disconnectAllSecondaryObservers();
      return;
    }

    const touched = new Set();
    for (const m of mutations || []) {
      if (!m) continue;
      if (m.type === "characterData") {
        collectEnclosingChatItem(m.target, touched, itemSelector);
      } else if (m.type === "childList") {
        const added = m.addedNodes || [];
        for (let i = 0; i < added.length; i += 1) {
          collectChatItemsFromNode(added[i], touched, itemSelector);
        }
        collectEnclosingChatItem(m.target, touched, itemSelector);
      }
    }

    dispatchItems(touched, sourceList, { secondaryOnly: isSecondary });
  }

  function getSecondaryLists(primary) {
    const d = resolveDoc();
    if (!d || typeof d.querySelectorAll !== "function") return [];
    const found = [];
    const seen = new Set();
    try {
      const nodeList = d.querySelectorAll(listSelector) || [];
      for (let i = 0; i < nodeList.length; i += 1) {
        const el = nodeList[i];
        if (!isNodeConnected(el) || el === primary || seen.has(el)) continue;
        seen.add(el);
        found.push(el);
      }
    } catch {}
    return found;
  }

  function syncSecondaryObservers() {
    if (destroyed || !isNodeConnected(listEl) || countActiveSecondarySubscribers() === 0) {
      disconnectAllSecondaryObservers();
      return;
    }

    const activeLists = getSecondaryLists(listEl);
    const activeSet = new Set(activeLists);
    for (const el of Array.from(secondaryObservers.keys())) {
      if (!activeSet.has(el)) disconnectSecondaryObserver(el);
    }

    const MO = resolveMO();
    if (typeof MO !== "function") return;

    for (const secEl of activeLists) {
      if (secondaryObservers.has(secEl)) continue;
      try {
        const mo = new MO((mutations) =>
          handleMutations(mutations, { sourceList: secEl, isSecondary: true })
        );
        mo.observe(secEl, {
          childList: true,
          subtree: true,
          characterData: true,
        });
        secondaryObservers.set(secEl, mo);
        attachCount += 1;
        // 晚挂载的次级列表可能已含初始条目，立即补发给 opt-in 订阅者
        const initial = new Set();
        collectChatItemsFromNode(secEl, initial, itemSelector);
        dispatchItems(initial, secEl, { secondaryOnly: true });
      } catch {}
    }
  }

  function syncObserverAttachment() {
    if (destroyed) {
      disconnectObserver();
      disconnectAllSecondaryObservers();
      return;
    }
    const needObserve = isNodeConnected(listEl) && countActiveSubscribers() > 0;
    if (!needObserve) {
      disconnectObserver();
      disconnectAllSecondaryObservers();
      return;
    }
    if (!observer) {
      const MO = resolveMO();
      if (typeof MO === "function") {
        try {
          observer = new MO((mutations) =>
            handleMutations(mutations, { sourceList: listEl, isSecondary: false })
          );
          observer.observe(listEl, {
            childList: true,
            subtree: true,
            characterData: true,
          });
          attachCount += 1;
        } catch {
          observer = null;
        }
      }
    }
    syncSecondaryObservers();
  }

  function resolveList() {
    if (destroyed) return null;
    const d = resolveDoc();
    let found = null;
    if (d && typeof d.querySelector === "function") {
      try {
        const candidate = d.querySelector(listSelector);
        if (isNodeConnected(candidate)) found = candidate;
      } catch {}
    }

    if (found !== listEl) {
      disconnectObserver();
      listEl = found;
      notifyListChanged(listEl);
    } else if (listEl && !isNodeConnected(listEl)) {
      disconnectObserver();
      listEl = null;
      notifyListChanged(null);
    }

    syncObserverAttachment();
    return listEl;
  }

  function syncPoller() {
    if (destroyed) {
      stopPoller();
      return;
    }
    const needPoll = subscribers.size > 0 || listListeners.size > 0;
    if (!needPoll) {
      stopPoller();
      disconnectObserver();
      disconnectAllSecondaryObservers();
      return;
    }
    if (pollTimer === null && pollMs > 0 && typeof setIntervalFn === "function") {
      pollTimer = setIntervalFn(() => {
        if (!destroyed) resolveList();
      }, pollMs);
    }
  }

  function refresh() {
    if (destroyed) return null;
    const current = resolveList();
    syncPoller();
    return current;
  }

  function subscribe(sub = {}) {
    if (destroyed || !sub || typeof sub !== "object") return () => {};
    if (sub.signal?.aborted) return () => {};

    const id = sub.id || `chat_sub_${++seq}`;
    const prev = subscribers.get(id);
    if (prev?.unsub) prev.unsub();

    let removed = false;
    const unsub = () => {
      if (removed) return;
      removed = true;
      sub.signal?.removeEventListener?.("abort", unsub);
      if (subscribers.get(id) === entry) {
        subscribers.delete(id);
      }
      syncObserverAttachment();
      syncPoller();
      if (subscribers.size === 0 && listListeners.size === 0) {
        listEl = null;
      }
    };

    const entry = {
      id,
      isActive: typeof sub.isActive === "function" ? sub.isActive : () => true,
      onItems: typeof sub.onItems === "function" ? sub.onItems : null,
      onListChange: typeof sub.onListChange === "function" ? sub.onListChange : null,
      includeSecondaryLists:
        typeof sub.includeSecondaryLists === "function"
          ? sub.includeSecondaryLists
          : !!sub.includeSecondaryLists,
      signal: sub.signal || null,
      unsub,
    };

    subscribers.set(id, entry);
    sub.signal?.addEventListener?.("abort", unsub, { once: true });

    const prevList = listEl;
    resolveList();
    // 若列表已就绪且本次订阅未触发 listEl 变更，补发一次当前列表给新订阅者
    if (listEl && listEl === prevList && typeof entry.onListChange === "function" && !removed) {
      try {
        entry.onListChange(listEl);
      } catch {}
    }
    syncPoller();
    return unsub;
  }

  function onListChange(cb, { signal } = {}) {
    if (destroyed || typeof cb !== "function" || signal?.aborted) return () => {};
    let removed = false;
    const unsub = () => {
      if (removed) return;
      removed = true;
      signal?.removeEventListener?.("abort", unsub);
      listListeners.delete(cb);
      syncPoller();
      if (subscribers.size === 0 && listListeners.size === 0) {
        listEl = null;
      }
    };
    listListeners.add(cb);
    signal?.addEventListener?.("abort", unsub, { once: true });

    const prevList = listEl;
    resolveList();
    if (listEl && listEl === prevList && !removed) {
      try {
        cb(listEl);
      } catch {}
    }
    syncPoller();
    return unsub;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    stopPoller();
    disconnectObserver();
    disconnectAllSecondaryObservers();
    for (const sub of Array.from(subscribers.values())) {
      sub.signal?.removeEventListener?.("abort", sub.unsub);
    }
    subscribers.clear();
    listListeners.clear();
    listEl = null;
  }

  function getStats() {
    return {
      observing: !!observer || secondaryObservers.size > 0,
      polling: pollTimer !== null,
      subscriberCount: subscribers.size,
      activeSubscriberCount: countActiveSubscribers(),
      listListenerCount: listListeners.size,
      listConnected: isNodeConnected(listEl),
      secondaryObserverCount: secondaryObservers.size,
      attachCount,
      batchCount,
    };
  }

  return {
    subscribe,
    onListChange,
    refresh,
    destroy,
    getStats,
    getListElement: () => (isNodeConnected(listEl) ? listEl : null),
  };
}

export const chatObserver = createChatObserver();
