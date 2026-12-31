import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as nodeModule from "node:module";
import {
  FAV_MAX,
  normalizeFavorites,
  hasFavorite,
  addFavorite,
  removeFavorite,
  filterFavorites,
} from "../src/lib/favorites.js";
import { createStorage, createMemoryBackend, STORAGE_KEYS } from "../src/core/storage.js";
import { fillChat, setEditorText } from "../src/packages/Chat/send.js";

if (typeof nodeModule.registerHooks === "function") {
  nodeModule.registerHooks({
    load(url, context, nextLoad) {
      if (url.endsWith(".css")) {
        return { format: "module", shortCircuit: true, source: 'export default "";' };
      }
      return nextLoad(url, context);
    },
  });
}

test("normalizeFavorites 清洗非字符串、空串与重复项并保留首次顺序", () => {
  assert.deepEqual(normalizeFavorites(null), []);
  assert.deepEqual(normalizeFavorites("x"), []);
  assert.deepEqual(normalizeFavorites(["a", "", "   ", 1, null, "a", " b ", "c"]), ["a", "b", "c"]);
});

test("normalizeFavorites 截断到上限", () => {
  const many = Array.from({ length: FAV_MAX + 10 }, (_, i) => `t${i}`);
  const out = normalizeFavorites(many);
  assert.equal(out.length, FAV_MAX);
  assert.equal(out[FAV_MAX - 1], `t${FAV_MAX - 1}`);
});

test("addFavorite 新条目置顶、已存在的保持原位且不修改入参", () => {
  const base = ["b", "a"];
  assert.deepEqual(addFavorite(base, "c"), ["c", "b", "a"]);
  assert.deepEqual(addFavorite(base, " a "), ["b", "a"]);
  assert.deepEqual(addFavorite(base, "   "), ["b", "a"]);
  assert.deepEqual(addFavorite(base, null), ["b", "a"]);
  assert.deepEqual(base, ["b", "a"]);
});

test("addFavorite 超出上限时丢弃最旧的", () => {
  const full = Array.from({ length: FAV_MAX }, (_, i) => `t${i}`);
  const out = addFavorite(full, "new");
  assert.equal(out.length, FAV_MAX);
  assert.equal(out[0], "new");
  assert.equal(out.includes(`t${FAV_MAX - 1}`), false);
});

test("hasFavorite 与 removeFavorite 按清洗后的文本匹配", () => {
  const list = [" b ", "a"];
  assert.equal(hasFavorite(list, "b"), true);
  assert.equal(hasFavorite(list, " c "), false);
  assert.deepEqual(removeFavorite(list, " b "), ["a"]);
  assert.deepEqual(removeFavorite(list, "zzz"), ["b", "a"]);
});

test("filterFavorites 关键词大小写不敏感，空关键词返回全部", () => {
  const list = ["Hello World", "弹幕", "hello 抖音"];
  assert.deepEqual(filterFavorites(list, "HELLO"), ["Hello World", "hello 抖音"]);
  assert.deepEqual(filterFavorites(list, "弹幕"), ["弹幕"]);
  assert.deepEqual(filterFavorites(list, "  "), list);
  assert.deepEqual(filterFavorites(list, "zzz"), []);
  assert.deepEqual(filterFavorites(list, null), list);
});

test("F043：分片存储 dyex:favorites 读写与跨标签页同步", () => {
  const backend = createMemoryBackend();
  const store = createStorage({ backend });
  const events = [];
  const off = store.onShardChange(STORAGE_KEYS.FAVORITES, (val, meta) => {
    events.push({ val, remote: meta.remote });
  });

  const next = addFavorite(store.getShard(STORAGE_KEYS.FAVORITES), "  主播666  ");
  store.setShard(STORAGE_KEYS.FAVORITES, next);
  assert.deepEqual(store.getShard(STORAGE_KEYS.FAVORITES), ["主播666"]);
  assert.equal(events.length, 1);
  assert.equal(events[0].remote, false);

  // 模拟其他标签页写入新收藏
  backend.simulateRemoteChange(STORAGE_KEYS.FAVORITES, ["来自另一标签", "主播666", ""]);
  assert.equal(events.length, 2);
  assert.equal(events[1].remote, true);
  assert.deepEqual(events[1].val, ["来自另一标签", "主播666"]);

  off();
});

/* ==================== 缺陷 #6 回归：零 window.confirm + 两步内联确认 + Shadow DOM 连续 fillChat ==================== */

