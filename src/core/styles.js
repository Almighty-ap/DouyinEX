/**
 * 样式注入管理器：同时支持 `ShadowRoot` 与 `document.head`。
 * 优先走 `adoptedStyleSheets`（CSP 友好、零 DOM 污染），不支持或受限时自动回退 `<style>` 标签。
 */

const adoptedStore = new WeakMap(); // owner (ShadowRoot | Document) -> Map<id, CSSStyleSheet>

function resolveTarget(target) {
  if (target) return target;
  if (typeof document !== "undefined" && document.head) return document.head;
  return null;
}

function getSheetOwner(target) {
  if (!target) return null;
  // ShadowRoot 或 Document 自身持有 adoptedStyleSheets
  if ("adoptedStyleSheets" in target) return target;
  // document.head 等容器节点由其 ownerDocument 承载 adoptedStyleSheets
  if (target.ownerDocument && "adoptedStyleSheets" in target.ownerDocument) {
    return target.ownerDocument;
  }
  return null;
}

function getStyleContainer(target) {
  if (!target) return null;
  // Document -> head
  if (target.nodeType === 9) return target.head || target.documentElement || null;
  return target;
}

function canUseAdoptedStyleSheets(owner) {
  if (!owner || !("adoptedStyleSheets" in owner)) return false;
  const Ctor =
    owner.defaultView?.CSSStyleSheet ||
    owner.ownerDocument?.defaultView?.CSSStyleSheet ||
    (typeof CSSStyleSheet !== "undefined" ? CSSStyleSheet : null);
  if (typeof Ctor !== "function") return false;
  return typeof Ctor.prototype?.replaceSync === "function";
}

function getCssStyleSheetCtor(owner) {
  return (
    owner?.defaultView?.CSSStyleSheet ||
    owner?.ownerDocument?.defaultView?.CSSStyleSheet ||
    CSSStyleSheet
  );
}

function findFallbackStyleEl(container, id) {
  if (!container) return null;
  if (typeof container.querySelector === "function") {
    const byAttr = container.querySelector(`style[data-dyex-style-id="${id}"]`);
    if (byAttr) return byAttr;
  }
  if (typeof container.getElementById === "function") {
    const byId = container.getElementById(id);
    if (byId && byId.tagName?.toLowerCase() === "style") return byId;
  } else if (container.ownerDocument && typeof container.ownerDocument.getElementById === "function") {
    const byId = container.ownerDocument.getElementById(id);
    if (byId && byId.parentNode === container) return byId;
  }
  return null;
}

/**
 * 向 `ShadowRoot` 或 `document.head` 注入 / 更新指定 ID 的样式。
 * `cssText` 为空字符串时自动移除该样式。
 */
export function applyStyle(target, id, cssText) {
  const resolved = resolveTarget(target);
  if (!resolved || !id) return null;

  const text = cssText == null ? "" : String(cssText);
  if (!text) {
    removeStyle(resolved, id);
    return null;
  }

  const owner = getSheetOwner(resolved);
  if (canUseAdoptedStyleSheets(owner)) {
    try {
      let map = adoptedStore.get(owner);
      if (!map) {
        map = new Map();
        adoptedStore.set(owner, map);
      }
      let sheet = map.get(id);
      if (!sheet) {
        const Ctor = getCssStyleSheetCtor(owner);
        sheet = new Ctor();
        map.set(id, sheet);
      }
      sheet.replaceSync(text);
      const currentSheets = Array.isArray(owner.adoptedStyleSheets)
        ? owner.adoptedStyleSheets
        : Array.from(owner.adoptedStyleSheets || []);
      if (!currentSheets.includes(sheet)) {
        owner.adoptedStyleSheets = [...currentSheets, sheet];
      }
      return { mode: "adopted", sheet };
    } catch {
      // 回退到 <style>
    }
  }

  const container = getStyleContainer(resolved);
  if (!container) return null;
  const doc = container.ownerDocument || (resolved.nodeType === 9 ? resolved : document);
  if (!doc || typeof doc.createElement !== "function") return null;

  let el = findFallbackStyleEl(container, id);
  if (!el) {
    el = doc.createElement("style");
    el.id = id;
    el.setAttribute("data-dyex-style-id", id);
    container.appendChild(el);
  }
  el.textContent = text;
  return { mode: "style", element: el };
}

/**
 * 从 `ShadowRoot` 或 `document.head` 移除指定 ID 的样式。
 */
export function removeStyle(target, id) {
  const resolved = resolveTarget(target);
  if (!resolved || !id) return false;

  let removed = false;
  const owner = getSheetOwner(resolved);
  if (owner && adoptedStore.has(owner)) {
    const map = adoptedStore.get(owner);
    const sheet = map.get(id);
    if (sheet) {
      map.delete(id);
      try {
        const currentSheets = Array.isArray(owner.adoptedStyleSheets)
          ? owner.adoptedStyleSheets
          : Array.from(owner.adoptedStyleSheets || []);
        owner.adoptedStyleSheets = currentSheets.filter((s) => s !== sheet);
        removed = true;
      } catch {}
    }
  }

  const container = getStyleContainer(resolved);
  const el = findFallbackStyleEl(container, id);
  if (el) {
    try {
      el.remove();
      removed = true;
    } catch {}
  }

  return removed;
}
