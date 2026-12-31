import test from "node:test";
import assert from "node:assert/strict";
import { build as esbuild } from "esbuild";
import { createStorage, createMemoryBackend, STORAGE_KEYS, DEFAULTS } from "../src/core/storage.js";
import { createEventBus, EVENTS } from "../src/core/eventBus.js";
import { createRegistry } from "../src/core/registry.js";
import videoToolbarModule from "../src/packages/VideoToolbar/module.js";

// 内存加载真实 Panel.js 与 Panel/module.js（esbuild 解析 .css import，零临时文件）
let cachedPanelBundle = null;
async function loadPanelBundle() {
  if (cachedPanelBundle) return cachedPanelBundle;
  const [panelBuilt, moduleBuilt] = await Promise.all([
    esbuild({
      entryPoints: ["src/packages/Panel/Panel.js"],
      bundle: true,
      format: "esm",
      write: false,
      loader: { ".css": "text" },
    }),
    esbuild({
      entryPoints: ["src/packages/Panel/module.js"],
      bundle: true,
      format: "esm",
      write: false,
      loader: { ".css": "text" },
    }),
  ]);
  const toUrl = (code) =>
    `data:text/javascript;base64,${Buffer.from(code, "utf8").toString("base64")}`;
  const [panelMod, panelDefMod] = await Promise.all([
    import(toUrl(panelBuilt.outputFiles[0].text)),
    import(toUrl(moduleBuilt.outputFiles[0].text)),
  ]);
  cachedPanelBundle = {
    mountPanel: panelMod.mountPanel,
    panelModule: panelDefMod.default,
  };
  return cachedPanelBundle;
}

