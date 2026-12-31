import test from "node:test";
import assert from "node:assert/strict";
import { createEarlyHooks } from "../src/core/earlyHooks.js";
import { createEventBus, EVENTS } from "../src/core/eventBus.js";

function createMockWindow() {
  let realFocused = false;
  let realHidden = true;

  class MockDocument {
    get hidden() {
      return realHidden;
    }
    get visibilityState() {
      return realHidden ? "hidden" : "visible";
    }
    hasFocus() {
      return realFocused;
    }
    get head() {
      throw new Error("Stage 1 must NEVER access document.head!");
    }
    get body() {
      throw new Error("Stage 1 must NEVER access document.body!");
    }
    addEventListener() {}
  }

  const doc = new MockDocument();

  class MockXHR {
    constructor() {
      this._listeners = new Map();
      this.responseType = "";
      this.status = 200;
      this._text = "";
      this.response = null;
    }
    open(method, url) {
      this._method = method;
      this._url = url;
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    get responseText() {
      if (this.responseType !== "" && this.responseType !== "text") {
        throw new Error("InvalidStateError: responseText unavailable for non-text responseType");
      }
      return this._text;
    }
    send() {
      this._sent = true;
    }
    _triggerLoad() {
      for (const fn of this._listeners.get("load") || []) fn();
    }
  }

  class MockWebSocket {
    constructor(url) {
      this.url = url;
      this._listeners = new Map();
    }
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    }
    _emitMessage(data) {
      for (const fn of this._listeners.get("message") || []) fn({ data });
    }
  }
  MockWebSocket.CONNECTING = 0;
  MockWebSocket.OPEN = 1;
  MockWebSocket.CLOSING = 2;
  MockWebSocket.CLOSED = 3;

  class MockCanvas {}
  MockCanvas.prototype.getContext = function getContext(type, attrs) {
    return { type, attrs };
  };

  class MockRTCPeerConnection {}

  const fetchCalls = [];
  async function nativeFetch(url, opts) {
    fetchCalls.push(String(url));
    const body = JSON.stringify({ data: { enter_room_id: "777", data: [{ id_str: "777" }] } });
    const makeResp = () => ({
      status: 200,
      ok: true,
      headers: {},
      clone: () => makeResp(),
      text: async () => body,
      json: async () => JSON.parse(body),
      arrayBuffer: async () => new ArrayBuffer(4),
    });
    return makeResp();
  }

  const win = {
    Document: MockDocument,
    document: doc,
    XMLHttpRequest: MockXHR,
    WebSocket: MockWebSocket,
    HTMLCanvasElement: MockCanvas,
    RTCPeerConnection: MockRTCPeerConnection,
    webkitRTCPeerConnection: MockRTCPeerConnection,
    fetch: nativeFetch,
    addEventListener() {},
  };

  return {
    win,
    doc,
    fetchCalls,
    setRealFocus: (v) => {
      realFocused = v;
    },
    setRealHidden: (v) => {
      realHidden = v;
    },
  };
}

test("earlyHooks Stage 1 不碰 head/body、保留真实 hasFocus、支持 Keepalive/BlockP2P/PreserveDrawingBuffer", () => {
  const { win, doc, setRealFocus } = createMockWindow();
  const hooks = createEarlyHooks(win);

  hooks.installEarlyHooks();
  hooks.enableKeepalive();
  hooks.enableBlockP2P();
  hooks.enablePreserveDrawingBuffer();

  // Keepalive 生效时页面读取假可见与假焦点，但 isRealDocumentFocused() 仍返回原生真实值
  setRealFocus(false);
  assert.equal(doc.hidden, false);
  assert.equal(doc.visibilityState, "visible");
  assert.equal(doc.hasFocus(), true);
  assert.equal(hooks.isRealDocumentFocused(), false);

  setRealFocus(true);
  assert.equal(hooks.isRealDocumentFocused(), true);

  hooks.disableKeepalive();
  assert.equal(doc.hidden, true);
  assert.equal(doc.visibilityState, "hidden");

  // BlockP2P 置空与恢复
  assert.equal(win.RTCPeerConnection, undefined);
  assert.equal(win.webkitRTCPeerConnection, undefined);
  hooks.disableBlockP2P();
  assert.equal(typeof win.RTCPeerConnection, "function");

  // WebGL preserveDrawingBuffer 自动注入
  const canvas = new win.HTMLCanvasElement();
  const gl = canvas.getContext("webgl2", { alpha: false });
  assert.deepEqual(gl.attrs, { alpha: false, preserveDrawingBuffer: true });
});

