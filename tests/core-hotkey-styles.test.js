import test from "node:test";
import assert from "node:assert/strict";
import { createHotkeyManager, normalizeCombo, eventToCombo } from "../src/core/hotkey.js";
import { applyStyle, removeStyle } from "../src/core/styles.js";

test("normalizeCombo 与 eventToCombo 正确标准化修饰键与主键", () => {
  assert.equal(normalizeCombo("alt + w"), "Alt+W");
  assert.equal(normalizeCombo("shift+ctrl+KeyS"), "Ctrl+Shift+S");
  assert.equal(normalizeCombo("esc"), "Escape");
  assert.equal(normalizeCombo(""), "");

  // v0.2.3 回归：Plus 键规范化严格幂等（避免 "Ctrl++" 二次 split 变空串）
  assert.equal(normalizeCombo("+"), "Plus");
  assert.equal(normalizeCombo("plus"), "Plus");
  assert.equal(normalizeCombo("ctrl+plus"), "Ctrl+Plus");
  assert.equal(normalizeCombo("Ctrl++"), "Ctrl+Plus");
  assert.equal(normalizeCombo("Ctrl + +"), "Ctrl+Plus");
  assert.equal(normalizeCombo("Ctrl+NumpadAdd"), "Ctrl+Plus");
  assert.equal(normalizeCombo(normalizeCombo("ctrl+plus")), "Ctrl+Plus");
  assert.equal(
    eventToCombo({ ctrlKey: true, code: "Equal", key: "+" }),
    "Ctrl+Plus"
  );
  assert.equal(
    eventToCombo({ ctrlKey: true, code: "NumpadAdd", key: "+" }),
    "Ctrl+Plus"
  );

  assert.equal(
    eventToCombo({ altKey: true, code: "KeyW", key: "∑" }),
    "Alt+W"
  );
  assert.equal(
    eventToCombo({ ctrlKey: true, shiftKey: true, code: "ArrowLeft", key: "ArrowLeft" }),
    "Ctrl+Shift+ArrowLeft"
  );
});

test("hotkey 支持 Shadow DOM composedPath 输入豁免、IME 豁免、真实焦点校验、改键与冲突检测", () => {
  let focused = true;
  const hk = createHotkeyManager({ isFocused: () => focused });
  const hits = [];

  hk.register({
    id: "toggle-web-full",
    defaultKey: "Alt+W",
    handler: () => hits.push("web-full"),
  });
  hk.register({
    id: "toggle-mute",
    defaultKey: "Alt+M",
    handler: () => hits.push("mute"),
  });

  // 正常触发
  let prevented = false;
  const normalEvent = {
    altKey: true,
    code: "KeyW",
    key: "w",
    target: { tagName: "DIV" },
    composedPath: () => [{ tagName: "DIV" }],
    preventDefault: () => {
      prevented = true;
    },
  };
  assert.equal(hk.handleKeyDown(normalEvent), true);
  assert.equal(prevented, true);
  assert.deepEqual(hits, ["web-full"]);

  // Shadow DOM 内部 input（外层 target 是宿主 div，但 composedPath()[0] 是 INPUT）必须豁免
  const shadowInputEvent = {
    altKey: true,
    code: "KeyW",
    key: "w",
    target: { tagName: "DIV" },
    composedPath: () => [{ tagName: "INPUT" }, { tagName: "DIV" }],
    preventDefault: () => {},
  };
  assert.equal(hk.handleKeyDown(shadowInputEvent), false);

  // contenteditable 与 IME 组合输入必须豁免
  assert.equal(
    hk.handleKeyDown({
      altKey: true,
      code: "KeyW",
      key: "w",
      composedPath: () => [{ tagName: "DIV", isContentEditable: true }],
    }),
    false
  );
  assert.equal(
    hk.handleKeyDown({
      altKey: true,
      code: "KeyW",
      key: "w",
      isComposing: true,
      composedPath: () => [{ tagName: "DIV" }],
    }),
    false
  );

  // Keepalive 期间若真实焦点为 false，必须忽略全局快捷键
  focused = false;
  assert.equal(hk.handleKeyDown(normalEvent), false);
  focused = true;

  // 运行时改键与冲突检测
  const res = hk.rebind("toggle-mute", "Alt+W");
  assert.equal(res.ok, true);
  assert.equal(res.combo, "Alt+W");
  assert.deepEqual(res.conflicts, ["toggle-web-full"]);
  assert.deepEqual(hk.getAllConflicts(), { "Alt+W": ["toggle-web-full", "toggle-mute"] });

  // v0.2.3 回归：冲突快捷键同帧仅触发首个命中项，不得全量连发
  hits.length = 0;
  assert.equal(hk.handleKeyDown(normalEvent), true);
  assert.deepEqual(hits, ["web-full"]);

  // 录制暂停模式不触发回调
  hk.setPaused(true);
  assert.equal(hk.handleKeyDown(normalEvent), false);
  hk.setPaused(false);
});

