import test from "node:test";
import assert from "node:assert/strict";
import audioLineModule, {
  getAudioLineState,
  enableAudioLine,
  disableAudioLine,
} from "../src/packages/AudioLine/module.js";

function createFakeDoc() {
  function makeNode(tag) {
    const children = [];
    const listeners = new Map();
    const attrs = new Map();
    const classes = new Set();
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      isConnected: false,
      disabled: false,
      type: "",
      textContent: "",
      title: "",
      style: {},
      dataset: {},
      children,
      classList: {
        add: (...cs) => cs.forEach((c) => c && classes.add(c)),
        remove: (...cs) => cs.forEach((c) => classes.delete(c)),
        contains: (c) => classes.has(c),
      },
      get className() {
        return Array.from(classes).join(" ");
      },
      set className(v) {
        classes.clear();
        for (const c of String(v || "").split(/\s+/)) {
          if (c) classes.add(c);
        }
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
      appendChild: (child) => {
        child.isConnected = node.isConnected;
        children.push(child);
        return child;
      },
      append: (...nodes) => {
        for (const c of nodes) {
          c.isConnected = node.isConnected;
          children.push(c);
        }
      },
      replaceChildren: (...nodes) => {
        children.length = 0;
        for (const c of nodes) {
          c.isConnected = node.isConnected;
          children.push(c);
        }
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener: () => {},
      remove: () => {},
    };
    return node;
  }

  const head = makeNode("head");
  head.isConnected = true;
  return {
    head,
    createElement: (tag) => makeNode(tag),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
}

function findToggleBtn(container) {
  const stack = [...container.children];
  while (stack.length) {
    const node = stack.shift();
    if (node.tagName === "BUTTON" && /纯音频听播|听播模式|探测 \/ 切换中|正在退出/.test(node.textContent)) {
      return node;
    }
    if (Array.isArray(node.children)) stack.push(...node.children);
  }
  return null;
}

function makeRoomCtx({ getPlayerProxy, eventsOut = [] } = {}) {
  const cleanups = [];
  const ac = new AbortController();
  return {
    webRid: "123456",
    signal: ac.signal,
    aoVerifyTimeoutMs: 0,
    qualityExpandTimeoutMs: 0,
    qualityVerifyTimeoutMs: 0,
    qualityPollMs: 20,
    earlyHooks: {
      getCachedRoomEnter: () => ({
        room: {
          title: "测试房间",
          owner: { nickname: "主播A" },
          stream_url: {
            flv_pull_url: {
              ao: "https://example.com/live_ao.flv",
            },
          },
        },
      }),
      onRoomEnterPayload: () => () => {},
    },
    player: {
      getPlayerProxy,
      getVideo: () => null,
      getPlayerContainer: () => null,
    },
    styles: { applyStyle() {}, removeStyle() {} },
    eventBus: {
      on: () => () => {},
      emit: (ev, payload) => eventsOut.push({ ev, payload }),
      listenerCount: () => 0,
    },
    toast() {},
    setInterval: () => 1,
    onCleanup: (fn) => cleanups.push(fn),
    cleanup() {
      ac.abort();
      while (cleanups.length) cleanups.pop()();
    },
  };
}

test("AudioLine Round 6: 异步探测切流期间暴露 busy=true、禁用按钮并展示加载文案，成功/降级/退出/抛错均干净恢复", async () => {
  const prevDoc = globalThis.document;
  const fakeDoc = createFakeDoc();
  globalThis.document = fakeDoc;

  try {
    const stateEvents = [];
    let resolveEnter = null;
    let resolveExit = null;
    let switchCalls = 0;

    const proxy = {
      src: "https://example.com/live_hd.flv",
      seamlessSwitch(url) {
        switchCalls += 1;
        if (url.includes("_ao.")) {
          return new Promise((resolve) => {
            resolveEnter = () => {
              proxy.src = url;
              resolve(true);
            };
          });
        }
        return new Promise((resolve) => {
          resolveExit = () => {
            proxy.src = url;
            resolve(true);
          };
        });
      },
    };

    const ctx = makeRoomCtx({ getPlayerProxy: () => proxy, eventsOut: stateEvents });
    audioLineModule.mount(ctx);

    const container = fakeDoc.createElement("div");
    container.isConnected = true;
    const disposePanel = audioLineModule.panel.render(container, ctx);

    // 1. 初始状态：busy=false，按钮可点
    assert.equal(getAudioLineState().busy, false);
    let btn = findToggleBtn(container);
    assert.equal(btn.disabled, false);
    assert.equal(btn.textContent, "开启纯音频听播");

    // 2. 触发开启（异步挂起在 seamlessSwitch）：立即进入 busy=true、禁用按钮并展示加载文案
    const enterPromise = enableAudioLine(ctx);
    assert.equal(getAudioLineState().busy, true);
    btn = findToggleBtn(container);
    assert.equal(btn.disabled, true);
    assert.equal(btn.textContent, "探测 / 切换中...");

    // busy 期间重复调用被拦截
    assert.equal(await enableAudioLine(ctx), false);
    assert.equal(switchCalls, 1);

    // 3. 切流完成：恢复 busy=false，切为退出文案且按钮可点
    resolveEnter();
    assert.equal(await enterPromise, true);
    assert.equal(getAudioLineState().busy, false);
    assert.equal(getAudioLineState().active, true);
    btn = findToggleBtn(container);
    assert.equal(btn.disabled, false);
    assert.equal(btn.textContent, "退出听播模式（恢复画质）");

    // 4. 退出听播异步挂起：busy=true、禁用并显示「正在退出...」，完成后恢复初始状态
    const exitPromise = disableAudioLine(ctx, { silent: true });
    assert.equal(getAudioLineState().busy, true);
    btn = findToggleBtn(container);
    assert.equal(btn.disabled, true);
    assert.equal(btn.textContent, "正在退出...");

    resolveExit();
    assert.equal(await exitPromise, true);
    assert.equal(getAudioLineState().busy, false);
    assert.equal(getAudioLineState().active, false);
    btn = findToggleBtn(container);
    assert.equal(btn.disabled, false);
    assert.equal(btn.textContent, "开启纯音频听播");

    // 5. 切流 Promise reject 时回退 Tier 2 降级，finally 仍必须恢复 busy=false 与可点按钮
    const rejectProxy = {
      src: "https://example.com/live_hd.flv",
      seamlessSwitch: () => Promise.reject(new Error("boom")),
    };
    ctx.cleanup();
    const ctxReject = makeRoomCtx({ getPlayerProxy: () => rejectProxy });
    audioLineModule.mount(ctxReject);
    const panel2 = fakeDoc.createElement("div");
    panel2.isConnected = true;
    const disposePanel2 = audioLineModule.panel.render(panel2, ctxReject);

    assert.equal(await enableAudioLine(ctxReject), true);
    assert.equal(getAudioLineState().busy, false);
    assert.equal(getAudioLineState().mode, "fallback");
    const btn2 = findToggleBtn(panel2);
    assert.equal(btn2.disabled, false);
    assert.equal(btn2.textContent, "退出听播模式（恢复画质）");

    await disableAudioLine(ctxReject, { silent: true });
    assert.equal(getAudioLineState().busy, false);
    disposePanel2();
    ctxReject.cleanup();

    // 6. enableAudioLine try 块内同步抛错时，finally 仍必须恢复 busy=false 并解除禁用
    let armed = false;
    let proxyCalls = 0;
    const ctxThrow = makeRoomCtx({
      getPlayerProxy: () => {
        if (armed) {
          proxyCalls += 1;
          if (proxyCalls === 2) {
            armed = false;
            throw new Error("proxy-exploded");
          }
        }
        return null;
      },
    });
    audioLineModule.mount(ctxThrow);
    const panel3 = fakeDoc.createElement("div");
    panel3.isConnected = true;
    const disposePanel3 = audioLineModule.panel.render(panel3, ctxThrow);

    armed = true;
    await assert.rejects(() => enableAudioLine(ctxThrow), /proxy-exploded/);
    assert.equal(getAudioLineState().busy, false);
    const btn3 = findToggleBtn(panel3);
    assert.equal(btn3.disabled, false);
    assert.equal(btn3.textContent, "开启纯音频听播");

    disposePanel3();
    disposePanel();
    ctxThrow.cleanup();

    // stateEvents 应按顺序记录 busy: true -> busy: false
    const busySeq = stateEvents
      .filter((e) => e.ev === "audioLine:state")
      .map((e) => e.payload.busy);
    assert.ok(busySeq.includes(true));
    assert.equal(busySeq[busySeq.length - 1], false);
  } finally {
    globalThis.document = prevDoc;
  }
});
