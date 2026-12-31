import test from "node:test";
import assert from "node:assert/strict";
import {
  DANMAKU_MAX_CHARS,
  TAIL_PART_MAX_CHARS,
  applyDanmakuTail,
  buildTailPreview,
  countCodepoints,
  countUtf16Units,
  normalizeTailPart,
  shouldApplyTail,
  truncateCodepoints,
  truncateUtf16Safe,
} from "../src/lib/chatTail.js";
import { createChatSender } from "../src/core/chatSender.js";
import { createManualTailInterceptor, mountDanmakuTail } from "../src/packages/DanmakuTail/interceptor.js";
import danmakuTailModule from "../src/packages/DanmakuTail/module.js";
import chatSendProModule from "../src/packages/ChatSendPro/module.js";
import {
  isByteDanceEditorKit,
  rollbackUnsyncedEditorMutation,
  sendViaReactFiber,
  sendViaSlatePaste,
} from "../src/packages/ChatSendPro/tiers.js";

function hasLoneSurrogate(str) {
  return /[\uD800-\uDFFF]/.test(String(str).replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, ""));
}

test("chatTail: 50 UTF-16 码元安全截断（逐码点累加），绝不劈开代理对 emoji", () => {
  const sixtyEmojis = "🎉".repeat(60);
  const clipped = truncateCodepoints(sixtyEmojis, DANMAKU_MAX_CHARS);
  assert.equal(clipped.length, 50);
  assert.equal(countUtf16Units(clipped), 50);
  assert.equal(countCodepoints(clipped), 25);
  assert.equal(clipped, "🎉".repeat(25));
  assert.equal(hasLoneSurrogate(clipped), false);
  // 若出现孤立代理对，encodeURIComponent 会抛出 URIError
  assert.doesNotThrow(() => encodeURIComponent(clipped));

  // 奇数 UTF-16 边界：1 个 ASCII + 24 个代理对 emoji = 49，绝不劈开第 25 个 emoji
  const oddClipped = truncateUtf16Safe(`a${"🎉".repeat(30)}`, DANMAKU_MAX_CHARS);
  assert.equal(oddClipped.length, 49);
  assert.equal(oddClipped, `a${"🎉".repeat(24)}`);
  assert.equal(hasLoneSurrogate(oddClipped), false);

  // 前缀 / 后缀限制 15 个 UTF-16 码元（不劈开半个代理对 emoji：7 × 2 = 14 <= 15）
  const longEmojiPrefix = normalizeTailPart("🚀".repeat(25));
  assert.ok(longEmojiPrefix.length <= TAIL_PART_MAX_CHARS);
  assert.equal(longEmojiPrefix, "🚀".repeat(7));
  assert.equal(hasLoneSurrogate(longEmojiPrefix), false);
  assert.doesNotThrow(() => encodeURIComponent(longEmojiPrefix));

  // 拼接前后缀后总 UTF-16 长度严格 <= 50，优先保留完整前后缀并安全裁剪正文
  // "【🎉】".length === 4, "✨🚀".length === 3 -> bodyBudget = 43 -> 21 个 "😀" (42) -> 总长 49
  const cfg = {
    tailEnabled: true,
    tailPrefix: "【🎉】",
    tailSuffix: "✨🚀",
  };
  const out = applyDanmakuTail("😀".repeat(60), cfg, { source: "manual" });
  assert.ok(out.length <= DANMAKU_MAX_CHARS);
  assert.equal(out.length, 49);
  assert.ok(out.startsWith("【🎉】"));
  assert.ok(out.endsWith("✨🚀"));
  assert.equal(out, `【🎉】${"😀".repeat(21)}✨🚀`);
  assert.equal(hasLoneSurrogate(out), false);
  assert.doesNotThrow(() => encodeURIComponent(out));
});

test("chatTail: 缺陷 #4 回归 — 含大量代理对 emoji 时严格 <= 50 UTF-16 码元且完整保留后缀 ~", () => {
  const cfg = {
    tailEnabled: true,
    tailPrefix: "[测试]",
    tailSuffix: "~",
  };

  // 用例 1：30 个 😀 + 前缀 [测试](4) + 后缀 ~(1) -> 预算 45 -> 22 个 😀 (44) -> 总长 49 <= 50
  const emojiHeavy = applyDanmakuTail("😀".repeat(30), cfg, { source: "manual" });
  assert.ok(emojiHeavy.length <= 50, `expected length <= 50, got ${emojiHeavy.length}`);
  assert.equal(emojiHeavy.length, 49);
  assert.equal(emojiHeavy.startsWith("[测试]"), true);
  assert.equal(emojiHeavy.endsWith("~"), true);
  assert.equal(hasLoneSurrogate(emojiHeavy), false);
  assert.doesNotThrow(() => encodeURIComponent(emojiHeavy));
  assert.equal(applyDanmakuTail(emojiHeavy, cfg, { source: "manual" }), emojiHeavy);

  // 用例 2：E2E 真机复现串（40 汉字 + 8 个 😀）-> 4 + 40 + 4(2 个 😀) + 1 = 49 <= 50，后缀 ~ 完整保留
  const e2eReproBody = "一二三四五六七八九十".repeat(4) + "😀".repeat(8);
  const e2eOut = applyDanmakuTail(e2eReproBody, cfg, { source: "manual" });
  assert.ok(e2eOut.length <= 50, `expected length <= 50, got ${e2eOut.length}`);
  assert.equal(e2eOut.length, 49);
  assert.equal(e2eOut.startsWith("[测试]"), true);
  assert.equal(e2eOut.endsWith("~"), true);
  assert.equal(e2eOut, `[测试]${"一二三四五六七八九十".repeat(4)}😀😀~`);
  assert.equal(hasLoneSurrogate(e2eOut), false);
  assert.doesNotThrow(() => encodeURIComponent(e2eOut));
  assert.equal(applyDanmakuTail(e2eOut, cfg, { source: "manual" }), e2eOut);
});