/** 极简但支持冒泡、stopPropagation、ShadowRoot、matches/closest/querySelector 的内存 DOM */
function createMockDom() {
  const docListeners = new Map();
  const winListeners = new Map();

  function addMapListener(map, type, fn, opts) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    const signal = typeof opts === "object" && opts ? opts.signal : null;
    if (signal?.aborted) return;
    if (!map.has(type)) map.set(type, []);
    const rec = { fn, capture };
    map.get(type).push(rec);
    if (signal && typeof signal.addEventListener === "function") {
      signal.addEventListener("abort", () => removeMapListener(map, type, fn, capture), { once: true });
    }
  }

  function removeMapListener(map, type, fn, opts) {
    const capture = typeof opts === "boolean" ? opts : !!opts?.capture;
    const list = map.get(type);
    if (!list) return;
    const idx = list.findIndex((r) => r.fn === fn && r.capture === capture);
    if (idx >= 0) list.splice(idx, 1);
  }

  function matchesSingleSelector(el, rawSel) {
    const sel = rawSel.trim();
    if (!sel || !el || el.nodeType !== 1) return false;
    // 支持复合简单选择器：如 #id.cls[attr]
    const tokens = sel.match(/(?:#[\w-]+|\.[\w-]+|\[[^\]]+\]|^[a-zA-Z][\w-]*)/g);
    if (!tokens || tokens.join("") !== sel) return false;
    for (const tok of tokens) {
      if (tok.startsWith("#")) {
        if (el.id !== tok.slice(1)) return false;
      } else if (tok.startsWith(".")) {
        if (!el.classList.contains(tok.slice(1))) return false;
      } else if (tok.startsWith("[")) {
        const inner = tok.slice(1, -1).trim();
        const eqIdx = inner.indexOf("=");
        if (eqIdx === -1) {
          if (!el.hasAttribute(inner)) return false;
        } else {
          const k = inner.slice(0, eqIdx).trim();
          const v = inner.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, "");
          if (el.getAttribute(k) !== v) return false;
        }
      } else {
        if (el.tagName !== tok.toUpperCase()) return false;
      }
    }
    return true;
  }

  function matchesSelector(el, selector) {
    if (!selector || typeof selector !== "string") return false;
    return selector.split(",").some((part) => matchesSingleSelector(el, part));
  }

  function walkElements(root, visitor) {
    const list = root?.children || [];
    for (const child of list) {
      if (!child || child.nodeType !== 1) continue;
      if (visitor(child) === true) return true;
      if (walkElements(child, visitor) === true) return true;
    }
    return false;
  }

  function querySelectorIn(root, selector) {
    let found = null;
    walkElements(root, (el) => {
      if (matchesSelector(el, selector)) {
        found = el;
        return true;
      }
      return false;
    });
    return found;
  }

  function querySelectorAllIn(root, selector) {
    const out = [];
    walkElements(root, (el) => {
      if (matchesSelector(el, selector)) out.push(el);
      return false;
    });
    return out;
  }

  let doc;

  function createElement(tag) {
    const attrs = new Map();
    const classes = new Set();
    const listeners = new Map();
    const children = [];
    const pointerCaptures = [];

    const syncClassName = () => {
      attrs.set("class", Array.from(classes).join(" "));
    };

    const classList = {
      add(...names) {
        for (const n of names) if (n) classes.add(n);
        syncClassName();
      },
      remove(...names) {
        for (const n of names) classes.delete(n);
        syncClassName();
      },
      toggle(name, force) {
        const next = force === undefined ? !classes.has(name) : !!force;
        if (next) classes.add(name);
        else classes.delete(name);
        syncClassName();
        return next;
      },
      contains(name) {
        return classes.has(name);
      },
    };

    const el = {
      nodeType: 1,
      tagName: String(tag).toUpperCase(),
      ownerDocument: doc,
      parentNode: null,
      children,
      style: {},
      dataset: {},
      classList,
      disabled: false,
      title: "",
      type: "",
      tabIndex: 0,
      textContent: "",
      innerHTML: "",
      offsetWidth: 42,
      offsetHeight: 42,
      scrollHeight: 100,
      clientHeight: 100,
      scrollTop: 0,
      shadowRoot: null,
      _pointerCaptures: pointerCaptures,
      get id() {
        return attrs.get("id") || "";
      },
      set id(val) {
        attrs.set("id", String(val ?? ""));
      },
      get className() {
        return Array.from(classes).join(" ");
      },
      set className(val) {
        classes.clear();
        for (const c of String(val ?? "").split(/\s+/).filter(Boolean)) classes.add(c);
        syncClassName();
      },
      get firstChild() {
        return children[0] || null;
      },
      get firstElementChild() {
        return children.find((c) => c?.nodeType === 1) || null;
      },
      get childElementCount() {
        return children.filter((c) => c?.nodeType === 1).length;
      },
      get isConnected() {
        let cur = this;
        while (cur) {
          if (cur === doc || cur === doc.documentElement || cur === doc.body || cur === doc.head) {
            return true;
          }
          if (cur.host) {
            cur = cur.host;
            continue;
          }
          cur = cur.parentNode;
        }
        return false;
      },
      setAttribute(k, v) {
        const key = String(k);
        const val = String(v);
        attrs.set(key, val);
        if (key === "class") this.className = val;
        if (key === "tabindex") this.tabIndex = Number(val);
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      hasAttribute(k) {
        return attrs.has(k);
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      appendChild(child) {
        if (!child) return child;
        if (child.parentNode && child.parentNode !== this) {
          child.remove?.();
        }
        if (!children.includes(child)) children.push(child);
        child.parentNode = this;
        return child;
      },
      insertBefore(child, ref) {
        if (!child) return child;
        if (child.parentNode) child.remove?.();
        const idx = ref ? children.indexOf(ref) : -1;
        if (idx >= 0) children.splice(idx, 0, child);
        else children.push(child);
        child.parentNode = this;
        return child;
      },
      append(...items) {
        for (const item of items) {
          if (item && typeof item === "object") this.appendChild(item);
        }
      },
      replaceChildren(...items) {
        for (const c of children) c.parentNode = null;
        children.length = 0;
        this.append(...items);
      },
      remove() {
        if (!this.parentNode) return;
        const pChildren = this.parentNode.children;
        const idx = pChildren.indexOf(this);
        if (idx >= 0) pChildren.splice(idx, 1);
        this.parentNode = null;
      },
      contains(node) {
        let cur = node;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentNode;
        }
        return false;
      },
      matches(sel) {
        return matchesSelector(this, sel);
      },
      closest(sel) {
        let cur = this;
        while (cur && cur.nodeType === 1) {
          if (matchesSelector(cur, sel)) return cur;
          cur = cur.parentNode;
        }
        return null;
      },
      querySelector(sel) {
        return querySelectorIn(this, sel);
      },
      querySelectorAll(sel) {
        return querySelectorAllIn(this, sel);
      },
      attachShadow({ mode } = {}) {
        const sr = {
          nodeType: 11,
          mode: mode || "open",
          host: this,
          children: [],
          appendChild(child) {
            if (!child) return child;
            if (!this.children.includes(child)) this.children.push(child);
            child.parentNode = this;
            return child;
          },
          querySelector(sel) {
            return querySelectorIn(this, sel);
          },
          querySelectorAll(sel) {
            return querySelectorAllIn(this, sel);
          },
          getElementById(id) {
            return querySelectorIn(this, `#${id}`);
          },
        };
        this.shadowRoot = sr;
        return sr;
      },
      getBoundingClientRect() {
        return { left: 1200, top: 480, right: 1242, bottom: 522, width: 42, height: 42 };
      },
      setPointerCapture(id) {
        pointerCaptures.push(id);
      },
      releasePointerCapture() {},
      addEventListener(type, fn, opts) {
        addMapListener(listeners, type, fn, opts);
      },
      removeEventListener(type, fn, opts) {
        removeMapListener(listeners, type, fn, opts);
      },
      dispatchEvent(rawEvt) {
        let stopped = false;
        let defaultPrevented = false;
        const path = [];
        let cur = this;
        while (cur) {
          path.push(cur);
          if (cur.host) {
            cur = cur.host;
          } else {
            cur = cur.parentNode;
          }
        }
        path.push(doc);

        const evt = {
          button: 0,
          pointerId: 1,
          clientX: 0,
          clientY: 0,
          bubbles: true,
          ...rawEvt,
          target: this,
          currentTarget: null,
          get defaultPrevented() {
            return defaultPrevented;
          },
          preventDefault() {
            defaultPrevented = true;
          },
          stopPropagation() {
            stopped = true;
          },
          composedPath() {
            return path;
          },
        };

        // 捕获阶段（document -> target）
        for (const rec of [...(docListeners.get(evt.type) || [])]) {
          if (rec.capture && !stopped) {
            evt.currentTarget = doc;
            rec.fn(evt);
          }
        }

        // 目标 + 冒泡阶段
        for (const node of path) {
          if (stopped) break;
          if (node === doc) {
            for (const rec of [...(docListeners.get(evt.type) || [])]) {
              if (!rec.capture && !stopped) {
                evt.currentTarget = doc;
                rec.fn(evt);
              }
            }
            break;
          }
          const nodeListeners = node._listeners?.get(evt.type) || [];
          for (const rec of [...nodeListeners]) {
            if (!rec.capture && !stopped) {
              evt.currentTarget = node;
              rec.fn(evt);
            }
          }
          if (!evt.bubbles) break;
        }
        return !defaultPrevented;
      },
      _listeners: listeners,
    };

    return el;
  }

  doc = {
    nodeType: 9,
    fullscreenElement: null,
    webkitFullscreenElement: null,
    head: null,
    body: null,
    documentElement: null,
    createElement,
    createTextNode(text) {
      return { nodeType: 3, textContent: String(text ?? ""), parentNode: null };
    },
    getElementById(id) {
      return querySelectorIn(this.documentElement, `#${id}`);
    },
    querySelector(sel) {
      return querySelectorIn(this.documentElement, sel);
    },
    querySelectorAll(sel) {
      return querySelectorAllIn(this.documentElement, sel);
    },
    addEventListener(type, fn, opts) {
      addMapListener(docListeners, type, fn, opts);
    },
    removeEventListener(type, fn, opts) {
      removeMapListener(docListeners, type, fn, opts);
    },
  };

  doc.documentElement = createElement("html");
  doc.head = createElement("head");
  doc.body = createElement("body");
  doc.documentElement.append(doc.head, doc.body);

  const win = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener(type, fn, opts) {
      addMapListener(winListeners, type, fn, opts);
    },
    removeEventListener(type, fn, opts) {
      removeMapListener(winListeners, type, fn, opts);
    },
    dispatchEvent(evt) {
      for (const rec of [...(winListeners.get(evt.type) || [])]) {
        rec.fn(evt);
      }
      return true;
    },
  };

  return { document: doc, window: win };
}

