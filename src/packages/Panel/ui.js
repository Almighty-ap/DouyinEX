/**
 * 面板通用暗色 UI 控件构造器（供各功能模块在 `panel.render(container, ctx)` 中使用）。
 * 所有控件严格使用 `Panel.css` 的 `.dyex-*` 类名，支持传入 `ctx` / `key` 自动双向绑定配置。
 */

function resolveSettingAdapter(opts = {}) {
  const key = opts.key || opts.settingKey || null;
  const ctx = opts.ctx || null;
  const storage = opts.storage || ctx?.storage || null;
  if (!key) return null;

  const getVal = () => {
    if (typeof ctx?.getSettings === "function") return ctx.getSettings()[key];
    if (typeof storage?.getSettings === "function") return storage.getSettings()[key];
    return undefined;
  };

  const setVal = (v) => {
    if (typeof ctx?.setSetting === "function") return ctx.setSetting(key, v);
    if (typeof storage?.setSetting === "function") return storage.setSetting(key, v);
    return v;
  };

  const subscribe = (fn) => {
    if (typeof ctx?.onSettingChange === "function") {
      return ctx.onSettingChange((changedKey, nextVal) => {
        if (changedKey === key) fn(nextVal);
      });
    }
    if (typeof storage?.onSettingChange === "function") {
      const off = storage.onSettingChange((changedKey, nextVal) => {
        if (changedKey === key) fn(nextVal);
      });
      ctx?.onCleanup?.(off);
      return off;
    }
    return () => {};
  };

  return { key, getVal, setVal, subscribe };
}

/** 轻量 DOM 节点构造器 */
export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs && typeof attrs === "object") {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === null || v === false) continue;
      if (k === "class" || k === "className") {
        node.className = String(v);
      } else if (k === "text" || k === "textContent") {
        node.textContent = String(v);
      } else if (k === "dataset" && typeof v === "object") {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== undefined && dv !== null) node.dataset[dk] = String(dv);
        }
      } else if (k === "style" && typeof v === "object") {
        Object.assign(node.style, v);
      } else if (k.startsWith("on") && typeof v === "function") {
        node.addEventListener(k.slice(2).toLowerCase(), v);
      } else if (v === true) {
        node.setAttribute(k, "");
      } else {
        node.setAttribute(k, String(v));
      }
    }
  }
  const appendItem = (item) => {
    if (item === undefined || item === null || item === false) return;
    if (Array.isArray(item)) {
      item.forEach(appendItem);
    } else if (typeof item === "string" || typeof item === "number") {
      node.appendChild(document.createTextNode(String(item)));
    } else if (item.nodeType) {
      node.appendChild(item);
    }
  };
  children.forEach(appendItem);
  return node;
}

function buildLabelBlock(label, desc) {
  const wrap = document.createElement("div");
  wrap.className = "dyex-grow dyex-label-wrap";
  if (label) {
    const lbl = document.createElement("span");
    lbl.className = "dyex-label";
    lbl.textContent = label;
    wrap.appendChild(lbl);
  }
  if (desc) {
    const d = document.createElement("span");
    d.className = "dyex-desc";
    d.textContent = desc;
    wrap.appendChild(d);
  }
  return wrap;
}

