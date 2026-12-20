/**
 * 悬浮弹幕层扩展桥接器：
 * 为 Wave 2 `DanmakuCombo`（重复弹幕 ×N 聚合放大）与 `DanmakuStyle`（去炫彩底框/样式覆写）
 * 提供零文件耦合的预处理、样式覆写、后置渲染与悬停动作插槽。
 */

export function createDanmakuBridge() {
  const preprocessors = new Map(); // id -> { id, priority, order, fn, abortUnsub }
  const styleOverrides = new Map(); // id -> { id, priority, order, fn, abortUnsub }
  const postRenders = new Map(); // id -> { id, priority, order, fn, abortUnsub }
  const hoverActions = new Map(); // id -> { id, priority, order, spec, abortUnsub }
  let seq = 0;

  function addEntry(map, fnOrSpec, opts = {}, kind = "hook") {
    const id =
      typeof opts.id === "string" && opts.id.trim() ? opts.id.trim() : `${kind}_${++seq}`;
    if (opts.signal?.aborted) return () => {};
    removeEntry(map, id);

    const priority = Number.isFinite(Number(opts.priority)) ? Number(opts.priority) : 100;
    const entry = {
      id,
      priority,
      order: ++seq,
      value: fnOrSpec,
      abortUnsub: null,
    };

    if (opts.signal && typeof opts.signal.addEventListener === "function") {
      const onAbort = () => removeEntry(map, id);
      opts.signal.addEventListener("abort", onAbort, { once: true });
      entry.abortUnsub = () => opts.signal.removeEventListener("abort", onAbort);
    }

    map.set(id, entry);
    return () => removeEntry(map, id);
  }

  function removeEntry(map, id) {
    const existing = map.get(id);
    if (!existing) return false;
    existing.abortUnsub?.();
    map.delete(id);
    return true;
  }

  function getSorted(map) {
    return Array.from(map.values()).sort((a, b) => a.priority - b.priority || a.order - b.order);
  }

  /**
   * 注册弹幕渲染前预处理器。
   * 回调 `(item, api)` 可返回：
   * - 新/修改后的 `item` 对象继续流转；
   * - `{ action: "drop" | "consume" }` 或 `false` / `null` 终止新轨道发射（例如已原地递增 `×N` 角标）；
   * - `undefined` 保持原样流转。
   */
  function registerPreprocessor(fn, opts = {}) {
    if (typeof fn !== "function") {
      throw new Error("danmakuBridge.registerPreprocessor: expected a function");
    }
    return addEntry(preprocessors, fn, opts, "pre");
  }

  /**
   * 依次执行全部弹幕预处理器，返回 `{ handled, drop, action, item }`。
   */
  function runPreprocessors(initialItem, api = {}) {
    let item = initialItem && typeof initialItem === "object" ? { ...initialItem } : initialItem;

    for (const entry of getSorted(preprocessors)) {
      try {
        const res = entry.value(item, api);
        if (res === false || res === null) {
          return { handled: true, drop: true, action: "drop", item };
        }
        if (res && typeof res === "object") {
          if (res.action === "drop" || res.action === "consume") {
            return {
              handled: true,
              drop: true,
              action: res.action,
              item: res.item || item,
            };
          }
          item = res;
        }
      } catch {}
    }

    return { handled: false, drop: false, action: "render", item };
  }

  /**
   * 注册弹幕样式覆写提供者（函数 `(baseStyle, context) => partialStyle` 或静态对象）。
   */
  function registerStyleOverride(fnOrObj, opts = {}) {
    if (typeof fnOrObj !== "function" && (!fnOrObj || typeof fnOrObj !== "object")) {
      throw new Error("danmakuBridge.registerStyleOverride: expected function or object");
    }
    return addEntry(styleOverrides, fnOrObj, opts, "style");
  }

  /**
   * 计算合并后的最终弹幕样式对象。
   */
  function getStyleOverrides(baseStyle = {}, context = {}) {
    const merged = { ...(baseStyle && typeof baseStyle === "object" ? baseStyle : {}) };
    for (const entry of getSorted(styleOverrides)) {
      try {
        const patch =
          typeof entry.value === "function" ? entry.value({ ...merged }, context) : entry.value;
        if (patch && typeof patch === "object") {
          for (const [k, v] of Object.entries(patch)) {
            if (v !== undefined) merged[k] = v;
          }
        }
      } catch {}
    }
    return merged;
  }

  /**
   * 注册渲染后钩子（`DanmakuCombo` 可据此绑定已上屏 DOM 节点并更新 `×N` 徽标）。
   */
  function registerPostRender(fn, opts = {}) {
    if (typeof fn !== "function") {
      throw new Error("danmakuBridge.registerPostRender: expected a function");
    }
    return addEntry(postRenders, fn, opts, "post");
  }

  function runPostRender(el, item, api = {}) {
    for (const entry of getSorted(postRenders)) {
      try {
        entry.value(el, item, api);
      } catch {}
    }
  }

  /**
   * 注册飘屏悬停快捷操作项（如 Phase 2 复制/拉黑快捷按钮）。
   */
  function registerHoverAction(spec, opts = {}) {
    if (!spec || typeof spec !== "object") {
      throw new Error("danmakuBridge.registerHoverAction: expected an action spec object");
    }
    return addEntry(hoverActions, spec, { id: spec.id, priority: spec.order, ...opts }, "action");
  }

  function getHoverActions(item) {
    const list = [];
    for (const entry of getSorted(hoverActions)) {
      const spec = entry.value;
      if (typeof spec.when === "function") {
        try {
          if (!spec.when(item)) continue;
        } catch {
          continue;
        }
      }
      list.push({ ...spec });
    }
    return list;
  }

  function clear() {
    for (const m of [preprocessors, styleOverrides, postRenders, hoverActions]) {
      for (const id of Array.from(m.keys())) removeEntry(m, id);
    }
  }

  return {
    registerPreprocessor,
    runPreprocessors,
    registerStyleOverride,
    getStyleOverrides,
    registerPostRender,
    runPostRender,
    registerHoverAction,
    getHoverActions,
    clear,
  };
}

export const danmakuBridge = createDanmakuBridge();

export const registerPreprocessor = (fn, opts) => danmakuBridge.registerPreprocessor(fn, opts);
export const runPreprocessors = (item, api) => danmakuBridge.runPreprocessors(item, api);
export const registerStyleOverride = (fn, opts) => danmakuBridge.registerStyleOverride(fn, opts);
export const getStyleOverrides = (base, ctx) => danmakuBridge.getStyleOverrides(base, ctx);
export const registerPostRender = (fn, opts) => danmakuBridge.registerPostRender(fn, opts);
export const runPostRender = (el, item, api) => danmakuBridge.runPostRender(el, item, api);
export const registerHoverAction = (spec, opts) => danmakuBridge.registerHoverAction(spec, opts);
export const getHoverActions = (item) => danmakuBridge.getHoverActions(item);