function withMockBrowserEnv(fn) {
  const { document: mockDoc, window: mockWin } = createMockDom();
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  const prevRAF = globalThis.requestAnimationFrame;
  const prevMO = globalThis.MutationObserver;

  globalThis.document = mockDoc;
  globalThis.window = mockWin;
  globalThis.requestAnimationFrame = (cb) => {
    cb();
    return 1;
  };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };

  const restore = () => {
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevWin === undefined) delete globalThis.window;
    else globalThis.window = prevWin;
    if (prevRAF === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = prevRAF;
    if (prevMO === undefined) delete globalThis.MutationObserver;
    else globalThis.MutationObserver = prevMO;
  };

  try {
    const res = fn({ document: mockDoc, window: mockWin });
    if (res && typeof res.then === "function") {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

function createMockHarness({ document, initialSettings = {}, isFullscreen = false } = {}) {
  const backend = createMemoryBackend();
  const store = createStorage({ backend });
  const bus = createEventBus();
  const appliedStyles = new Map();
  let currentFs = !!isFullscreen;
  const fsListeners = new Set();

  const player = {
    getPlayerContainer: () => document.querySelector(".douyin-player"),
    isFullscreen: () => currentFs,
    getFullscreenState: () => ({ isFullscreen: currentFs, isNative: currentFs, isSoft: false }),
    onFullscreenChange(fn, { signal } = {}) {
      fsListeners.add(fn);
      const off = () => fsListeners.delete(fn);
      signal?.addEventListener?.("abort", off, { once: true });
      return off;
    },
    setFullscreen(next) {
      currentFs = !!next;
      const st = this.getFullscreenState();
      for (const fn of Array.from(fsListeners)) fn(st);
      bus.emit(EVENTS.FULLSCREEN_CHANGE, st);
    },
  };

  const styles = {
    applyStyle(target, id, css) {
      appliedStyles.set(id, { target, css });
    },
    removeStyle(_target, id) {
      appliedStyles.delete(id);
    },
  };

  const registry = createRegistry([videoToolbarModule]);
  store.registerSettingsSchema(registry.getSettingsSchema());
  for (const [k, v] of Object.entries(initialSettings)) {
    store.setSetting(k, v);
  }

  const route = { type: "room", isRoom: true, webRid: "123456" };
  const makeCtx = (signal) => ({
    version: "0.2.2",
    signal,
    storage: store,
    eventBus: bus,
    registry,
    styles,
    player,
    router: { getCurrentRoute: () => route },
    lifecycle: { getRoomEpoch: () => 1 },
    route,
    getSettings: () => store.getSettings(),
    setSetting: (k, v) => store.setSetting(k, v),
    onSettingChange: (fn) => store.onSettingChange(fn),
    onCleanup: () => {},
    waitFor: () => Promise.resolve(null),
    setInterval: () => null,
    setTimeout: () => null,
  });

  // 构造模拟播放器与右下角控制栏
  const playerEl = document.createElement("div");
  playerEl.className = "douyin-player";
  const rightBar = document.createElement("div");
  rightBar.className = "douyin-player-controls-right";
  playerEl.appendChild(rightBar);
  document.body.appendChild(playerEl);

  return { backend, store, bus, registry, styles, appliedStyles, player, makeCtx, rightBar };
}

test("ballHidden 配置契约：默认 false、布尔归一化、持久化与重置恢复", async () => {
  const { panelModule } = await loadPanelBundle();
  assert.equal(DEFAULTS.ballHidden, false);
  assert.equal(panelModule.settings.ballHidden.type, "boolean");
  assert.equal(panelModule.settings.ballHidden.default, false);

  const backend = createMemoryBackend();
  const s1 = createStorage({ backend });
  assert.equal(s1.getSettings().ballHidden, false);

  s1.setSetting("ballHidden", 1);
  assert.equal(s1.getSettings().ballHidden, true);

  // 新实例（模拟刷新页面）保持隐藏状态
  const s2 = createStorage({ backend });
  assert.equal(s2.getSettings().ballHidden, true);

  // 重置配置后恢复默认显示
  s2.resetAllConfig();
  assert.equal(s2.getSettings().ballHidden, false);
  s1.destroy();
  s2.destroy();
});

test("悬浮球右上角关闭按钮：点击隐藏不触发拖拽或打开面板，样式与键盘事件正确隔离", async () => {
  const { mountPanel } = await loadPanelBundle();

  await withMockBrowserEnv(({ document }) => {
    const h = createMockHarness({ document });
    const ac = new AbortController();
    const ctrl = mountPanel(h.makeCtx(ac.signal));

    const ball = ctrl.shadowRoot.getElementById("dyex-ball");
    const ballCloseBtn = ctrl.shadowRoot.getElementById("dyex-ball-close");
    assert.ok(ball, "应渲染 #dyex-ball");
    assert.ok(ballCloseBtn, "应在悬浮球内渲染 #dyex-ball-close 关闭按钮");
    assert.equal(ball.contains(ballCloseBtn), true);
    assert.equal(ball.classList.contains("is-hidden"), false);

    // 验证 Shadow CSS 正确限定 logo SVG 选择器并处理隐藏/拖拽状态
    const css = h.appliedStyles.get("dyex-panel-style")?.css || "";
    assert.match(css, /#dyex-ball > svg/);
    assert.match(css, /\.dyex-ball-close/);
    assert.match(css, /#dyex-ball\.is-hidden \.dyex-ball-close/);

    // 在关闭按钮上按 Enter / Space 不应冒泡触发 ball 的面板开关
    ballCloseBtn.dispatchEvent({ type: "keydown", key: "Enter" });
    assert.equal(ctrl.isOpen(), false);
    ballCloseBtn.dispatchEvent({ type: "keydown", key: " " });
    assert.equal(ctrl.isOpen(), false);

    // 点击关闭按钮（pointerdown + click）：不得开启拖拽捕获、不得打开面板、应持久化隐藏悬浮球
    ballCloseBtn.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 9, clientX: 1235, clientY: 485 });
    assert.equal(ball._pointerCaptures.length, 0, "点击关闭按钮不得触发悬浮球拖拽 pointer capture");

    ballCloseBtn.dispatchEvent({ type: "click" });
    assert.equal(ctrl.isOpen(), false, "点击关闭按钮不得顺带打开设置面板");
    assert.equal(h.store.getSettings().ballHidden, true);
    assert.equal(h.store.getSettings().ballPos, null, "点击关闭按钮不得改动 ballPos");
    assert.equal(ball.classList.contains("is-hidden"), true);
    assert.equal(ball.getAttribute("aria-hidden"), "true");
    assert.equal(ball.getAttribute("tabindex"), "-1");
    assert.equal(ballCloseBtn.tabIndex, -1);

    // 应弹出引导 Toast
    const toastStack = ctrl.shadowRoot.getElementById("dyex-toast-stack");
    assert.ok(toastStack.children.length >= 1);
    assert.match(toastStack.children[0].textContent, /底栏 DouyinEX 图标/);

    ctrl.dispose();
    ac.abort();
    h.store.destroy();
  });
});

test("悬浮球隐藏后：切房、进退全屏、开面板、刷新重挂载均保持隐藏；仅点击底栏 DouyinEX 按钮才恢复显示", async () => {
  const { mountPanel } = await loadPanelBundle();

  await withMockBrowserEnv(({ document }) => {
    const h = createMockHarness({ document });
    const ac = new AbortController();
    let ctrl = mountPanel(h.makeCtx(ac.signal));
    const toolbarCleanup = videoToolbarModule.mount(h.makeCtx(ac.signal));

    const getBall = () => ctrl.shadowRoot.getElementById("dyex-ball");
    const getBallClose = () => ctrl.shadowRoot.getElementById("dyex-ball-close");
    const toolbarWrap = document.getElementById("dyex-toolbar-btn");
    const toolbarIconBtn = toolbarWrap.querySelector(".dyex-tb-icon-btn");
    const openPanelBtn = toolbarWrap.querySelector(".dyex-tb-panel-btn");

    assert.ok(toolbarWrap && toolbarIconBtn && openPanelBtn);
    assert.equal(getBall().classList.contains("is-hidden"), false);
    assert.equal(toolbarIconBtn.title, "DouyinEX 快捷菜单");

    // 1. 点击悬浮球右上角关闭按钮 -> 悬浮球消失
    getBallClose().dispatchEvent({ type: "click" });
    assert.equal(getBall().classList.contains("is-hidden"), true);
    assert.equal(h.store.getSettings().ballHidden, true);
    assert.match(toolbarIconBtn.title, /点击重新显示悬浮球/);

    // 2. 悬停底栏 DouyinEX 按钮仅展开快捷菜单，不得让悬浮球出现
    toolbarWrap.dispatchEvent({ type: "mouseenter", bubbles: false });
    assert.equal(toolbarWrap.classList.contains("is-open"), true);
    assert.equal(getBall().classList.contains("is-hidden"), true);
    assert.equal(h.store.getSettings().ballHidden, true);

    // 3. 点击快捷菜单里的「打开完整设置面板」，打开面板但不得让悬浮球出现
    openPanelBtn.dispatchEvent({ type: "click" });
    assert.equal(ctrl.isOpen(), true);
    assert.equal(getBall().classList.contains("is-hidden"), true);
    ctrl.close();

    // 4. SPA 切房与全屏进出后，悬浮球依然保持隐藏
    h.bus.emit(EVENTS.ROUTE_CHANGE, { route: { type: "room", isRoom: true, webRid: "999999" }, roomEpoch: 2 });
    assert.equal(getBall().classList.contains("is-hidden"), true);
    h.player.setFullscreen(true);
    h.player.setFullscreen(false);
    assert.equal(getBall().classList.contains("is-hidden"), true);

    // 5. 模拟刷新页面重挂载 Panel，悬浮球仍保持隐藏
    ctrl.dispose();
    ctrl = mountPanel(h.makeCtx(ac.signal));
    assert.equal(getBall().classList.contains("is-hidden"), true);
    assert.equal(ctrl.isBallHidden(), true);

    // 6. 点击底栏 DouyinEX 图标 -> 悬浮球重新出现，快捷菜单自动收起，tooltip 复位
    toolbarWrap.dispatchEvent({ type: "mouseenter", bubbles: false });
    toolbarIconBtn.dispatchEvent({ type: "click" });
    assert.equal(h.store.getSettings().ballHidden, false);
    assert.equal(ctrl.isBallHidden(), false);
    assert.equal(getBall().classList.contains("is-hidden"), false);
    assert.equal(getBall().getAttribute("aria-hidden"), "false");
    assert.equal(getBall().getAttribute("tabindex"), "0");
    assert.equal(getBallClose().tabIndex, 0);
    assert.equal(toolbarWrap.classList.contains("is-open"), false, "恢复悬浮球时应收起悬停菜单避免滞留");
    assert.equal(toolbarIconBtn.title, "DouyinEX 快捷菜单");

    // 7. 悬浮球已显示时，再次点击底栏 DouyinEX 图标保留原有的点击钉住快捷菜单行为
    toolbarIconBtn.dispatchEvent({ type: "click" });
    assert.equal(toolbarWrap.classList.contains("is-open"), true);

    toolbarCleanup?.();
    ctrl.dispose();
    ac.abort();
    h.store.destroy();
  });
});

test("全屏下点击底栏 DouyinEX 按钮：解除隐藏并在退出全屏后显示悬浮球；多标签页同步生效", async () => {
  const { mountPanel } = await loadPanelBundle();

  await withMockBrowserEnv(({ document }) => {
    const h = createMockHarness({ document, initialSettings: { ballHidden: true } });
    const ac = new AbortController();
    const ctrl = mountPanel(h.makeCtx(ac.signal));
    const toolbarCleanup = videoToolbarModule.mount(h.makeCtx(ac.signal));

    const ball = ctrl.shadowRoot.getElementById("dyex-ball");
    const toolbarIconBtn = document.getElementById("dyex-toolbar-btn").querySelector(".dyex-tb-icon-btn");

    // 全屏下点击底栏 DouyinEX 按钮
    h.player.setFullscreen(true);
    assert.equal(ball.classList.contains("is-hidden"), true);
    toolbarIconBtn.dispatchEvent({ type: "click" });

    assert.equal(h.store.getSettings().ballHidden, false);
    // 全屏期间遵循既有全屏自动隐藏规则
    assert.equal(ball.classList.contains("is-hidden"), true);
    const toastStack = ctrl.shadowRoot.getElementById("dyex-toast-stack");
    assert.ok(toastStack.children.some((n) => /退出全屏后显示/.test(n.textContent)));

    // 退出全屏后悬浮球自动显示
    h.player.setFullscreen(false);
    assert.equal(ball.classList.contains("is-hidden"), false);

    // 跨标签页同步隐藏与恢复
    h.backend.simulateRemoteChange(STORAGE_KEYS.SETTINGS, {
      schemaVersion: 2,
      ballHidden: true,
    });
    assert.equal(ball.classList.contains("is-hidden"), true);

    h.backend.simulateRemoteChange(STORAGE_KEYS.SETTINGS, {
      schemaVersion: 2,
      ballHidden: false,
    });
    assert.equal(ball.classList.contains("is-hidden"), false);

    toolbarCleanup?.();
    ctrl.dispose();
    ac.abort();
    h.store.destroy();
  });
});

test("底栏图标被关闭时隐藏悬浮球：提示按 Alt+P 打开设置恢复", async () => {
  const { mountPanel } = await loadPanelBundle();

  await withMockBrowserEnv(({ document }) => {
    const h = createMockHarness({ document, initialSettings: { showVideoToolbar: false } });
    const ac = new AbortController();
    const ctrl = mountPanel(h.makeCtx(ac.signal));

    const ballCloseBtn = ctrl.shadowRoot.getElementById("dyex-ball-close");
    ballCloseBtn.dispatchEvent({ type: "click" });

    const toastStack = ctrl.shadowRoot.getElementById("dyex-toast-stack");
    assert.ok(toastStack.children.some((n) => /Alt\+P/.test(n.textContent)));

    ctrl.dispose();
    ac.abort();
    h.store.destroy();
  });
});

test("拖拽在 window 上释放或失去指针捕获时正确退出 is-dragging，不残留隐藏关闭按钮", async () => {
  const { mountPanel } = await loadPanelBundle();

  await withMockBrowserEnv(({ document, window }) => {
    const h = createMockHarness({ document });
    const ac = new AbortController();
    const ctrl = mountPanel(h.makeCtx(ac.signal));

    const ball = ctrl.shadowRoot.getElementById("dyex-ball");

    // 1. 按下并拖动后仅在 window 收到 pointerup（模拟光标移出元素/丢失捕获）
    ball.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 3, clientX: 1210, clientY: 500 });
    window.dispatchEvent({ type: "pointermove", pointerId: 3, pointerType: "mouse", buttons: 1, clientX: 1180, clientY: 460 });
    assert.equal(ball.classList.contains("is-dragging"), true);

    window.dispatchEvent({ type: "pointerup", pointerId: 3, pointerType: "mouse", buttons: 0, clientX: 1180, clientY: 460 });
    assert.equal(ball.classList.contains("is-dragging"), false);
    assert.ok(h.store.getSettings().ballPos, "应保存拖拽后的位置");

    // 2. 拖动中窗口失焦（blur）也必须清除 is-dragging
    ball.dispatchEvent({ type: "pointerdown", button: 0, pointerId: 4, clientX: 1180, clientY: 460 });
    window.dispatchEvent({ type: "pointermove", pointerId: 4, pointerType: "mouse", buttons: 1, clientX: 1140, clientY: 420 });
    assert.equal(ball.classList.contains("is-dragging"), true);

    window.dispatchEvent({ type: "blur" });
    assert.equal(ball.classList.contains("is-dragging"), false);

    ctrl.dispose();
    ac.abort();
    h.store.destroy();
  });
});