test("Defect #2 回归：命中 Alt+R 默认调用 stopPropagation + stopImmediatePropagation，阻止抖音同级 document 监听二次刷新", () => {
  const hk = createHotkeyManager({ isFocused: () => true });

  // 模拟具备 capture/bubble 语义与 stopImmediatePropagation 的 document 事件目标
  const listeners = [];
  const fakeDoc = {
    addEventListener(type, fn, capture = false) {
      listeners.push({ type, fn, capture: !!capture });
    },
    removeEventListener(type, fn, capture = false) {
      const idx = listeners.findIndex(
        (l) => l.type === type && l.fn === fn && l.capture === !!capture
      );
      if (idx >= 0) listeners.splice(idx, 1);
    },
    dispatchKeyDown(raw) {
      let defaultPrevented = false;
      let propagationStopped = false;
      let immediateStopped = false;
      const ev = {
        type: "keydown",
        target: { tagName: "BODY" },
        composedPath: () => [{ tagName: "BODY" }],
        preventDefault() {
          defaultPrevented = true;
        },
        stopPropagation() {
          propagationStopped = true;
        },
        stopImmediatePropagation() {
          immediateStopped = true;
          propagationStopped = true;
        },
        ...raw,
      };
      // capture 监听优先于 bubble 监听执行；stopImmediatePropagation 阻断同目标后续全部监听
      const ordered = [
        ...listeners.filter((l) => l.type === "keydown" && l.capture),
        ...listeners.filter((l) => l.type === "keydown" && !l.capture),
      ];
      for (const l of ordered) {
        if (immediateStopped) break;
        if (!l.capture && propagationStopped) break;
        l.fn(ev);
      }
      return { defaultPrevented, propagationStopped, immediateStopped };
    },
  };

  let dyexRefreshCalls = 0;
  let douyinRefreshCalls = 0;

  // 1. DouyinEX 在 document-start 挂载捕获监听，并注册 Alt+R（不显式传 stopPropagation，验证默认 true）
  hk.attach(fakeDoc);
  hk.register({
    id: "dyex:sync-live",
    defaultKey: "Alt+R",
    handler: () => {
      dyexRefreshCalls += 1;
    },
  });

  // 2. 抖音原生 chunks/5934.js 在同一 document 上注册监听 R（未过滤 altKey）
  fakeDoc.addEventListener(
    "keydown",
    (e) => {
      if ((e.code === "KeyR" || String(e.key).toLowerCase() === "r")) {
        douyinRefreshCalls += 1;
      }
    },
    true
  );

  // 按 Alt+R：仅触发 DouyinEX 一次，抖音同级监听被 stopImmediatePropagation 拦截
  const altR = fakeDoc.dispatchKeyDown({ altKey: true, code: "KeyR", key: "r" });
  assert.equal(dyexRefreshCalls, 1);
  assert.equal(douyinRefreshCalls, 0);
  assert.equal(altR.defaultPrevented, true);
  assert.equal(altR.propagationStopped, true);
  assert.equal(altR.immediateStopped, true);

  // 未命中的原生单键 R 不受影响，照常透传给抖音原生监听
  const plainR = fakeDoc.dispatchKeyDown({ altKey: false, code: "KeyR", key: "r" });
  assert.equal(dyexRefreshCalls, 1);
  assert.equal(douyinRefreshCalls, 1);
  assert.equal(plainR.immediateStopped, false);

  // 显式声明 stopPropagation: false 时允许透传给同级监听
  let optOutHits = 0;
  let siblingSawOptOut = 0;
  hk.register({
    id: "opt-out-key",
    defaultKey: "Alt+K",
    stopPropagation: false,
    handler: () => {
      optOutHits += 1;
    },
  });
  fakeDoc.addEventListener(
    "keydown",
    (e) => {
      if (e.code === "KeyK") siblingSawOptOut += 1;
    },
    true
  );
  const altK = fakeDoc.dispatchKeyDown({ altKey: true, code: "KeyK", key: "k" });
  assert.equal(optOutHits, 1);
  assert.equal(siblingSawOptOut, 1);
  assert.equal(altK.defaultPrevented, true);
  assert.equal(altK.propagationStopped, false);
  assert.equal(altK.immediateStopped, false);

  hk.detach();
});