/** 创建面板分组卡片（支持可选折叠） */
export function createSection(opts = {}) {
  const {
    title = "",
    desc = opts.description || "",
    collapsible = false,
    collapsed = opts.defaultCollapsed || false,
    badge = "",
    className = "",
  } = opts;

  const root = document.createElement("section");
  root.className = `dyex-section${collapsible ? " is-collapsible" : ""}${collapsible && collapsed ? " is-collapsed" : ""}${className ? ` ${className}` : ""}`;

  let header = null;
  if (title || collapsible) {
    header = document.createElement("div");
    header.className = "dyex-section-header";

    const h3 = document.createElement("h3");
    h3.className = "dyex-section-title";
    if (collapsible) {
      const arrow = document.createElement("span");
      arrow.className = "dyex-collapse-arrow";
      arrow.textContent = "▸";
      h3.appendChild(arrow);
    }
    const titleSpan = document.createElement("span");
    titleSpan.textContent = title;
    h3.appendChild(titleSpan);
    header.appendChild(h3);

    if (badge) {
      const badgeEl = document.createElement("span");
      badgeEl.className = "dyex-badge";
      badgeEl.textContent = badge;
      header.appendChild(badgeEl);
    }

    if (collapsible) {
      header.addEventListener("click", () => {
        root.classList.toggle("is-collapsed");
      });
    }

    root.appendChild(header);
  }

  if (desc) {
    const p = document.createElement("p");
    p.className = "dyex-desc";
    p.textContent = desc;
    root.appendChild(p);
  }

  const body = document.createElement("div");
  body.className = "dyex-section-body";
  root.appendChild(body);

  return {
    root,
    header,
    body,
    setCollapsed(next) {
      root.classList.toggle("is-collapsed", !!next);
    },
    isCollapsed() {
      return root.classList.contains("is-collapsed");
    },
  };
}

/** 创建开关行（支持自动配置双向绑定） */
export function createSwitchRow(opts = {}) {
  const {
    label = "",
    desc = opts.description || "",
    checked,
    value,
    disabled = false,
    onChange,
  } = opts;
  const binding = resolveSettingAdapter(opts);
  const initial =
    checked !== undefined
      ? !!checked
      : value !== undefined
        ? !!value
        : binding
          ? !!binding.getVal()
          : false;

  const row = document.createElement("div");
  row.className = "dyex-row";

  const labelBlock = buildLabelBlock(label, desc);
  const switchLabel = document.createElement("label");
  switchLabel.className = "dyex-switch";

  const input = document.createElement("input");
  input.type = "checkbox";
  input.checked = initial;
  input.disabled = !!disabled;
  if (binding?.key) input.dataset.key = binding.key;

  const track = document.createElement("span");
  switchLabel.append(input, track);

  labelBlock.style.cursor = disabled ? "default" : "pointer";
  labelBlock.addEventListener("click", () => {
    if (input.disabled) return;
    input.checked = !input.checked;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });

  input.addEventListener("change", () => {
    const next = !!input.checked;
    const saved = binding ? !!binding.setVal(next) : next;
    input.checked = saved;
    onChange?.(saved, input);
  });

  binding?.subscribe((next) => {
    input.checked = !!next;
  });

  row.append(labelBlock, switchLabel);
  row.input = input;
  row.getValue = () => !!input.checked;
  row.setValue = (next) => {
    input.checked = !!next;
  };
  return row;
}

