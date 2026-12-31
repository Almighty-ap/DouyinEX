/**
 * 全局快捷键调度器：
 * - `e.composedPath()[0]` Shadow DOM 穿透识别
 * - 自动豁免 input / textarea / select / contenteditable / IME 组合输入
 * - 接入 `isRealDocumentFocused()` 防止 Keepalive 假焦点误吞键
 * - 支持运行时改键（`rebind`）与冲突检测（`findConflicts` / `getAllConflicts`）
 */

import { isRealDocumentFocused as defaultIsFocused } from "./earlyHooks.js";
import { error as logError } from "./log.js";

const MOD_ORDER = ["Ctrl", "Alt", "Shift", "Meta"];
const MOD_ALIASES = {
  ctrl: "Ctrl",
  control: "Ctrl",
  alt: "Alt",
  option: "Alt",
  shift: "Shift",
  meta: "Meta",
  cmd: "Meta",
  command: "Meta",
  win: "Meta",
};

const KEY_ALIASES = {
  esc: "Escape",
  escape: "Escape",
  space: "Space",
  " ": "Space",
  enter: "Enter",
  return: "Enter",
  tab: "Tab",
  backspace: "Backspace",
  delete: "Delete",
  del: "Delete",
  left: "ArrowLeft",
  arrowleft: "ArrowLeft",
  right: "ArrowRight",
  arrowright: "ArrowRight",
  up: "ArrowUp",
  arrowup: "ArrowUp",
  down: "ArrowDown",
  arrowdown: "ArrowDown",
  plus: "Plus",
  "+": "Plus",
  add: "Plus",
  numpadadd: "Plus",
  minus: "-",
};

function tokenizeCombo(raw) {
  const trimmed = raw.trim();
  if (!trimmed) return [];
  if (trimmed === "+") return ["Plus"];
  const normalizedRaw = /\+\s*\+$/.test(trimmed)
    ? trimmed.replace(/\+\s*\+$/, "+Plus")
    : trimmed;
  return normalizedRaw
    .split("+")
    .map((p) => p.trim())
    .filter(Boolean);
}

function normalizeKeyToken(raw) {
  const token = String(raw || "").trim();
  if (!token) return "";
  const lower = token.toLowerCase();
  if (KEY_ALIASES[lower]) return KEY_ALIASES[lower];
  if (/^key([a-z])$/i.test(token)) return token.slice(3).toUpperCase();
  if (/^digit([0-9])$/i.test(token)) return token.slice(5);
  if (/^f([1-9]|1[0-2])$/i.test(token)) return token.toUpperCase();
  if (token.length === 1) return token.toUpperCase();
  return token;
}

/** 将快捷键字符串标准化为 `Ctrl+Alt+Shift+Meta+<Key>` 格式；空/无效返回 "" */
export function normalizeCombo(combo) {
  if (!combo || typeof combo !== "string") return "";
  if (combo === " ") return "Space";
  const parts = tokenizeCombo(combo);
  if (!parts.length) return "";

  const mods = new Set();
  let mainKey = "";
  for (const part of parts) {
    const mod = MOD_ALIASES[part.toLowerCase()];
    if (mod) {
      mods.add(mod);
    } else {
      mainKey = normalizeKeyToken(part);
    }
  }
  if (!mainKey) return "";

  const orderedMods = MOD_ORDER.filter((m) => mods.has(m));
  return [...orderedMods, mainKey].join("+");
}

/** 从 KeyboardEvent 提取标准化组合键 */
export function eventToCombo(e) {
  if (!e) return "";
  const key = e.key || "";
  if (key === "Control" || key === "Alt" || key === "Shift" || key === "Meta") return "";

  let main = "";
  if (typeof e.code === "string" && /^Key[A-Z]$/.test(e.code)) {
    main = e.code.slice(3);
  } else if (typeof e.code === "string" && /^Digit[0-9]$/.test(e.code)) {
    main = e.code.slice(5);
  } else if (e.code === "Space" || key === " ") {
    main = "Space";
  } else if (e.code === "NumpadAdd" || key === "+") {
    main = "Plus";
  } else {
    main = normalizeKeyToken(key || e.code || "");
  }
  if (!main) return "";

  const parts = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");
  parts.push(main);
  return parts.join("+");
}

/** 判断事件起点或穿透路径是否处于可编辑输入态（兼容 Shadow DOM） */
export function isEditableTarget(node, path) {
  const nodes = Array.isArray(path) && path.length ? path : node ? [node] : [];
  for (const el of nodes) {
    if (!el || typeof el !== "object") continue;
    const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (el.isContentEditable === true) return true;
    if (typeof el.getAttribute === "function") {
      const ce = el.getAttribute("contenteditable");
      if (ce !== null && ce !== "false") return true;
      const role = el.getAttribute("role");
      if (role === "textbox" || role === "searchbox" || role === "combobox") return true;
    }
  }
  return false;
}

/**
 * 创建快捷键管理器（支持纯 Node 测试注入 `isFocused`）。
 */