test("styles.applyStyle / removeStyle 支持 ShadowRoot adoptedStyleSheets 及 <style> 回退", () => {
  // 1. adoptedStyleSheets 主路径
  class FakeSheet {
    replaceSync(css) {
      this.cssText = css;
    }
  }
  const fakeShadow = {
    adoptedStyleSheets: [],
    defaultView: { CSSStyleSheet: FakeSheet },
  };

  const r1 = applyStyle(fakeShadow, "panel-main", ".box { color: red; }");
  assert.equal(r1.mode, "adopted");
  assert.equal(fakeShadow.adoptedStyleSheets.length, 1);
  assert.equal(fakeShadow.adoptedStyleSheets[0].cssText, ".box { color: red; }");

  // 原地更新不重复追加
  applyStyle(fakeShadow, "panel-main", ".box { color: blue; }");
  assert.equal(fakeShadow.adoptedStyleSheets.length, 1);
  assert.equal(fakeShadow.adoptedStyleSheets[0].cssText, ".box { color: blue; }");

  assert.equal(removeStyle(fakeShadow, "panel-main"), true);
  assert.equal(fakeShadow.adoptedStyleSheets.length, 0);

  // 2. 不支持 adoptedStyleSheets 时自动回退到 <style> 标签
  const children = [];
  const fakeHead = {
    ownerDocument: {
      createElement(tag) {
        return {
          tagName: tag.toUpperCase(),
          id: "",
          attrs: {},
          textContent: "",
          setAttribute(k, v) {
            this.attrs[k] = v;
          },
          remove() {
            const idx = children.indexOf(this);
            if (idx >= 0) children.splice(idx, 1);
          },
        };
      },
    },
    appendChild(el) {
      children.push(el);
    },
    querySelector(sel) {
      const m = sel.match(/data-dyex-style-id="([^"]+)"/);
      if (!m) return null;
      return children.find((c) => c.attrs["data-dyex-style-id"] === m[1]) || null;
    },
  };

  const r2 = applyStyle(fakeHead, "dm-light", "#dyex-dm-layer { opacity: 1; }");
  assert.equal(r2.mode, "style");
  assert.equal(children.length, 1);
  assert.equal(children[0].textContent, "#dyex-dm-layer { opacity: 1; }");

  // 传空字符串自动移除
  applyStyle(fakeHead, "dm-light", "");
  assert.equal(children.length, 0);
});