/** 创建滑块行（带实时数值显示与配置绑定） */
export function createSliderRow(opts = {}) {
  const {
    label = "",
    desc = opts.description || "",
    min = 0,
    max = 100,
    step = 1,
    value,
    unit = "",
    formatValue,
    disabled = false,
    livePersist = false,
    livePersistDebounceMs = 150,
    onInput,
    onChange,
  } = opts;
  const binding = resolveSettingAdapter(opts);
  const rawInit = value !== undefined ? value : binding ? binding.getVal() : min;
  const initial = Number.isFinite(Number(rawInit)) ? Number(rawInit) : min;

  const fmt = (v) =>
    typeof formatValue === "function" ? String(formatValue(v)) : `${v}${unit}`;

  const row = document.createElement("div");
  row.className = "dyex-row";

  const labelBlock = buildLabelBlock(label, desc);
  const wrap = document.createElement("div");
  wrap.className = "dyex-slider-wrap";

  const input = document.createElement("input");
  input.type = "range";
  input.className = "dyex-slider";
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(initial);
  input.disabled = !!disabled;
  if (binding?.key) input.dataset.key = binding.key;

  const valEl = document.createElement("span");
  valEl.className = "dyex-val";
  valEl.textContent = fmt(initial);

  const syncFill = (v) => {
    const lo = Number(input.min);
    const hi = Number(input.max);
    const span = hi - lo;
    const pct =
      Number.isFinite(lo) && Number.isFinite(hi) && span > 0
        ? Math.min(100, Math.max(0, ((Number(v) - lo) / span) * 100))
        : 0;
    input.style?.setProperty?.("--dyex-slider-pct", `${pct}%`);
  };
  syncFill(initial);

  let persistTimer = null;
  let hasPendingPersist = false;
  let pendingPersistVal = initial;

  const scheduleTimer = (fn, ms) =>
    typeof opts.ctx?.setTimeout === "function" ? opts.ctx.setTimeout(fn, ms) : setTimeout(fn, ms);
  const cancelTimer = (id) => {
    if (id === null || id === undefined) return;
    if (typeof opts.ctx?.clearTimeout === "function") opts.ctx.clearTimeout(id);
    else clearTimeout(id);
  };

  const flushLivePersist = () => {
    if (persistTimer !== null) {
      cancelTimer(persistTimer);
      persistTimer = null;
    }
    if (!hasPendingPersist) return;
    hasPendingPersist = false;
    if (binding) {
      binding.setVal(pendingPersistVal);
    }
  };

  if (livePersist && binding) {
    if (typeof opts.ctx?.onCleanup === "function") {
      opts.ctx.onCleanup(flushLivePersist);
    } else if (opts.ctx?.signal && typeof opts.ctx.signal.addEventListener === "function") {
      opts.ctx.signal.addEventListener("abort", flushLivePersist, { once: true });
    }
  }

  input.addEventListener("input", () => {
    const n = Number(input.value);
    valEl.textContent = fmt(n);
    syncFill(n);
    if (livePersist && binding) {
      pendingPersistVal = n;
      hasPendingPersist = true;
      if (livePersistDebounceMs > 0) {
        if (persistTimer !== null) cancelTimer(persistTimer);
        persistTimer = scheduleTimer(() => {
          persistTimer = null;
          flushLivePersist();
        }, livePersistDebounceMs);
      } else {
        flushLivePersist();
      }
    }
    onInput?.(n, input);
  });

  input.addEventListener("change", () => {
    if (persistTimer !== null) {
      cancelTimer(persistTimer);
      persistTimer = null;
    }
    hasPendingPersist = false;
    const n = Number(input.value);
    const saved = binding ? Number(binding.setVal(n)) : n;
    input.value = String(saved);
    valEl.textContent = fmt(saved);
    syncFill(saved);
    onChange?.(saved, input);
  });

  binding?.subscribe((next) => {
    const n = Number(next);
    if (!Number.isFinite(n)) return;
    input.value = String(n);
    valEl.textContent = fmt(n);
    syncFill(n);
  });

  wrap.append(input, valEl);
  row.append(labelBlock, wrap);
  row.input = input;
  row.valueEl = valEl;
  row.getValue = () => Number(input.value);
  row.setValue = (next) => {
    const n = Number(next);
    if (!Number.isFinite(n)) return;
    input.value = String(n);
    valEl.textContent = fmt(n);
    syncFill(n);
  };
  return row;
}

/** 创建下拉选择行 */
export function createSelectRow(opts = {}) {
  const {
    label = "",
    desc = opts.description || "",
    options = [],
    value,
    disabled = false,
    onChange,
  } = opts;
  const binding = resolveSettingAdapter(opts);
  const initial = value !== undefined ? value : binding ? binding.getVal() : undefined;

  const row = document.createElement("div");
  row.className = "dyex-row";

  const labelBlock = buildLabelBlock(label, desc);
  const select = document.createElement("select");
  select.className = "dyex-select";
  select.disabled = !!disabled;
  if (binding?.key) select.dataset.key = binding.key;

  for (const opt of options) {
    const o = document.createElement("option");
    if (typeof opt === "string" || typeof opt === "number") {
      o.value = String(opt);
      o.textContent = String(opt);
    } else if (opt && typeof opt === "object") {
      o.value = String(opt.value ?? "");
      o.textContent = String(opt.label ?? opt.value ?? "");
      if (opt.disabled) o.disabled = true;
    }
    select.appendChild(o);
  }

  if (initial !== undefined && initial !== null) {
    select.value = String(initial);
  }

  select.addEventListener("change", () => {
    const val = select.value;
    const saved = binding ? binding.setVal(val) : val;
    if (saved !== undefined && saved !== null) select.value = String(saved);
    onChange?.(saved, select);
  });

  binding?.subscribe((next) => {
    if (next !== undefined && next !== null) select.value = String(next);
  });

  row.append(labelBlock, select);
  row.select = select;
  row.getValue = () => select.value;
  row.setValue = (next) => {
    if (next !== undefined && next !== null) select.value = String(next);
  };
  return row;
}