test("earlyHooks fetch 伪装 toString、liveFetch 走后加载 bdms 包装、并自动缓存 /enter/ 载荷", async () => {
  const { win, fetchCalls } = createMockWindow();
  const hooks = createEarlyHooks(win);
  hooks.installEarlyHooks();

  // 伪装 toString
  assert.ok(win.fetch.toString().includes("nativeFetch"));

  // 模拟抖音后加载 bdms 补丁包装 window.fetch 注入 a_bogus
  const afterHookFetch = win.fetch;
  win.fetch = function bdmsFetch(url, opts) {
    return afterHookFetch(`${url}&a_bogus=SIGNED`, opts);
  };

  const captured = [];
  hooks.onRoomEnterPayload((entry) => captured.push(entry));

  await hooks.liveFetch("https://live.douyin.com/webcast/room/web/enter/?web_rid=888");
  await new Promise((r) => setTimeout(r, 10));

  // liveFetch 必须经过 bdms 补丁，不能走缓存的裸 origFetch
  assert.equal(fetchCalls[0], "https://live.douyin.com/webcast/room/web/enter/?web_rid=888&a_bogus=SIGNED");
  assert.equal(hooks.getCachedRoomEnter("888")?.webRid, "888");
  assert.equal(hooks.getLatestRoomEnter()?.webRid, "888");
  assert.equal(captured.length, 1);
});

test("earlyHooks XHR 严格按 responseType 防 InvalidStateError，并支持 WebSocket 被动监听", () => {
  const { win } = createMockWindow();
  const hooks = createEarlyHooks(win);
  hooks.installEarlyHooks();

  const xhrEvents = [];
  hooks.onXhrResponse("/im/fetch", (info) => xhrEvents.push(info));

  // 二进制 arraybuffer 响应不得访问 responseText
  const xhrBin = new win.XMLHttpRequest();
  xhrBin.responseType = "arraybuffer";
  xhrBin.response = new ArrayBuffer(8);
  xhrBin.open("GET", "https://live.douyin.com/webcast/im/fetch/");
  xhrBin.send();
  xhrBin._triggerLoad();

  assert.equal(xhrEvents.length, 1);
  assert.equal(xhrEvents[0].responseType, "arraybuffer");
  assert.equal(xhrEvents[0].responseText, null);
  assert.equal(xhrEvents[0].response.byteLength, 8);

  // 文本 /enter/ 响应自动进入缓存
  const xhrEnter = new win.XMLHttpRequest();
  xhrEnter.responseType = "";
  xhrEnter._text = JSON.stringify({ data: { data: [{ id_str: "999" }] } });
  xhrEnter.open("GET", "https://live.douyin.com/webcast/room/web/enter/?web_rid=999");
  xhrEnter.send();
  xhrEnter._triggerLoad();
  assert.equal(hooks.getCachedRoomEnter("999")?.webRid, "999");

  // WebSocket 被动接收帧
  const wsFrames = [];
  hooks.onWebSocketMessage((frame) => wsFrames.push(frame));
  assert.equal(win.WebSocket.OPEN, 1);
  const ws = new win.WebSocket("wss://webcast.douyin.com/push/v2");
  ws._emitMessage(new Uint8Array([1, 2, 3]));
  assert.equal(wsFrames.length, 1);
  assert.equal(wsFrames[0].url, "wss://webcast.douyin.com/push/v2");
});