test("chatTail: 前缀/正文/后缀拼接与面板预览", () => {
  assert.equal(
    applyDanmakuTail("主播666", { tailEnabled: true, tailPrefix: "【铁粉】 ", tailSuffix: "" }),
    "【铁粉】 主播666"
  );
  assert.equal(
    applyDanmakuTail("主播666", { tailEnabled: true, tailPrefix: "", tailSuffix: " ～" }),
    "主播666 ～"
  );
  assert.equal(
    applyDanmakuTail("  好听  ", { tailEnabled: true, tailPrefix: "[", tailSuffix: "]" }),
    "[好听]"
  );

  // 换行转空格，纯空白前后缀视为未设置
  assert.equal(normalizeTailPart("A\r\nB"), "A B");
  assert.equal(normalizeTailPart("   \t  "), "");

  const preview = buildTailPreview("666", { tailPrefix: "★", tailSuffix: "★" });
  assert.equal(preview.text, "★666★");
  assert.equal(preview.codepoints, 5);
  assert.equal(preview.maxChars, 50);
});

test("chatTail: 空消息与已包裹消息严格幂等", () => {
  const cfg = { tailEnabled: true, tailPrefix: "[VIP] ", tailSuffix: " ~" };

  assert.equal(applyDanmakuTail("", cfg), "");
  assert.equal(applyDanmakuTail("   \n\t ", cfg), "");
  assert.equal(applyDanmakuTail(null, cfg), "");

  // 仅空白前后缀时原样返回正文
  assert.equal(
    applyDanmakuTail("你好", { tailEnabled: true, tailPrefix: "   ", tailSuffix: "  " }),
    "你好"
  );

  // 已含完整前后缀：不再重复包裹
  assert.equal(applyDanmakuTail("[VIP] 你好 ~", cfg), "[VIP] 你好 ~");
  // 仅缺后缀：只补后缀
  assert.equal(applyDanmakuTail("[VIP] 你好", cfg), "[VIP] 你好 ~");
  // 仅缺前缀：只补前缀
  assert.equal(applyDanmakuTail("你好 ~", cfg), "[VIP] 你好 ~");

  // 多次连续调用完全幂等（含超长截断与对称符号场景）
  const symCfg = { tailEnabled: true, tailPrefix: "★", tailSuffix: "★" };
  for (const sample of ["普通弹幕", "🎉".repeat(60), "★已包裹★", "x".repeat(80)]) {
    const once1 = applyDanmakuTail(sample, cfg);
    assert.equal(applyDanmakuTail(once1, cfg), once1);
    const once2 = applyDanmakuTail(sample, symCfg);
    assert.equal(applyDanmakuTail(once2, symCfg), once2);
  }
});

test("chatTail: 豁免规则（+1 与福袋口令永久豁免；自动发送默认跳过、可选开启）", () => {
  const manualOnly = {
    tailEnabled: true,
    tailPrefix: "【粉】",
    tailSuffix: "~",
    tailApplyToAuto: false,
  };
  const includeAuto = { ...manualOnly, tailApplyToAuto: true };

  // 未开启总开关时一律不生效
  assert.equal(
    applyDanmakuTail("666", { ...includeAuto, tailEnabled: false }, { source: "manual" }),
    "666"
  );

  // 手动发送生效
  assert.equal(applyDanmakuTail("666", manualOnly, { source: "manual" }), "【粉】666~");

  // +1 与 lottery 无论 tailApplyToAuto 开闭均永久豁免
  for (const exemptSrc of ["plus1", "+1", "lottery", "auto-lottery"]) {
    assert.equal(shouldApplyTail(manualOnly, { source: exemptSrc }), false);
    assert.equal(shouldApplyTail(includeAuto, { source: exemptSrc }), false);
    assert.equal(applyDanmakuTail("口令666", includeAuto, { source: exemptSrc }), "口令666");
  }

  // 自动发送：tailApplyToAuto=false 时跳过，true 时生效
  for (const autoSrc of ["loop", "autoReply", "enterWelcome", "giftThanks", "auto"]) {
    assert.equal(applyDanmakuTail("欢迎", manualOnly, { source: autoSrc }), "欢迎");
    assert.equal(applyDanmakuTail("欢迎", includeAuto, { source: autoSrc }), "【粉】欢迎~");
  }

  // 显式 skipTail 元数据豁免
  assert.equal(
    applyDanmakuTail("原样", includeAuto, { source: "manual", meta: { skipTail: true } }),
    "原样"
  );
});