/** 创建数字输入行 */
export function createNumberRow(opts = {}) {
  const {
    label = "",
    desc = opts.description || "",
    min,
    max,
    step = 1,
    value,
    unit = "",
    disabled = false,
    onChange,
  } = opts;
  const binding = resolveSettingAdapter(opts);
  const rawInit = value !== undefined ? value : binding ? binding.getVal() : 0;

  const row = document.createElement("div");
  row.className = "dyex-row";

  const labelBlock = buildLabelBlock(label, desc);
  const ctrl = document.createElement("div");
  ctrl.className = "dyex-row-inline dyex-ctrl";

  const input = document.createElement("input");
  input.type = "number";
  input.className = "dyex-input dyex-input-num";
  if (min !== undefined) input.min = String(min);
  if (max !== undefined) input.max = String(max);
  if (step !== undefined) input.step = String(step);
  input.value = rawInit !== undefined && rawInit !== null ? String(rawInit) : "";
  input.disabled = !!disabled;
  if (binding?.key) input.dataset.key = binding.key;

  input.addEventListener("change", () => {
    const parsed = Number(input.value);
    const saved = binding ? binding.setVal(parsed) : parsed;
    input.value = String(saved);
    onChange?.(saved, input);
  });

  binding?.subscribe((next) => {
    if (next !== undefined && next !== null) input.value = String(next);
  });

  ctrl.appendChild(input);
  if (unit) {
    const u = document.createElement("span");
    u.className = "dyex-desc";
    u.textContent = unit;
    ctrl.appendChild(u);
  }

  row.append(labelBlock, ctrl);
  row.input = input;
  row.getValue = () => Number(input.value);
  row.setValue = (next) => {
    input.value = String(next);
  };
  return row;
}

/** 创建文本输入行 */
export function createInputRow(opts = {}) {
  const {
    label = "",
    desc = opts.description || "",
    placeholder = "",
    type = "text",
    value,
    disabled = false,
    onInput,
    onChange,
  } = opts;
  const binding = resolveSettingAdapter(opts);
  const initial = value !== undefined ? value : binding ? binding.getVal() : "";

  const row = document.createElement("div");
  row.className = label || desc ? "dyex-row-stack" : "dyex-row";

  if (label || desc) {
    row.appendChild(buildLabelBlock(label, desc));
  }

  const input = document.createElement("input");
  input.type = type;
  input.className = "dyex-input dyex-grow";
  input.placeholder = placeholder;
  input.value = initial == null ? "" : String(initial);
  input.disabled = !!disabled;
  if (binding?.key) input.dataset.key = binding.key;

  input.addEventListener("input", () => onInput?.(input.value, input));
  input.addEventListener("change", () => {
    const saved = binding ? binding.setVal(input.value) : input.value;
    input.value = saved == null ? "" : String(saved);
    onChange?.(saved, input);
  });

  binding?.subscribe((next) => {
    const str = next == null ? "" : String(next);
    if (input.value !== str) input.value = str;
  });

  row.appendChild(input);
  row.input = input;
  row.getValue = () => input.value;
  row.setValue = (next) => {
    input.value = next == null ? "" : String(next);
  };
  return row;
}