test("v0.2.3 回归：mountPanel 不急切向 document.head 注入 #dyex-toast-compat，且 livePersist 滑块 150ms 防抖并在 change/cleanup 立即落盘", async () => {
  const { mountPanel } = await loadPanelBundle();
  const { createSliderRow } = await import("../src/packages/Panel/ui.js");

  await withMockBrowserEnv(({ document }) => {
    const h = createMockHarness({ document });
    const ac = new AbortController();
    const ctrl = mountPanel(h.makeCtx(ac.signal));

    // 无 #dyex-toast 时绝不急切向 document.head 注入兼容样式
    assert.equal(h.appliedStyles.has("dyex-toast-compat"), false);
    assert.equal(h.appliedStyles.has("dyex-panel-style"), true);

    // 验证 livePersist 滑块 150ms 防抖与 change / cleanup 落盘
    const writes = [];
    const timers = [];
    const cleanups = [];
    let nextTimerId = 1;
    const sliderCtx = {
      getSettings: () => ({ audioGainPct: 100 }),
      setSetting: (k, v) => {
        writes.push([k, v]);
        return v;
      },
      onSettingChange: () => () => {},
      onCleanup: (fn) => cleanups.push(fn),
      setTimeout: (fn, ms) => {
        const id = nextTimerId++;
        timers.push({ id, fn, ms, cleared: false });
        return id;
      },
      clearTimeout: (id) => {
        const t = timers.find((x) => x.id === id);
        if (t) t.cleared = true;
      },
    };

    const row = createSliderRow({
      ctx: sliderCtx,
      key: "audioGainPct",
      min: 100,
      max: 400,
      step: 5,
      livePersist: true,
    });

    // 连续拖动 3 次 input：不立即写入，前两次定时器被取消，仅保留最后一次 150ms 定时
    row.input.value = "150";
    row.input.dispatchEvent({ type: "input" });
    row.input.value = "200";
    row.input.dispatchEvent({ type: "input" });
    row.input.value = "250";
    row.input.dispatchEvent({ type: "input" });
    assert.equal(writes.length, 0);
    assert.equal(timers.length, 3);
    assert.equal(timers[0].cleared, true);
    assert.equal(timers[1].cleared, true);
    assert.equal(timers[2].cleared, false);
    assert.equal(timers[2].ms, 150);

    // 150ms 触发一次落盘
    timers[2].fn();
    assert.deepEqual(writes, [["audioGainPct", 250]]);

    // 拖动后未满 150ms 直接松手触发 change：取消待定定时器并立即落盘一次
    row.input.value = "300";
    row.input.dispatchEvent({ type: "input" });
    row.input.dispatchEvent({ type: "change" });
    assert.equal(timers[3].cleared, true);
    assert.deepEqual(writes, [
      ["audioGainPct", 250],
      ["audioGainPct", 300],
    ]);

    // 拖动中关闭面板触发 cleanup：立即 flush 待定值
    row.input.value = "350";
    row.input.dispatchEvent({ type: "input" });
    cleanups.forEach((fn) => fn());
    assert.deepEqual(writes, [
      ["audioGainPct", 250],
      ["audioGainPct", 300],
      ["audioGainPct", 350],
    ]);

    ctrl.dispose();
    ac.abort();
    h.store.destroy();
  });
});