test("DanmakuTail: beforeSendHook 联动 chatSender 与手动输入 IME 严格豁免", async () => {
  const sender = createChatSender({ doc: null });
  const delivered = [];
  sender.registerSenderTier(10, "mock", async (text) => {
    delivered.push(text);
    return true;
  });

  const settings = {
    tailEnabled: true,
    tailPrefix: "【A】",
    tailSuffix: "!",
    tailApplyToAuto: false,
  };
  const ac = new AbortController();
  const cleanups = [];
  mountDanmakuTail({
    signal: ac.signal,
    chatSender: sender,
    getSettings: () => settings,
    onCleanup: (fn) => cleanups.push(fn),
  });

  assert.equal(danmakuTailModule.id, "danmaku-tail");
  assert.equal(danmakuTailModule.tab, "interact");
  assert.equal(danmakuTailModule.order, 25);

  await sender.sendChat("手发", { source: "manual", record: true });
  await sender.sendChat("跟发", { source: "plus1" });
  await sender.sendChat("抢福袋口令", { source: "lottery" });
  await sender.sendChat("循环消息", { source: "loop" });

  assert.deepEqual(delivered, ["【A】手发!", "跟发", "抢福袋口令", "循环消息"]);

  // 手动输入拦截器：IME isComposing === true 期间绝不拦截
  const sentCalls = [];
  const fakeEditor = {
    nodeType: 1,
    innerText: "中文拼音",
    matches: () => true,
    closest: () => fakeEditor,
  };
  const interceptor = createManualTailInterceptor({
    doc: null,
    getSettings: () => settings,
    chatSender: {
      sendChat: async (text, opts) => {
        sentCalls.push({ text, opts });
        return true;
      },
    },
  });

  let imePrevented = false;
  interceptor.onKeyDown({
    key: "Enter",
    isComposing: true,
    target: fakeEditor,
    preventDefault() {
      imePrevented = true;
    },
  });
  assert.equal(imePrevented, false);
  assert.equal(sentCalls.length, 0);

  // compositionstart..end 期间同样绝不拦截
  interceptor.onCompositionStart();
  interceptor.onKeyDown({
    key: "Enter",
    isComposing: false,
    target: fakeEditor,
    preventDefault() {
      imePrevented = true;
    },
  });
  assert.equal(imePrevented, false);
  assert.equal(sentCalls.length, 0);
  interceptor.onCompositionEnd();

  // 非 IME 正常 Enter 拦截并发送带小尾巴文本
  let normalPrevented = false;
  interceptor.onKeyDown({
    key: "Enter",
    isComposing: false,
    keyCode: 13,
    target: fakeEditor,
    preventDefault() {
      normalPrevented = true;
    },
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  assert.equal(normalPrevented, true);
  assert.equal(sentCalls.length, 1);
  assert.equal(sentCalls[0].text, "【A】中文拼音!");
  assert.equal(sentCalls[0].opts.record, true);
  assert.equal(sentCalls[0].opts.source, "manual");

  // 清理后 hook 彻底卸除
  ac.abort();
  cleanups.forEach((fn) => fn());
  delivered.length = 0;
  await sender.sendChat("清理后", { source: "manual" });
  assert.deepEqual(delivered, ["清理后"]);
});

test("ChatSendPro: Tier 1/2 注册优先级、Fiber→Paste 降级、表情支持、绝不补发 Enter 与卸载清理", async () => {
  assert.equal(chatSendProModule.id, "chat-send-pro");
  assert.equal(chatSendProModule.order, 4);
  assert.deepEqual(chatSendProModule.routes, ["room"]);

  const sender = createChatSender({ doc: null });
  sender.registerSenderTier(30, "legacy-slate-exec", async () => true);

  const ac = new AbortController();
  const cleanups = [];
  chatSendProModule.mount({
    chatSender: sender,
    signal: ac.signal,
    onCleanup: (fn) => cleanups.push(fn),
  });

  assert.deepEqual(
    sender.getSenderTiers().map((t) => [t.priority, t.name]),
    [
      [10, "react-fiber-setText"],
      [20, "slate-clipboard-paste"],
      [30, "legacy-slate-exec"],
    ]
  );

  // 1) Tier 1 Fiber setText 成功路径（验证点击 SVG 发送按钮且绝不派发 Enter keydown）
  const events = [];
  let btnDisabled = true;
  let editorText = "";
  const fakeSendBtn = {
    isConnected: true,
    classList: {
      contains: (c) => (c === "disable" ? btnDisabled : false),
    },
    dispatchEvent(evt) {
      events.push(`btn:${evt.type}`);
      return true;
    },
  };
  const fiberEditor = {
    nodeType: 1,
    isConnected: true,
    get innerText() {
      return editorText;
    },
    getClientRects: () => [{}],
    matches: () => false,
    focus() {},
    dispatchEvent(evt) {
      events.push(`editor:${evt.type}:${evt.key || ""}`);
      return true;
    },
    __reactProps$test: {
      setText(val) {
        editorText = val;
        btnDisabled = false;
      },
    },
  };
  const fakeDoc1 = {
    activeElement: null,
    querySelector(sel) {
      if (sel.includes("send-btn")) return fakeSendBtn;
      if (sel.includes("contenteditable") || sel.includes("editor-kit")) return fiberEditor;
      return null;
    },
  };

  const okTier1 = await sendViaReactFiber("你好主播", { doc: fakeDoc1, frameWaitMs: 5 });
  assert.equal(okTier1, true);
  assert.deepEqual(events, ["btn:click"]);
  assert.equal(
    events.some((e) => e.includes("keydown") || e.includes("Enter")),
    false
  );

  // 2) Tier 1 无 Fiber 时立即返回 false，降级至 Tier 2 ClipboardEvent paste（支持 [微笑] 表情）
  const events2 = [];
  let pastePayload = "";
  let pasteSettledImg = false;
  let pastePlain = "";
  let btn2Disabled = true;
  const fakeSendBtn2 = {
    isConnected: true,
    classList: {
      contains: (c) => (c === "disable" ? btn2Disabled : false),
    },
    dispatchEvent(evt) {
      events2.push(`btn:${evt.type}`);
      return true;
    },
  };
  const pasteEditor = {
    nodeType: 1,
    isConnected: true,
    get innerText() {
      return pastePlain;
    },
    getClientRects: () => [{}],
    matches: () => false,
    contains: () => false,
    querySelector: (s) => (s === "img" && pasteSettledImg ? { tagName: "IMG" } : null),
    querySelectorAll: (s) => (s === "img" && pasteSettledImg ? [{ tagName: "IMG" }] : []),
    focus() {
      fakeDoc2.activeElement = pasteEditor;
    },
    dispatchEvent(evt) {
      events2.push(`editor:${evt.type}`);
      if (evt.type === "paste") {
        pastePayload = evt.clipboardData?.getData?.("text/plain") || "";
        // 模拟抖音 Slate 将 [微笑] 渲染为 <img> 表情节点并保留剩余文字
        pastePlain = pastePayload.replace("[微笑]", "");
        pasteSettledImg = pastePayload.includes("[微笑]");
        btn2Disabled = false;
      }
      return true;
    },
  };
  const fakeDoc2 = {
    activeElement: null,
    querySelector(sel) {
      if (sel.includes("send-btn")) return fakeSendBtn2;
      if (sel.includes("contenteditable") || sel.includes("editor-kit")) return pasteEditor;
      return null;
    },
  };

  assert.equal(await sendViaReactFiber("666[微笑]", { doc: fakeDoc2, frameWaitMs: 5 }), false);
  const okTier2 = await sendViaSlatePaste("666[微笑]", { doc: fakeDoc2, frameWaitMs: 5 });
  assert.equal(okTier2, true);
  assert.equal(pastePayload, "666[微笑]");
  assert.deepEqual(events2, ["editor:paste", "btn:click"]);
  assert.equal(
    events2.some((e) => e.includes("keydown") || e.includes("Enter")),
    false
  );

  // 3) 卸载清理后 Tier 1/2 完整移除，保留 Tier 30
  ac.abort();
  cleanups.forEach((fn) => fn());
  assert.deepEqual(
    sender.getSenderTiers().map((t) => [t.priority, t.name]),
    [[30, "legacy-slate-exec"]]
  );
});

test("ChatSendPro: 缺陷 #3 回归 — ByteDance EditorKit 规避破坏性合成 paste 且失败前干净回滚 DOM", async () => {
  // 1) 编辑器类型检测：EditorKit vs 显式 Slate
  const aceEditorStub = {
    classList: { contains: (c) => c === "editor-kit-container" },
    querySelector: (s) => (s.includes(".ace-line") ? { className: "ace-line" } : null),
  };
  const explicitSlateStub = {
    classList: { contains: (c) => c === "editor-kit-container" },
    getAttribute: (k) => (k === "data-slate-editor" ? "true" : null),
    querySelector: () => null,
  };
  assert.equal(isByteDanceEditorKit(aceEditorStub), true);
  assert.equal(isByteDanceEditorKit(explicitSlateStub), false);

  // 2) ByteDance EditorKit 成功路径：不派发合成 ClipboardEvent("paste")，改走 execCommand 同步模型并支持连续覆写
  const ekEvents = [];
  const ekCommands = [];
  let ekText = "";
  let ekBtnDisabled = true;
  const ekSendBtn = {
    isConnected: true,
    classList: { contains: (c) => (c === "disable" ? ekBtnDisabled : false) },
    dispatchEvent(evt) {
      ekEvents.push(`btn:${evt.type}`);
      return true;
    },
  };
  const ekEditor = {
    nodeType: 1,
    isConnected: true,
    classList: { contains: (c) => c === "editor-kit-container" },
    get innerText() {
      return ekText;
    },
    getClientRects: () => [{}],
    matches: (s) => s.includes("editor-kit-container"),
    contains: () => false,
    querySelector: (s) => (s.includes(".ace-line") ? { className: "ace-line" } : null),
    querySelectorAll: () => [],
    focus() {
      ekDoc.activeElement = ekEditor;
    },
    dispatchEvent(evt) {
      ekEvents.push(`editor:${evt.type}`);
      return true;
    },
  };
  const ekDoc = {
    activeElement: null,
    querySelector(sel) {
      if (sel.includes("send-btn")) return ekSendBtn;
      if (sel.includes("contenteditable") || sel.includes("editor-kit")) return ekEditor;
      return null;
    },
    execCommand(cmd, _ui, val) {
      ekCommands.push(cmd);
      if (cmd === "insertText") {
        ekText = String(val ?? "");
        ekBtnDisabled = ekText.length === 0;
        return true;
      }
      if (cmd === "delete" || cmd === "undo") {
        ekText = "";
        ekBtnDisabled = true;
        return true;
      }
      return true;
    },
  };

  assert.equal(await sendViaSlatePaste("测试[微笑]", { doc: ekDoc, frameWaitMs: 5 }), true);
  assert.equal(ekText, "测试[微笑]");
  assert.equal(ekEvents.includes("editor:paste"), false, "EditorKit must NOT receive synthetic paste");
  assert.deepEqual(ekCommands, ["selectAll", "insertText"]);
  assert.deepEqual(ekEvents, ["btn:click"]);

  // 连续覆写必须干净替换，绝不出现 "测试[微笑]\n新文本A" 拼接污染
  assert.equal(await sendViaSlatePaste("新文本A", { doc: ekDoc, frameWaitMs: 5 }), true);
  assert.equal(ekText, "新文本A");
  assert.equal(ekText.includes("\n"), false);

  // 3) ByteDance EditorKit 发送按钮仍禁用时：返回 false 前立即回滚清空 DOM，零残留给 Tier 3
  ekText = "";
  ekBtnDisabled = true;
  const failCommands = [];
  const failDoc = {
    activeElement: null,
    querySelector(sel) {
      if (sel.includes("send-btn")) return ekSendBtn;
      if (sel.includes("contenteditable") || sel.includes("editor-kit")) return ekEditor;
      return null;
    },
    execCommand(cmd, _ui, val) {
      failCommands.push(cmd);
      if (cmd === "insertText") {
        ekText = String(val ?? "");
        // 模拟模型拒绝同步：按钮始终保持 .disable
        ekBtnDisabled = true;
        return true;
      }
      if (cmd === "undo" || cmd === "delete") {
        ekText = "";
        return true;
      }
      return true;
    },
  };
  ekEditor.focus = () => {
    failDoc.activeElement = ekEditor;
  };
  const okFailEk = await sendViaSlatePaste("被拒绝的文案", { doc: failDoc, frameWaitMs: 5 });
  assert.equal(okFailEk, false);
  assert.equal(ekText, "", "un-synced EditorKit DOM mutation must be rolled back before returning false");
  assert.ok(failCommands.includes("undo") || failCommands.includes("delete"));

  // 4) 标准 Slate 粘贴后若发送按钮仍禁用：降级返回 false 前立即回滚/清空未同步文本与表情节点
  let slateText = "";
  let slateImgs = [];
  const slateDisabledBtn = {
    isConnected: true,
    classList: { contains: (c) => c === "disable" },
    dispatchEvent() {
      throw new Error("disabled send button must not be clicked");
    },
  };
  const slateEditor = {
    nodeType: 1,
    isConnected: true,
    get innerText() {
      return slateText;
    },
    get textContent() {
      return slateText;
    },
    set textContent(v) {
      slateText = String(v ?? "");
    },
    getClientRects: () => [{}],
    matches: () => false,
    contains: () => false,
    querySelector: (s) => (s === "img" ? slateImgs[0] || null : null),
    querySelectorAll: (s) => (s === "img" ? slateImgs : []),
    focus() {
      slateDoc.activeElement = slateEditor;
    },
    dispatchEvent(evt) {
      if (evt.type === "paste") {
        slateText = evt.clipboardData?.getData?.("text/plain") || "";
        slateImgs = [
          {
            tagName: "IMG",
            remove() {
              slateImgs = [];
            },
          },
        ];
      }
      return true;
    },
  };
  const slateDoc = {
    activeElement: null,
    querySelector(sel) {
      if (sel.includes("send-btn")) return slateDisabledBtn;
      if (sel.includes("contenteditable") || sel.includes("editor-kit")) return slateEditor;
      return null;
    },
    // 模拟无 execCommand 时兜底节点清理依然彻底清空未同步 DOM 残留
  };

  const okSlateUnsynced = await sendViaSlatePaste("测试[微笑]", { doc: slateDoc, frameWaitMs: 5 });
  assert.equal(okSlateUnsynced, false);
  assert.equal(slateText, "", "un-synced Slate paste text must be cleaned before Tier 3 fallback");
  assert.equal(slateImgs.length, 0, "un-synced Slate paste emoji img must be removed");

  // 5) 直接校验 rollbackUnsyncedEditorMutation 清理 .ace-line leaf 兜底逻辑
  const leafNode = { textContent: "脏残留文本" };
  const dirtyAceEditor = {
    classList: { contains: (c) => c === "editor-kit-container" },
    get innerText() {
      return leafNode.textContent;
    },
    querySelector: (s) => (s.includes(".ace-line") ? {} : null),
    querySelectorAll: (s) => (s.includes("data-leaf") ? [leafNode] : []),
    focus() {},
  };
  rollbackUnsyncedEditorMutation(dirtyAceEditor, { activeElement: null });
  assert.equal(leafNode.textContent, "");
});

test("DanmakuTail: 外侧首尾空格幂等不双尾、skipTail 防二次挂钩、发送失败不锁死原生 Enter", async () => {
  // 1. 外侧空格（prefix 前导空格 / suffix 尾部空格）经 trim 后仍严格幂等，同时保留内侧分隔空格
  const edgeSpaceCfg = {
    tailEnabled: true,
    tailPrefix: "  【铁粉】 ",
    tailSuffix: " ～  ",
  };
  const once = applyDanmakuTail("主播666", edgeSpaceCfg, { source: "manual" });
  assert.equal(once, "【铁粉】 主播666 ～");
  assert.equal(applyDanmakuTail(once.trim(), edgeSpaceCfg, { source: "manual" }), once);

  // 2. 拦截器 + chatSender 联调：传入 meta: { skipTail: true }，外侧空格不双尾
  const delivered = [];
  const sender = createChatSender({ doc: null });
  sender.registerSenderTier(10, "mock", async (text) => {
    delivered.push(text);
    return true;
  });
  const ac = new AbortController();
  const cleanups = [];
  const fakeEditor = {
    nodeType: 1,
    innerText: "大家好",
    matches: () => true,
    closest: () => fakeEditor,
  };
  const fakeDoc = {
    addEventListener() {},
    removeEventListener() {},
  };
  mountDanmakuTail({
    doc: fakeDoc,
    signal: ac.signal,
    chatSender: sender,
    getSettings: () => edgeSpaceCfg,
    onCleanup: (fn) => cleanups.push(fn),
  });
  const interceptor = createManualTailInterceptor({
    doc: fakeDoc,
    signal: ac.signal,
    chatSender: sender,
    getSettings: () => edgeSpaceCfg,
  });
  let prevented = false;
  interceptor.onKeyDown({
    key: "Enter",
    isComposing: false,
    keyCode: 13,
    target: fakeEditor,
    preventDefault() {
      prevented = true;
    },
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  assert.equal(prevented, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(delivered, ["【铁粉】 大家好 ～"]);
  ac.abort();
  cleanups.forEach((fn) => fn());

  // 3. 无已注册发送 Tier 时直接放行原生 Enter（不 preventDefault）
  const emptySender = createChatSender({ doc: null });
  const passThroughInterceptor = createManualTailInterceptor({
    doc: null,
    chatSender: emptySender,
    getSettings: () => edgeSpaceCfg,
  });
  let emptyPrevented = false;
  passThroughInterceptor.onKeyDown({
    key: "Enter",
    isComposing: false,
    keyCode: 13,
    target: fakeEditor,
    preventDefault() {
      emptyPrevented = true;
    },
  });
  assert.equal(emptyPrevented, false);

  // 4. 发送失败时提示「小尾巴发送失败，再按回车将原样发送」，第二次 Enter 放行原生发送
  const errors = [];
  let failSend = true;
  const flakySender = createChatSender({ doc: null });
  flakySender.registerSenderTier(10, "flaky", async () => !failSend);
  const retryInterceptor = createManualTailInterceptor({
    doc: null,
    chatSender: flakySender,
    getSettings: () => edgeSpaceCfg,
    onError: (m) => errors.push(m),
  });
  let firstPrevented = false;
  retryInterceptor.onKeyDown({
    key: "Enter",
    isComposing: false,
    keyCode: 13,
    target: fakeEditor,
    preventDefault() {
      firstPrevented = true;
    },
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  assert.equal(firstPrevented, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(errors, ["小尾巴发送失败，再按回车将原样发送"]);

  // 用户再按回车（同一正文）：一次性放行原生 Enter，不锁死聊天
  let secondPrevented = false;
  retryInterceptor.onKeyDown({
    key: "Enter",
    isComposing: false,
    keyCode: 13,
    target: fakeEditor,
    preventDefault() {
      secondPrevented = true;
    },
  });
  assert.equal(secondPrevented, false);
});

test("ChatSendPro Tier 1: 严禁收集/盲调 onChange、严格限制 <= 4 跳 Fiber，且未解锁按钮时自动回滚 DOM", async () => {
  let onChangeCalls = 0;
  let farSetTextCalls = 0;
  let dirtyText = "";

  // 构造 6 跳 Fiber 链：hop 0..3 仅含 onChange，hop 5 含 setText（超过 4 跳上限应忽略）
  const hop5 = { memoizedProps: { setText() { farSetTextCalls += 1; } }, return: null };
  const hop4 = { memoizedProps: { onChange() { onChangeCalls += 1; } }, return: hop5 };
  const hop3 = { memoizedProps: { onChange() { onChangeCalls += 1; } }, return: hop4 };
  const hop2 = { memoizedProps: { onChange() { onChangeCalls += 1; } }, return: hop3 };
  const hop1 = { memoizedProps: { onChange() { onChangeCalls += 1; } }, return: hop2 };
  const hop0 = { memoizedProps: { onChange() { onChangeCalls += 1; } }, return: hop1 };

  const disabledBtn = {
    isConnected: true,
    classList: { contains: (c) => c === "disable" },
    dispatchEvent() {
      throw new Error("disabled button must not be clicked");
    },
  };
  const editorWithOnChangeOnly = {
    nodeType: 1,
    isConnected: true,
    get innerText() {
      return dirtyText;
    },
    set textContent(v) {
      dirtyText = String(v ?? "");
    },
    get textContent() {
      return dirtyText;
    },
    getClientRects: () => [{}],
    matches: () => false,
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    focus() {},
    __reactProps$onlyOnChange: {
      onChange() {
        onChangeCalls += 1;
      },
    },
    __reactFiber$chain: hop0,
  };
  const doc1 = {
    activeElement: null,
    querySelector(sel) {
      if (sel.includes("send-btn")) return disabledBtn;
      if (sel.includes("contenteditable") || sel.includes("editor-kit")) return editorWithOnChangeOnly;
      return null;
    },
  };

  assert.equal(await sendViaReactFiber("安全测试", { doc: doc1, frameWaitMs: 5 }), false);
  assert.equal(onChangeCalls, 0, "Tier 1 绝不可调用任何 onChange");
  assert.equal(farSetTextCalls, 0, "Tier 1 绝不可越过 4 跳 Fiber 边界");

  // 若 hop 1 的 setText 写入文本但发送按钮仍禁用，必须回滚未同步 DOM 再返回 false
  const editorDirty = {
    nodeType: 1,
    isConnected: true,
    get innerText() {
      return dirtyText;
    },
    set textContent(v) {
      dirtyText = String(v ?? "");
    },
    get textContent() {
      return dirtyText;
    },
    getClientRects: () => [{}],
    matches: () => false,
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => [],
    focus() {},
    __reactFiber$chain: {
      memoizedProps: {},
      return: {
        memoizedProps: {
          setText(v) {
            dirtyText = v;
          },
        },
        return: null,
      },
    },
  };
  const doc2 = {
    activeElement: null,
    querySelector(sel) {
      if (sel.includes("send-btn")) return disabledBtn;
      if (sel.includes("contenteditable") || sel.includes("editor-kit")) return editorDirty;
      return null;
    },
  };
  assert.equal(await sendViaReactFiber("未解锁文案", { doc: doc2, frameWaitMs: 5 }), false);
  assert.equal(dirtyText, "", "Tier 1 未解锁发送按钮时必须回滚 DOM 残留");
});

test("R-05c 回归: truncateUtf16Safe 按字形簇截断，绝不劈开 ZWJ / 肤色修饰符 / 国旗复合 emoji", () => {
  // 1. ZWJ 家庭 emoji (11 UTF-16 units)
  const zwjOut = applyDanmakuTail(
    "B".repeat(42) + "👨‍👩‍👧‍👦" + "C".repeat(5),
    { tailEnabled: true, tailPrefix: "", tailSuffix: "🎵" },
    { source: "manual" }
  );
  assert.equal(zwjOut, "B".repeat(42) + "🎵");
  assert.ok(zwjOut.length <= DANMAKU_MAX_CHARS);
  assert.equal(hasLoneSurrogate(zwjOut), false);
  assert.doesNotThrow(() => encodeURIComponent(zwjOut));
  assert.equal(applyDanmakuTail(zwjOut, { tailEnabled: true, tailPrefix: "", tailSuffix: "🎵" }), zwjOut);

  // 2. 肤色修饰符 emoji 👍🏽 (4 UTF-16 units)
  const skinOut = applyDanmakuTail(
    "D".repeat(43) + "👍🏽" + "E".repeat(5),
    { tailEnabled: true, tailPrefix: "👍🏽", tailSuffix: "" },
    { source: "manual" }
  );
  assert.equal(skinOut, "👍🏽" + "D".repeat(43));
  assert.ok(skinOut.length <= DANMAKU_MAX_CHARS);
  assert.equal(hasLoneSurrogate(skinOut), false);

  // 3. 国旗 emoji 🇨🇳 (4 UTF-16 units)
  const flagOut = applyDanmakuTail(
    "F".repeat(44) + "🇨🇳" + "G".repeat(5),
    { tailEnabled: true, tailPrefix: "", tailSuffix: "🇨🇳" },
    { source: "manual" }
  );
  assert.equal(flagOut, "F".repeat(44) + "🇨🇳");
  assert.ok(flagOut.length <= DANMAKU_MAX_CHARS);
  assert.equal(hasLoneSurrogate(flagOut), false);

  // 4. 前缀 / 后缀 15 UTF-16 码元截断同样不劈开复合字形簇
  assert.equal(normalizeTailPart("👨‍👩‍👧‍👦".repeat(3)), "👨‍👩‍👧‍👦");
  assert.equal(normalizeTailPart("👍🏽".repeat(5)), "👍🏽👍🏽👍🏽");
  assert.equal(normalizeTailPart("🇨🇳".repeat(5)), "🇨🇳🇨🇳🇨🇳");
});

test("V-05 回归: DanmakuTail 发送失败时安全恢复原稿 rawText（不覆盖用户新草稿），第二次 Enter 原样放行", async () => {
  const settings = { tailEnabled: true, tailPrefix: "★", tailSuffix: "～" };

  function makeEditorDoc(initialText) {
    let text = initialText;
    const doc = {
      activeElement: null,
      execCommand(cmd, _ui, val) {
        if (cmd === "selectAll") return true;
        if (cmd === "delete") {
          text = "";
          return true;
        }
        if (cmd === "insertText") {
          text = String(val ?? "");
          return true;
        }
        return false;
      },
      addEventListener() {},
      removeEventListener() {},
    };
    const editor = {
      nodeType: 1,
      isConnected: true,
      ownerDocument: doc,
      get innerText() {
        return text;
      },
      get textContent() {
        return text;
      },
      set textContent(v) {
        text = String(v ?? "");
      },
      getClientRects: () => [{}],
      getAttribute: (k) => (k === "contenteditable" ? "true" : null),
      matches: (s) => s.includes("contenteditable"),
      closest: () => editor,
      contains: () => false,
      querySelector: () => null,
      focus() {
        doc.activeElement = editor;
      },
      dispatchEvent: () => true,
    };
    return { doc, editor, getText: () => text, setText: (v) => { text = v; } };
  }

  // Case 1: Tier 3 失败后输入框残留 tailedText -> 必须恢复 rawText，且第二次 Enter 原样放行
  const env1 = makeEditorDoc("强制失败测试");
  const errors1 = [];
  const sender1 = createChatSender({ doc: env1.doc });
  sender1.registerSenderTier(10, "leaves-tailed", async (tailed) => {
    env1.setText(tailed);
    return false;
  });
  const ic1 = createManualTailInterceptor({
    doc: env1.doc,
    chatSender: sender1,
    getSettings: () => settings,
    onError: (m) => errors1.push(m),
  });
  let p1 = false;
  ic1.onKeyDown({
    key: "Enter",
    isComposing: false,
    keyCode: 13,
    target: env1.editor,
    preventDefault: () => { p1 = true; },
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  assert.equal(p1, true);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env1.getText(), "强制失败测试", "发送失败后输入框应恢复未加小尾巴的原稿");
  assert.deepEqual(errors1, ["小尾巴发送失败，再按回车将原样发送"]);

  let p2 = false;
  ic1.onKeyDown({
    key: "Enter",
    isComposing: false,
    keyCode: 13,
    target: env1.editor,
    preventDefault: () => { p2 = true; },
  });
  assert.equal(p2, false, "恢复原稿后第二次 Enter 必须一次性放行原生发送");

  // Case 2: Tier 1/2 回滚清空输入框（""）-> 同样恢复 rawText
  const env2 = makeEditorDoc("清空回滚测试");
  const sender2 = createChatSender({ doc: env2.doc });
  sender2.registerSenderTier(10, "clears-editor", async () => {
    env2.setText("");
    return false;
  });
  const ic2 = createManualTailInterceptor({
    doc: env2.doc,
    chatSender: sender2,
    getSettings: () => settings,
  });
  ic2.onKeyDown({
    key: "Enter",
    isComposing: false,
    keyCode: 13,
    target: env2.editor,
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env2.getText(), "清空回滚测试");

  // Case 3: 等待发送期间用户已改写为新草稿 -> 绝不覆盖用户新输入
  const env3 = makeEditorDoc("旧文案");
  const sender3 = createChatSender({ doc: env3.doc });
  sender3.registerSenderTier(10, "user-edits-during-send", async () => {
    env3.setText("用户刚打的新草稿");
    return false;
  });
  const ic3 = createManualTailInterceptor({
    doc: env3.doc,
    chatSender: sender3,
    getSettings: () => settings,
  });
  ic3.onKeyDown({
    key: "Enter",
    isComposing: false,
    keyCode: 13,
    target: env3.editor,
    preventDefault() {},
    stopPropagation() {},
    stopImmediatePropagation() {},
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(env3.getText(), "用户刚打的新草稿");
});