/** 创建多行文本框行 */
export function createTextareaRow(opts = {}) {
  const {
    label = "",
    desc = opts.description || "",
    placeholder = "",
    rows = 3,
    value,
    disabled = false,
    onInput,
    onChange,
  } = opts;
  const binding = resolveSettingAdapter(opts);
  const initial = value !== undefined ? value : binding ? binding.getVal() : "";

  const row = document.createElement("div");
  row.className = "dyex-row-stack";

  if (label || desc) {
    row.appendChild(buildLabelBlock(label, desc));
  }

  const textarea = document.createElement("textarea");
  textarea.className = "dyex-textarea";
  textarea.rows = rows;
  textarea.placeholder = placeholder;
  textarea.value = initial == null ? "" : String(initial);
  textarea.disabled = !!disabled;
  if (binding?.key) textarea.dataset.key = binding.key;

  textarea.addEventListener("input", () => onInput?.(textarea.value, textarea));
  textarea.addEventListener("change", () => {
    const saved = binding ? binding.setVal(textarea.value) : textarea.value;
    textarea.value = saved == null ? "" : String(saved);
    onChange?.(saved, textarea);
  });

  binding?.subscribe((next) => {
    const str = next == null ? "" : String(next);
    if (textarea.value !== str) textarea.value = str;
  });

  row.appendChild(textarea);
  row.textarea = textarea;
  row.getValue = () => textarea.value;
  row.setValue = (next) => {
    textarea.value = next == null ? "" : String(next);
  };
  return row;
}

/** 创建按钮（支持 variant: default | primary | danger | ghost，size: md | sm） */
export function createButton(opts = {}) {
  const {
    label = opts.text || "",
    variant = "default",
    size = "md",
    title = "",
    disabled = false,
    className = "",
    onClick,
  } = opts;

  const btn = document.createElement("button");
  btn.type = "button";
  const classes = ["dyex-btn"];
  if (variant === "primary") classes.push("dyex-btn-primary");
  else if (variant === "danger") classes.push("dyex-btn-danger");
  else if (variant === "ghost") classes.push("dyex-btn-ghost");
  if (size === "sm") classes.push("dyex-btn-sm");
  if (className) classes.push(className);

  btn.className = classes.join(" ");
  btn.textContent = label;
  if (title) btn.title = title;
  btn.disabled = !!disabled;
  if (typeof onClick === "function") {
    btn.addEventListener("click", (e) => onClick(e, btn));
  }
  return btn;
}

/** 创建标签 Chip */
export function createChip(opts = {}) {
  const { label = opts.text || "", active = false, title = "", onClick } = opts;
  const chip = document.createElement("button");
  chip.type = "button";
  chip.className = `dyex-chip${active ? " is-active" : ""}`;
  chip.textContent = label;
  if (title) chip.title = title;
  if (typeof onClick === "function") {
    chip.addEventListener("click", (e) => onClick(e, chip));
  }
  chip.setActive = (v) => chip.classList.toggle("is-active", !!v);
  return chip;
}

/** 创建分隔线 */
export function createDivider() {
  const hr = document.createElement("hr");
  hr.className = "dyex-divider";
  return hr;
}

/** 创建辅助提示文案 */
export function createHint(text = "") {
  const p = document.createElement("p");
  p.className = "dyex-hint";
  p.textContent = text;
  return p;
}

/** 为指定模块渲染上下文绑定默认 `ctx`，便于 `ctx.ui.createSwitchRow({ label, key })` 一行声明 */
export function createBoundUi(ctx) {
  const withCtx = (opts) => (opts && !opts.ctx ? { ...opts, ctx } : opts || { ctx });
  return {
    el,
    createSection,
    createSwitchRow: (opts) => createSwitchRow(withCtx(opts)),
    createSliderRow: (opts) => createSliderRow(withCtx(opts)),
    createSelectRow: (opts) => createSelectRow(withCtx(opts)),
    createNumberRow: (opts) => createNumberRow(withCtx(opts)),
    createInputRow: (opts) => createInputRow(withCtx(opts)),
    createTextareaRow: (opts) => createTextareaRow(withCtx(opts)),
    createButton,
    createChip,
    createDivider,
    createHint,
  };
}