export function createHotkeyManager({ isFocused = defaultIsFocused } = {}) {
  const bindings = new Map(); // id -> binding record
  let attachedTarget = null;
  let paused = false;

  function findConflicts(combo, excludeId = null) {
    const norm = normalizeCombo(combo);
    if (!norm) return [];
    const conflicts = [];
    for (const [id, rec] of bindings.entries()) {
      if (id === excludeId) continue;
      if (!rec.enabled) continue;
      if (rec.combo === norm) conflicts.push(id);
    }
    return conflicts;
  }

  function getAllConflicts() {
    const byCombo = new Map();
    for (const [id, rec] of bindings.entries()) {
      if (!rec.enabled || !rec.combo) continue;
      if (!byCombo.has(rec.combo)) byCombo.set(rec.combo, []);
      byCombo.get(rec.combo).push(id);
    }
    const out = {};
    for (const [combo, ids] of byCombo.entries()) {
      if (ids.length > 1) out[combo] = ids;
    }
    return out;
  }

  function unregister(id) {
    const rec = bindings.get(id);
    if (!rec) return false;
    rec.abortUnsub?.();
    bindings.delete(id);
    return true;
  }

  function register(spec) {
    if (!spec || typeof spec !== "object" || !spec.id) {
      throw new Error("hotkey.register: spec requires an id");
    }
    if (spec.signal?.aborted) return () => {};
    unregister(spec.id);

    const defaultKey = normalizeCombo(spec.defaultKey || spec.combo || "");
    const combo = normalizeCombo(spec.combo !== undefined ? spec.combo : defaultKey);
    const rec = {
      id: spec.id,
      combo,
      defaultKey,
      label: spec.label || spec.id,
      description: spec.description || "",
      handler: typeof spec.handler === "function" ? spec.handler : () => {},
      allowInInput: !!spec.allowInInput,
      allowUnfocused: !!spec.allowUnfocused,
      preventDefault: spec.preventDefault !== false,
      stopPropagation: spec.stopPropagation !== false,
      enabled: spec.enabled !== false,
      abortUnsub: null,
    };

    if (spec.signal && typeof spec.signal.addEventListener === "function") {
      const onAbort = () => unregister(spec.id);
      spec.signal.addEventListener("abort", onAbort, { once: true });
      rec.abortUnsub = () => spec.signal.removeEventListener("abort", onAbort);
    }

    bindings.set(spec.id, rec);
    return () => unregister(spec.id);
  }

  function rebind(id, newCombo) {
    const rec = bindings.get(id);
    if (!rec) return { ok: false, combo: "", conflicts: [] };
    const norm = newCombo ? normalizeCombo(newCombo) : "";
    const conflicts = norm ? findConflicts(norm, id) : [];
    rec.combo = norm;
    return { ok: true, combo: norm, conflicts };
  }

  function setEnabled(id, enabled) {
    const rec = bindings.get(id);
    if (!rec) return false;
    rec.enabled = !!enabled;
    return true;
  }

  function handleKeyDown(e) {
    if (paused || !e) return false;
    // IME 组合输入严格豁免
    if (e.isComposing || e.keyCode === 229 || e.key === "Process") return false;

    const combo = eventToCombo(e);
    if (!combo) return false;

    const path = typeof e.composedPath === "function" ? e.composedPath() : [e.target];
    const origin = path[0] || e.target;
    const editable = isEditableTarget(origin, path);
    const focused = typeof isFocused === "function" ? !!isFocused() : true;

    let triggered = false;
    for (const rec of bindings.values()) {
      if (!rec.enabled || rec.combo !== combo) continue;
      if (!focused && !rec.allowUnfocused) continue;
      if (editable && !rec.allowInInput) continue;

      if (rec.preventDefault && typeof e.preventDefault === "function") {
        e.preventDefault();
      }
      if (rec.stopPropagation) {
        if (typeof e.stopPropagation === "function") {
          e.stopPropagation();
        }
        if (typeof e.stopImmediatePropagation === "function") {
          e.stopImmediatePropagation();
        }
      }
      try {
        rec.handler(e, { id: rec.id, combo });
      } catch (err) {
        logError("hotkey", `handler failed (${rec.id})`, err);
      }
      triggered = true;
      break;
    }
    return triggered;
  }

  function attach(target = typeof document !== "undefined" ? document : null) {
    if (!target || typeof target.addEventListener !== "function") return () => {};
    if (attachedTarget === target) return () => detach();
    detach();
    attachedTarget = target;
    target.addEventListener("keydown", handleKeyDown, true);
    return () => detach();
  }

  function detach() {
    if (attachedTarget && typeof attachedTarget.removeEventListener === "function") {
      attachedTarget.removeEventListener("keydown", handleKeyDown, true);
    }
    attachedTarget = null;
  }

  return {
    normalizeCombo,
    eventToCombo,
    isEditableTarget,
    register,
    unregister,
    rebind,
    setEnabled,
    setPaused: (v) => {
      paused = !!v;
    },
    isPaused: () => paused,
    findConflicts,
    getAllConflicts,
    getBindings: () =>
      Array.from(bindings.values()).map((r) => ({
        id: r.id,
        combo: r.combo,
        defaultKey: r.defaultKey,
        label: r.label,
        description: r.description,
        enabled: r.enabled,
      })),
    handleKeyDown,
    attach,
    detach,
  };
}

export const hotkey = createHotkeyManager();

export const registerHotkey = (spec) => hotkey.register(spec);
export const unregisterHotkey = (id) => hotkey.unregister(id);
export const rebindHotkey = (id, combo) => hotkey.rebind(id, combo);
export const findHotkeyConflicts = (combo, excludeId) => hotkey.findConflicts(combo, excludeId);