test("eventBus 支持 signal 自动退订、__MESSAGE_INSTANCE__ 去重桥接与 registerSource 插槽", () => {
  const bus = createEventBus();
  const ac = new AbortController();
  const chats = [];
  bus.on(EVENTS.CHAT, (msg) => chats.push(msg), { signal: ac.signal });

  // 桥接 mock __MESSAGE_INSTANCE__
  const handlers = new Map();
  const mi = {
    on(name, fn) {
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
  };
  const fakeWin = { __MESSAGE_INSTANCE__: mi };
  assert.equal(bus.connectMessageInstance(fakeWin), true);
  // 重复连接同一实例不得重复挂监听
  assert.equal(bus.connectMessageInstance(fakeWin), true);

  for (const fn of handlers.get("ChatMessage")) {
    fn([{ msg_id: "m1", text: "hello" }, { msg_id: "m1", text: "hello-dup" }]);
  }
  assert.equal(chats.length, 1);
  assert.equal(chats[0].text, "hello");

  // registerSource（如 Plan B WsBridge）发同 msg_id 也自动去重，新 msg_id 正常通过
  let sourceDisposed = false;
  const offSource = bus.registerSource("wsBridge", ({ emit }) => {
    emit(EVENTS.CHAT, { msg_id: "m1", text: "dup-from-ws" });
    emit(EVENTS.CHAT, { msg_id: "m2", text: "fresh-from-ws" });
    return () => {
      sourceDisposed = true;
    };
  });
  assert.equal(chats.length, 2);
  assert.equal(chats[1].text, "fresh-from-ws");

  // signal 中止后自动退订
  ac.abort();
  bus.emit(EVENTS.CHAT, { msg_id: "m3", text: "after-abort" });
  assert.equal(chats.length, 2);

  offSource();
  assert.equal(sourceDisposed, true);
});

test("eventBus SPA 切房复用同一 __MESSAGE_INSTANCE__ 单例时自动刷新 signal 且不重复挂监听", () => {
  const bus = createEventBus();
  const chats = [];
  bus.on(EVENTS.CHAT, (msg) => chats.push(msg.text));

  let onCallCount = 0;
  const handlers = new Map();
  const mi = {
    on(name, fn) {
      if (name === "ChatMessage") onCallCount += 1;
      if (!handlers.has(name)) handlers.set(name, []);
      handlers.get(name).push(fn);
    },
  };
  const fakeWin = { __MESSAGE_INSTANCE__: mi };
  const fire = (msg) => {
    for (const fn of handlers.get("ChatMessage") || []) fn(msg);
  };

  // 房间 1 连接并接收消息
  const ac1 = new AbortController();
  assert.equal(bus.connectMessageInstance(fakeWin, { signal: ac1.signal }), true);
  assert.equal(onCallCount, 1);
  fire({ msg_id: "r1-1", text: "room1-msg" });
  assert.deepEqual(chats, ["room1-msg"]);

  // 离开房间 1（进入非房页）：abort 后屏蔽残留 IM 事件
  ac1.abort();
  fire({ msg_id: "r1-stale", text: "should-drop" });
  assert.deepEqual(chats, ["room1-msg"]);

  // 切入房间 2（复用同一 mi 单例）：重连更新 signal，绝不重复注册监听器，新消息恢复送达
  const ac2 = new AbortController();
  assert.equal(bus.connectMessageInstance(fakeWin, { signal: ac2.signal }), true);
  assert.equal(onCallCount, 1);
  fire({ msg_id: "r2-1", text: "room2-msg" });
  assert.deepEqual(chats, ["room1-msg", "room2-msg"]);
});

test("v0.2.3 回归：installEarlyHooks 不急切劫持 WebSocket，且补丁赋值失败时不死锁重试并回滚 XHR", () => {
  const { win } = createMockWindow();
  const origWS = win.WebSocket;
  const hooks = createEarlyHooks(win);

  hooks.installEarlyHooks();
  // 未订阅 onWebSocketMessage 前，WebSocket 必须保持原生未劫持
  assert.equal(win.WebSocket, origWS);

  // 显式调用 onWebSocketMessage 时才懒劫持 WebSocket
  const offWs = hooks.onWebSocketMessage(() => {});
  assert.notEqual(win.WebSocket, origWS);
  offWs();

  // 1. fetch 首次只读赋值失败后不得置 fetchPatched=true，解除只读后重试应成功
  const { win: winFetchFail } = createMockWindow();
  const realFetch = winFetchFail.fetch;
  let allowFetchWrite = false;
  let fetchVal = realFetch;
  Object.defineProperty(winFetchFail, "fetch", {
    configurable: true,
    get: () => fetchVal,
    set: (v) => {
      if (!allowFetchWrite) throw new TypeError("readonly fetch");
      fetchVal = v;
    },
  });
  const hooksFetch = createEarlyHooks(winFetchFail);
  hooksFetch.onFetchResponse("/test", () => {});
  assert.equal(winFetchFail.fetch, realFetch);
  allowFetchWrite = true;
  hooksFetch.onFetchResponse("/test2", () => {});
  assert.notEqual(winFetchFail.fetch, realFetch);

  // 2. XHR proto.send 失败时必须回滚 proto.open，且解除限制后可重试成功
  const { win: winXhrFail } = createMockWindow();
  const xhrProto = winXhrFail.XMLHttpRequest.prototype;
  const origOpen = xhrProto.open;
  const origSend = xhrProto.send;
  let allowSendWrite = false;
  let sendVal = origSend;
  Object.defineProperty(xhrProto, "send", {
    configurable: true,
    get: () => sendVal,
    set: (v) => {
      if (!allowSendWrite) throw new TypeError("readonly send");
      sendVal = v;
    },
  });
  const hooksXhr = createEarlyHooks(winXhrFail);
  hooksXhr.onXhrResponse("/test", () => {});
  assert.equal(xhrProto.open, origOpen, "send 赋值失败必须回滚 proto.open");
  assert.equal(xhrProto.send, origSend);

  allowSendWrite = true;
  hooksXhr.onXhrResponse("/test2", () => {});
  assert.notEqual(xhrProto.open, origOpen);
  assert.notEqual(xhrProto.send, origSend);
});