function createMiniElement(tagName, ownerDocument) {
  const listeners = new Map();
  const attrs = new Map();
  const el = {
    tagName: String(tagName).toUpperCase(),
    ownerDocument,
    className: "",
    type: "",
    value: "",
    placeholder: "",
    title: "",
    textContent: "",
    disabled: false,
    style: {},
    dataset: {},
    children: [],
    append(...nodes) {
      for (const n of nodes) this.children.push(n);
    },
    replaceChildren(...nodes) {
      this.children = [...nodes];
    },
    setAttribute(k, v) {
      attrs.set(k, String(v));
    },
    getAttribute(k) {
      return attrs.has(k) ? attrs.get(k) : null;
    },
    removeAttribute(k) {
      attrs.delete(k);
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    click() {
      if (this.disabled) return;
      for (const fn of listeners.get("click") || []) fn({ target: this, currentTarget: this });
    },
  };
  return el;
}

function findButtons(root, predicate) {
  const out = [];
  const walk = (node) => {
    if (!node) return;
    if (node.tagName === "BUTTON" && predicate(node)) out.push(node);
    for (const child of node.children || []) walk(child);
  };
  walk(root);
  return out;
}

test("缺陷 #6：Chat/module.js 零阻塞式 confirm() 调用，清空收藏采用两步内联确认并支持 3s 自动复原与卸载清理", async () => {
  const moduleSource = readFileSync(new URL("../src/packages/Chat/module.js", import.meta.url), "utf8");
  assert.doesNotMatch(moduleSource, /\bconfirm\s*\(/, "src/packages/Chat/module.js 不得残留任何 confirm() 调用");

  const { default: chatModules } = await import("../src/packages/Chat/module.js");
  const favMod = chatModules.find((m) => m.id === "chat-favorites");
  assert.ok(favMod?.panel?.render);

  const backend = createMemoryBackend();
  const store = createStorage({ backend });
  store.setShard(STORAGE_KEYS.FAVORITES, ["收藏一", "收藏二"]);

  const fakeDoc = {
    createElement(tag) {
      return createMiniElement(tag, fakeDoc);
    },
  };
  const container = createMiniElement("div", fakeDoc);

  let nextTimerId = 1;
  const timers = new Map();
  const cancelledTimers = [];
  const toasts = [];
  const cleanups = [];

  const ctx = {
    storage: store,
    eventBus: {
      listenerCount: (ev) => (ev === "ui:toast" ? 1 : 0),
      emit: (ev, payload) => {
        if (ev === "ui:toast") toasts.push(payload);
      },
    },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      cancelledTimers.push(id);
      timers.delete(id);
    },
    onCleanup: (fn) => cleanups.push(fn),
  };

  // 若代码误调用全局 confirm，则直接失败
  const prevConfirm = globalThis.confirm;
  globalThis.confirm = () => {
    throw new Error("严禁调用阻塞式 confirm()");
  };

  try {
    const cleanup = favMod.panel.render(container, ctx);
    const [clearBtn] = findButtons(container, (b) => b.textContent === "清空收藏");
    assert.ok(clearBtn, "应渲染「清空收藏」按钮");
    assert.equal(clearBtn.disabled, false);

    // 1. 首次点击：仅进入确认态（3s 定时），不清空收藏
    clearBtn.click();
    assert.equal(clearBtn.textContent, "确认清空？");
    assert.equal(clearBtn.getAttribute("data-armed"), "1");
    assert.deepEqual(store.getShard(STORAGE_KEYS.FAVORITES), ["收藏一", "收藏二"]);
    assert.equal(timers.size, 1);
    const [[firstTimerId, firstTimer]] = Array.from(timers.entries());
    assert.equal(firstTimer.ms, 3000);

    // 2. 3 秒超时未点第二次：自动复位回「清空收藏」，数据完好
    timers.delete(firstTimerId);
    firstTimer.fn();
    assert.equal(clearBtn.textContent, "清空收藏");
    assert.equal(clearBtn.getAttribute("data-armed"), null);
    assert.deepEqual(store.getShard(STORAGE_KEYS.FAVORITES), ["收藏一", "收藏二"]);

    // 3. 再次首次点击进入确认态，面板卸载时必须干净 disarm 并取消定时器
    clearBtn.click();
    assert.equal(clearBtn.textContent, "确认清空？");
    assert.equal(timers.size, 1);
    const [armedTimerId] = Array.from(timers.keys());
    cleanup();
    assert.equal(clearBtn.textContent, "清空收藏");
    assert.equal(clearBtn.getAttribute("data-armed"), null);
    assert.equal(timers.size, 0);
    assert.ok(cancelledTimers.includes(armedTimerId));
    assert.deepEqual(store.getShard(STORAGE_KEYS.FAVORITES), ["收藏一", "收藏二"]);

    // 4. 重新渲染后连续两次点击：第二次正式清空收藏并禁用按钮
    const container2 = createMiniElement("div", fakeDoc);
    const cleanup2 = favMod.panel.render(container2, ctx);
    const [clearBtn2] = findButtons(container2, (b) => b.textContent === "清空收藏");
    clearBtn2.click();
    assert.equal(clearBtn2.textContent, "确认清空？");
    clearBtn2.click();
    assert.deepEqual(store.getShard(STORAGE_KEYS.FAVORITES), []);
    assert.equal(clearBtn2.textContent, "清空收藏");
    assert.equal(clearBtn2.disabled, true);
    assert.ok(toasts.some((t) => t.message === "已清空收藏"));
    cleanup2();
  } finally {
    if (prevConfirm === undefined) delete globalThis.confirm;
    else globalThis.confirm = prevConfirm;
  }
});

/** 构造可模拟 Open Shadow DOM 焦点与 Range/Selection + execCommand 的轻量化 Light DOM 编辑器环境 */
function createShadowEditorHarness({
  failInitialFocusCount = 0,
  supportRange = true,
  execCommandMode = "normal", // "normal" | "unavailable" | "returnsFalse" | "rangeInsertFailsThenSelectAllWorks"
} = {}) {
  const logs = {
    shadowInnerBlurs: 0,
    shadowHostBlurs: 0,
    editorFocusCalls: 0,
    rangeSelectAllCalls: 0,
    execCommands: [],
    dispatchedEvents: [],
  };

  const shadowInnerBtn = {
    blur() {
      logs.shadowInnerBlurs += 1;
      shadowHost.shadowRoot.activeElement = null;
    },
  };
  const shadowHost = {
    id: "dyex-panel-host",
    shadowRoot: { activeElement: shadowInnerBtn },
    blur() {
      logs.shadowHostBlurs += 1;
      if (doc.activeElement === shadowHost) doc.activeElement = null;
    },
  };

  let remainingFocusFails = failInitialFocusCount;
  let selectionTarget = null;
  let selectionCollapsed = true;

  const editor = {
    isConnected: true,
    textContent: "",
    get innerText() {
      return this.textContent;
    },
    getAttribute(name) {
      return name === "contenteditable" ? "true" : null;
    },
    matches(sel) {
      return sel === '[contenteditable="true"]';
    },
    getClientRects() {
      return [{ width: 200, height: 32 }];
    },
    contains(node) {
      return node === editor;
    },
    focus() {
      logs.editorFocusCalls += 1;
      if (remainingFocusFails > 0) {
        remainingFocusFails -= 1;
        return;
      }
      doc.activeElement = editor;
    },
    dispatchEvent(evt) {
      logs.dispatchedEvents.push({
        type: evt.type,
        inputType: evt.inputType || null,
        data: evt.data ?? null,
      });
      return true;
    },
  };

  const selection = {
    rangeCount: 0,
    anchorNode: null,
    removeAllRanges() {
      this.rangeCount = 0;
      this.anchorNode = null;
      selectionTarget = null;
      selectionCollapsed = true;
    },
    addRange(range) {
      this.rangeCount = 1;
      this.anchorNode = range.node;
      selectionTarget = range.node;
      selectionCollapsed = range.collapsed;
    },
  };

  let usedExplicitSelectAll = false;

  const doc = {
    activeElement: shadowHost,
    defaultView: {
      InputEvent: class FakeInputEvent {
        constructor(type, init = {}) {
          this.type = type;
          this.bubbles = !!init.bubbles;
          this.cancelable = !!init.cancelable;
          this.composed = !!init.composed;
          this.inputType = init.inputType || "";
          this.data = init.data ?? null;
        }
      },
      Event: class FakeEvent {
        constructor(type, init = {}) {
          this.type = type;
          this.bubbles = !!init.bubbles;
        }
      },
    },
    querySelector(sel) {
      if (sel.includes("editor-kit-container") || sel.includes('[contenteditable="true"]')) {
        return editor;
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
    getSelection() {
      return supportRange ? selection : null;
    },
    createRange: supportRange
      ? () => {
          const range = {
            node: null,
            collapsed: false,
            selectNodeContents(node) {
              this.node = node;
              this.collapsed = false;
              logs.rangeSelectAllCalls += 1;
            },
            collapse(toStart) {
              this.collapsed = true;
              this.toStart = toStart;
            },
          };
          return range;
        }
      : undefined,
  };

  if (execCommandMode !== "unavailable") {
    doc.execCommand = (cmd, _ui, val) => {
      logs.execCommands.push({ cmd, val });
      if (execCommandMode === "returnsFalse") return false;
      if (doc.activeElement !== editor) return false;
      if (cmd === "selectAll") {
        usedExplicitSelectAll = true;
        selectionTarget = editor;
        selectionCollapsed = false;
        selection.rangeCount = 1;
        selection.anchorNode = editor;
        return true;
      }
      if (cmd === "delete") {
        if (selectionTarget === editor && !selectionCollapsed) {
          editor.textContent = "";
        }
        return true;
      }
      if (cmd === "insertText") {
        if (execCommandMode === "rangeInsertFailsThenSelectAllWorks" && !usedExplicitSelectAll) {
          // 模拟首次 Range 替换发生拼接残留，验证二次 selectAll + delete + insertText 重试生效
          editor.textContent = `${editor.textContent}${val}`;
          return true;
        }
        if (selectionTarget === editor && !selectionCollapsed) {
          editor.textContent = String(val ?? "");
        } else {
          editor.textContent = `${editor.textContent}${String(val ?? "")}`;
        }
        usedExplicitSelectAll = false;
        return true;
      }
      return false;
    };
  }

  editor.ownerDocument = doc;

  return {
    doc,
    editor,
    shadowHost,
    shadowInnerBtn,
    logs,
    refocusShadowPanel() {
      shadowHost.shadowRoot.activeElement = shadowInnerBtn;
      doc.activeElement = shadowHost;
    },
  };
}

test("缺陷 #6：从 Open Shadow DOM (#dyex-panel-host) 连续调用 fillChat 可靠迁出焦点并干净替换内容", async () => {
  const h = createShadowEditorHarness();

  // 第 1 次点击收藏项：此时 document.activeElement 停留在 #dyex-panel-host
  const ok1 = await fillChat("第一条收藏", { doc: h.doc });
  assert.equal(ok1, true);
  assert.equal(h.doc.activeElement, h.editor);
  assert.equal(h.editor.textContent, "第一条收藏");
  assert.ok(h.logs.shadowInnerBlurs >= 1, "应先 blur Shadow DOM 内聚焦节点");
  assert.ok(h.logs.shadowHostBlurs >= 1, "应先 blur Shadow DOM 宿主 #dyex-panel-host");
  assert.ok(h.logs.rangeSelectAllCalls >= 1, "应优先使用 Range/Selection 选中编辑器内容");

  // 第 2 次点击另一条收藏项：焦点再次切回 Shadow DOM，且编辑器内已有旧文案
  h.refocusShadowPanel();
  const ok2 = await fillChat("第二条收藏", { doc: h.doc });
  assert.equal(ok2, true);
  assert.equal(h.doc.activeElement, h.editor);
  assert.equal(h.editor.textContent, "第二条收藏");

  // 第 3 次连续点击（含尾部空格的 @提及 文本）：不应残留旧文案或误判失败
  h.refocusShadowPanel();
  const ok3 = await fillChat("@主播666 ", { doc: h.doc });
  assert.equal(ok3, true);
  assert.equal(h.editor.textContent, "@主播666 ");

  // 清空操作同样可靠
  h.refocusShadowPanel();
  const cleared = await fillChat("", { doc: h.doc });
  assert.equal(cleared, true);
  assert.equal(h.editor.textContent, "");
});

test("缺陷 #6：fillChat 在 Shadow DOM 焦点延迟一个微任务才落定时自动重试成功", async () => {
  // 首次同步 focusEditor 的 2 次 focus 尝试均未立即迁回焦点，微任务重试时落定
  const h = createShadowEditorHarness({ failInitialFocusCount: 2 });
  const ok = await fillChat("微任务重试成功", { doc: h.doc });
  assert.equal(ok, true);
  assert.equal(h.editor.textContent, "微任务重试成功");
  assert.ok(h.logs.editorFocusCalls >= 3);
});

test("缺陷 #6：fillChat 支持 selectAll 回退、覆写残留自动重试与 InputEvent 兜底", async () => {
  // 1. 无 Range/Selection 时回退 execCommand("selectAll") + insertText
  const hNoRange = createShadowEditorHarness({ supportRange: false });
  hNoRange.editor.textContent = "旧草稿";
  const okNoRange = await fillChat("回退selectAll", { doc: hNoRange.doc });
  assert.equal(okNoRange, true);
  assert.equal(hNoRange.editor.textContent, "回退selectAll");
  assert.ok(hNoRange.logs.execCommands.some((c) => c.cmd === "selectAll"));

  // 2. 首次 Range insertText 发生拼接残留时自动走 selectAll + delete + insertText 重试
  const hRetry = createShadowEditorHarness({
    execCommandMode: "rangeInsertFailsThenSelectAllWorks",
  });
  hRetry.editor.textContent = "残留旧词";
  const okRetry = await fillChat("干净新词", { doc: hRetry.doc });
  assert.equal(okRetry, true);
  assert.equal(hRetry.editor.textContent, "干净新词");

  // 3. execCommand 不可用或返回 false 时派发 InputEvent(beforeinput/input) 兜底更新
  const hFallback = createShadowEditorHarness({ execCommandMode: "returnsFalse" });
  hFallback.editor.textContent = "旧文本";
  const okFallback = await fillChat("兜底写入", { doc: hFallback.doc });
  assert.equal(okFallback, true);
  assert.equal(hFallback.editor.textContent, "兜底写入");
  assert.ok(hFallback.logs.dispatchedEvents.some((e) => e.type === "beforeinput" && e.data === "兜底写入"));
  assert.ok(hFallback.logs.dispatchedEvents.some((e) => e.type === "input" && e.data === "兜底写入"));

  // 4. 编辑器彻底无法获取焦点时返回 false，绝不在错误焦点上调用 execCommand
  const hUnfocusable = createShadowEditorHarness({ failInitialFocusCount: 99 });
  const okFail = setEditorText(hUnfocusable.editor, "不应写入");
  assert.equal(okFail, false);
  assert.equal(hUnfocusable.editor.textContent, "");
  assert.equal(hUnfocusable.logs.execCommands.length, 0);
});

test("Round 7 R-05b 回归：ByteDance EditorKit 连续 fillChat 严禁 Range/textContent 假成功，且未清空前不拼接 insertText", async () => {
  const ROW2 = "⚠️哦美检测到你在串猎鹰，已为你自动发放志愿，第一志愿:team spir";
  const ROW3 = "来个能画对世界地图，犯错了会主动承认的不会被零封的一线队";

  function makeEditorKitHarness({
    deleteSucceedsOnAttempt = 1,
    insertMode = "normal", // "normal" | "spliceAt19"
  } = {}) {
    let modelText = "";
    let domText = "";
    let caret = 0;
    let selectedAll = false;
    let deleteAttempts = 0;
    const logs = {
      rangeCalls: 0,
      pasteEvents: 0,
      domTextWrites: 0,
      execCommands: [],
    };
    const shadowHost = { id: "dyex-panel-host", blur() {} };

    const editor = {
      isConnected: true,
      classList: { contains: (c) => c === "editor-kit-container" },
      get innerText() {
        return modelText;
      },
      get textContent() {
        return domText;
      },
      set textContent(v) {
        logs.domTextWrites += 1;
        domText = String(v ?? "");
      },
      getAttribute: (k) => (k === "contenteditable" ? "true" : null),
      matches: (s) => s.includes("editor-kit-container") || s.includes("contenteditable"),
      getClientRects: () => [{ width: 260, height: 40 }],
      contains: (n) => n === editor,
      querySelector: (s) => (s.includes(".ace-line") ? { className: "ace-line" } : null),
      querySelectorAll: (s) => (s.includes(".ace-line") ? [{ className: "ace-line" }] : []),
      focus() {
        doc.activeElement = editor;
      },
      dispatchEvent(evt) {
        if (evt.type === "paste") logs.pasteEvents += 1;
        return true;
      },
    };

    const doc = {
      activeElement: shadowHost,
      querySelector(sel) {
        if (sel.includes("editor-kit-container") || sel.includes("contenteditable")) return editor;
        return null;
      },
      querySelectorAll: () => [],
      getSelection: () => ({
        rangeCount: 1,
        anchorNode: editor,
        removeAllRanges() {},
        addRange() {},
      }),
      createRange: () => ({
        selectNodeContents() {
          // 模拟真实 EditorKit 被 Range.selectNodeContents(.ace-line) 污染后内部光标停在 offset 19
          logs.rangeCalls += 1;
          caret = Math.min(19, modelText.length);
          selectedAll = false;
        },
        collapse() {},
      }),
      execCommand(cmd, _ui, val) {
        logs.execCommands.push(cmd);
        if (doc.activeElement !== editor) return false;
        if (cmd === "selectAll") {
          selectedAll = true;
          return true;
        }
        if (cmd === "delete") {
          deleteAttempts += 1;
          if (selectedAll && deleteAttempts >= deleteSucceedsOnAttempt) {
            modelText = "";
            domText = "";
            caret = 0;
            selectedAll = false;
            return true;
          }
          // 模拟首次 delete 未清空内部模型，光标仍留在 offset 19
          caret = Math.min(19, modelText.length);
          selectedAll = false;
          return false;
        }
        if (cmd === "insertText") {
          const payload = String(val ?? "");
          if (insertMode === "spliceAt19" && modelText.length > 0) {
            modelText = (modelText.slice(0, 19) + payload).slice(0, 50);
            domText = modelText;
            return true;
          }
          if (selectedAll) {
            modelText = payload.slice(0, 50);
          } else {
            modelText = (modelText.slice(0, caret) + payload + modelText.slice(caret)).slice(0, 50);
          }
          domText = modelText;
          caret = modelText.length;
          selectedAll = false;
          return true;
        }
        return false;
      },
    };
    editor.ownerDocument = doc;
    return {
      doc,
      editor,
      logs,
      getModel: () => modelText,
      seedModel(t) {
        modelText = t;
        domText = t;
        caret = Math.min(19, t.length);
      },
      refocusShadow() {
        doc.activeElement = shadowHost;
      },
    };
  }

  // 1. 连续填充 Row2 -> Row3 -> Row2：零 Range.selectNodeContents、零 paste、零直接写 textContent、严格全等替换
  const ek1 = makeEditorKitHarness();
  assert.equal(await fillChat(ROW2, { doc: ek1.doc }), true);
  assert.equal(ek1.getModel(), ROW2);
  ek1.refocusShadow();
  assert.equal(await fillChat(ROW3, { doc: ek1.doc }), true);
  assert.equal(ek1.getModel(), ROW3);
  ek1.refocusShadow();
  assert.equal(await fillChat(ROW2, { doc: ek1.doc }), true);
  assert.equal(ek1.getModel(), ROW2);
  assert.equal(ek1.logs.rangeCalls, 0, "EditorKit 不得调用 Range.selectNodeContents");
  assert.equal(ek1.logs.pasteEvents, 0, "EditorKit 不得派发合成 paste");
  assert.equal(ek1.logs.domTextWrites, 0, "EditorKit 不得直接覆写 textContent 假造成功");

  // 2. delete 首次未清空、第二次重试清空成功：不得把 Row2 拼接到 Row3 后面
  const ek2 = makeEditorKitHarness({ deleteSucceedsOnAttempt: 2 });
  ek2.seedModel(ROW3);
  assert.equal(await fillChat(ROW2, { doc: ek2.doc }), true);
  assert.equal(ek2.getModel(), ROW2);
  assert.equal(ek2.logs.rangeCalls, 0);
  assert.equal(ek2.logs.domTextWrites, 0);

  // 3. delete 始终未能清空：严禁 insertText 拼接截断，且绝不走 textContent 兜底假报 true
  const ek3 = makeEditorKitHarness({ deleteSucceedsOnAttempt: 99 });
  ek3.seedModel(ROW3);
  assert.equal(await fillChat(ROW2, { doc: ek3.doc }), false);
  assert.equal(ek3.getModel(), ROW3, "未清空前不得调用 insertText 破坏原草稿");
  assert.equal(ek3.logs.execCommands.includes("insertText"), false);
  assert.equal(ek3.logs.domTextWrites, 0);

  // 4. 即使 insertText 内部仍发生 19 字处拼接（LEN=50），matchesEditorText 严格全等校验必须返回 false，绝不假 toast 成功
  const ek4 = makeEditorKitHarness({ deleteSucceedsOnAttempt: 99, insertMode: "spliceAt19" });
  ek4.seedModel(ROW3);
  assert.equal(await fillChat(ROW2, { doc: ek4.doc }), false);
  assert.equal(ek4.logs.domTextWrites, 0);
});
