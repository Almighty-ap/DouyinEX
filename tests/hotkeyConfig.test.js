import test from "node:test";
import assert from "node:assert/strict";
import {
  DOUYIN_NATIVE_HOTKEYS,
  DEFAULT_HOTKEYS,
  normalizeHotkeyCombo,
  parseHotkeyCombo,
  isDouyinNativeCollision,
  validateDefaultHotkeys,
  normalizeHotkeyOverrides,
  resolveEffectiveBindings,
  detectHotkeyConflicts,
  buildCleanPurifyCss,
  isLotteryShortTouchNode,
  syncShortTouchVisibility,
  PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR,
  isProtectedRoomInfoBarSlot,
  isPlayerTopRightActivityBadge,
  syncPlayerTopRightBadges,
  isProtectedRoomContent,
  classifyPassiveLoginPrompt,
  classifyCloseJumpOverlay,
  findCloseJumpCancelButton,
} from "../src/lib/hotkeyConfig.js";
import { createRegistry } from "../src/core/registry.js";
import { createHotkeyManager } from "../src/core/hotkey.js";
import { createEventBus, EVENTS } from "../src/core/eventBus.js";
import { createStorage, createMemoryBackend } from "../src/core/storage.js";
import cleanPurifyModule from "../src/packages/CleanPurify/module.js";
import { mountCleanPurify } from "../src/packages/CleanPurify/CleanPurify.js";
import disableCloseJumpModule from "../src/packages/DisableCloseJump/module.js";
import hotkeySettingsModule from "../src/packages/HotkeySettings/module.js";
import {
  applyHotkeyOverrides,
  collectAllActiveHotkeys,
  mountHotkeySettings,
} from "../src/packages/HotkeySettings/HotkeySettings.js";

// ==================== 轻量纯 Node Mock DOM（零外部依赖） ====================

function createEl(tag, attrs = {}, children = []) {
  const attrMap = { ...attrs };
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: attrMap.id || "",
    className: attrMap.class || attrMap.className || "",
    value: typeof attrMap.value === "string" ? attrMap.value : "",
    style: { ...(attrMap.style || {}) },
    attributes: attrMap,
    children: [],
    parentElement: null,
    isConnected: true,
    matches: () => false,
    _text: typeof attrMap.text === "string" ? attrMap.text : "",
    get textContent() {
      if (this.children.length === 0) return this._text;
      return (this._text ? [this._text] : [])
        .concat(this.children.map((c) => c.textContent))
        .join(" ");
    },
    getAttribute(name) {
      if (name === "id") return this.id || null;
      if (name === "class") return this.className || null;
      return name in this.attributes ? String(this.attributes[name]) : null;
    },
    setAttribute(name, val) {
      this.attributes[name] = String(val);
      if (name === "id") this.id = String(val);
      if (name === "class") this.className = String(val);
    },
    removeAttribute(name) {
      delete this.attributes[name];
      if (name === "id") this.id = "";
      if (name === "class") this.className = "";
    },
  };

  for (const child of children) {
    if (!child) continue;
    child.parentElement = el;
    el.children.push(child);
  }
  return el;
}

// ==================== 1. 快捷键规范化、默认 Alt+* 零碰撞与冲突检测 ====================

test("normalizeHotkeyCombo / parseHotkeyCombo 正确规范化修饰键顺序与主键", () => {
  assert.equal(normalizeHotkeyCombo("alt + p"), "Alt+P");
  assert.equal(normalizeHotkeyCombo("shift+ctrl+KeyS"), "Ctrl+Shift+S");
  assert.equal(normalizeHotkeyCombo("option + Digit1"), "Alt+1");
  assert.equal(normalizeHotkeyCombo("cmd + left"), "Meta+ArrowLeft");
  assert.equal(normalizeHotkeyCombo("esc"), "Escape");
  assert.equal(normalizeHotkeyCombo(" "), "Space");
  assert.equal(normalizeHotkeyCombo("Alt+Shift"), "");
  assert.equal(normalizeHotkeyCombo(""), "");
  assert.equal(normalizeHotkeyCombo(null), "");

  // v0.2.3 回归：Plus 键规范化与解析严格幂等
  assert.equal(normalizeHotkeyCombo("+"), "Plus");
  assert.equal(normalizeHotkeyCombo("ctrl+plus"), "Ctrl+Plus");
  assert.equal(normalizeHotkeyCombo("Ctrl++"), "Ctrl+Plus");
  assert.equal(normalizeHotkeyCombo("Ctrl + +"), "Ctrl+Plus");
  assert.equal(normalizeHotkeyCombo("Ctrl+NumpadAdd"), "Ctrl+Plus");
  assert.equal(normalizeHotkeyCombo(normalizeHotkeyCombo("ctrl+plus")), "Ctrl+Plus");
  assert.deepEqual(parseHotkeyCombo("ctrl+plus"), {
    valid: true,
    normalized: "Ctrl+Plus",
    modifiers: ["Ctrl"],
    key: "Plus",
    hasModifier: true,
  });

  const parsed = parseHotkeyCombo("ctrl+alt+KeyQ");
  assert.deepEqual(parsed, {
    valid: true,
    normalized: "Ctrl+Alt+Q",
    modifiers: ["Ctrl", "Alt"],
    key: "Q",
    hasModifier: true,
  });
});

test("DEFAULT_HOTKEYS 全部采用安全 Alt+* 组合，与抖音原生单键及彼此零碰撞", () => {
  const expected = {
    "dyex:panel-toggle": "Alt+P",
    "dyex:toggle-web-full": "Alt+W",
    "dyex:toggle-fullscreen": "Alt+F",
    "dyex:apply-quality": "Alt+Q",
    "dyex:sync-live": "Alt+R",
    "dyex:toggle-mute": "Alt+M",
    "dyex:toggle-simple-mode": "Alt+D",
  };

  assert.equal(DEFAULT_HOTKEYS.length, 7);
  for (const spec of DEFAULT_HOTKEYS) {
    assert.equal(spec.defaultKey, expected[spec.id]);
    assert.ok(spec.defaultKey.startsWith("Alt+"), `${spec.id} 默认键应为 Alt+*`);
    assert.equal(isDouyinNativeCollision(spec.defaultKey).collides, false);
  }

  const report = validateDefaultHotkeys(DEFAULT_HOTKEYS);
  assert.equal(report.ok, true);
  assert.deepEqual(report.errors, []);

  // 抖音原生单键必须被识别为碰撞（含 C3 实测确认的 R / U / D / G）
  for (const c3Key of ["R", "U", "D", "G"]) {
    assert.ok(
      DOUYIN_NATIVE_HOTKEYS.includes(c3Key),
      `DOUYIN_NATIVE_HOTKEYS 必须包含 C3 原生单键 ${c3Key}`
    );
    const hit = isDouyinNativeCollision(c3Key.toLowerCase());
    assert.equal(hit.collides, true, `单键 ${c3Key} 必须触发原生快捷键冲突告警`);
    assert.equal(hit.nativeKey, c3Key);
    assert.ok(hit.reason.includes(c3Key));
    assert.equal(isDouyinNativeCollision(`Alt+${c3Key}`).collides, false);
  }

  for (const nativeKey of DOUYIN_NATIVE_HOTKEYS) {
    const res = isDouyinNativeCollision(nativeKey);
    assert.equal(res.collides, true, `原生键 ${nativeKey} 必须触发冲突警告`);
    assert.equal(res.nativeKey, nativeKey);
  }
  assert.equal(isDouyinNativeCollision("Alt+M").collides, false);
  assert.equal(isDouyinNativeCollision("Ctrl+Space").collides, false);

  // resolveEffectiveBindings 应对用户改键为 R/U/D/G 标记 nativeCollision 警告
  const warnedBindings = resolveEffectiveBindings(DEFAULT_HOTKEYS, {
    "dyex:sync-live": "r",
    "dyex:toggle-simple-mode": "D",
    "dyex:toggle-web-full": "u",
    "dyex:panel-toggle": "g",
  });
  for (const [id, key] of [
    ["dyex:sync-live", "R"],
    ["dyex:toggle-simple-mode", "D"],
    ["dyex:toggle-web-full", "U"],
    ["dyex:panel-toggle", "G"],
  ]) {
    const entry = warnedBindings.find((b) => b.id === id);
    assert.equal(entry.combo, key);
    assert.equal(entry.nativeCollision.collides, true);
    assert.equal(entry.nativeCollision.nativeKey, key);
  }
});

test("normalizeHotkeyOverrides 清洗非法键与原型污染键，并保留空字符串表示清除禁用", () => {
  const malicious = JSON.parse(
    '{"__proto__":"Alt+X","constructor":"Alt+Y","dyex:panel-toggle":"alt + k","dyex:toggle-mute":"","bad-only-mod":"Ctrl+Alt"}'
  );
  const clean = normalizeHotkeyOverrides(malicious);
  assert.deepEqual(clean, {
    "dyex:panel-toggle": "Alt+K",
    "dyex:toggle-mute": "",
  });
  assert.equal(Object.prototype.hasOwnProperty.call(clean, "__proto__"), false);
  assert.equal(Object.prototype.hasOwnProperty.call(clean, "constructor"), false);
});

test("resolveEffectiveBindings 与 detectHotkeyConflicts 准确识别改键冲突与已禁用项", () => {
  const resolved = resolveEffectiveBindings(DEFAULT_HOTKEYS, {
    "dyex:toggle-mute": "Alt+P", // 与 dyex:panel-toggle 冲突
    "dyex:sync-live": "", // 已清除禁用
  });

  const mute = resolved.find((b) => b.id === "dyex:toggle-mute");
  const sync = resolved.find((b) => b.id === "dyex:sync-live");
  assert.equal(mute.combo, "Alt+P");
  assert.equal(mute.isOverridden, true);
  assert.equal(sync.combo, "");
  assert.equal(sync.isDisabled, true);

  const conflicts = detectHotkeyConflicts(resolved);
  assert.equal(conflicts.hasConflicts, true);
  assert.deepEqual(conflicts.byCombo["Alt+P"], ["dyex:panel-toggle", "dyex:toggle-mute"]);
  assert.deepEqual(conflicts.byId["dyex:panel-toggle"], ["dyex:toggle-mute"]);
  assert.deepEqual(conflicts.byId["dyex:toggle-mute"], ["dyex:panel-toggle"]);
  assert.equal(conflicts.byId["dyex:sync-live"], undefined);
});

// ==================== 2. BUG-1 #ShortTouchLayout 与 CleanPurify CSS 构造 ====================

test("BUG-1: buildCleanPurifyCss 在 autoLottery=true 时绝不整块隐藏 #ShortTouchLayout，且 simpleMode 联动隐藏 #BottomLayout", () => {
  const cssWithoutLottery = buildCleanPurifyCss({
    simpleMode: true,
    autoLottery: false,
    hideGiftBar: false,
  });
  assert.ok(cssWithoutLottery.includes("#ShortTouchLayout"), "关闭自动抢福袋时应隐藏 #ShortTouchLayout");
  assert.ok(cssWithoutLottery.includes("#BottomLayout"), "开启 simpleMode 应同步隐藏 #BottomLayout 底部礼物栏");
  assert.ok(
    cssWithoutLottery.includes('[data-e2e="gifts-container"]'),
    "开启 simpleMode 应同步隐藏 [data-e2e=\"gifts-container\"]"
  );

  const cssWithLottery = buildCleanPurifyCss({
    simpleMode: true,
    autoLottery: true,
    hideGiftBar: false,
  });
  assert.equal(
    cssWithLottery.includes("#ShortTouchLayout"),
    false,
    "开启自动抢福袋时绝不可整块隐藏 #ShortTouchLayout"
  );
  assert.ok(cssWithLottery.includes("#BottomLayout"), "开启 simpleMode + autoLottery 仍应隐藏 #BottomLayout");
  assert.ok(cssWithLottery.includes("#EcmoCardLayout"), "仍应隐藏小黄车/活动卡片");

  assert.equal(buildCleanPurifyCss({ simpleMode: false, autoLottery: true }), "");
});

test("CleanPurify: hideGiftEffects 与 simpleMode 对礼物特效固定使用 visibility:hidden（绝不用 display:none）", () => {
  for (const cfg of [{ hideGiftEffects: true }, { simpleMode: true, autoLottery: true }]) {
    const css = buildCleanPurifyCss(cfg);
    assert.ok(css.includes("#GiftEffectLayout"));
    assert.ok(css.includes("#GiftTrayLayout"));
    assert.ok(css.includes("visibility: hidden !important;"));
    assert.ok(css.includes("pointer-events: none !important;"));

    // 提取包含 #GiftEffectLayout 的规则块，确认绝不含 display: none
    const giftBlock = css.split(/\n\n+/).find((block) => block.includes("#GiftEffectLayout"));
    assert.ok(giftBlock);
    assert.equal(/display\s*:\s*none/i.test(giftBlock), false, "礼物特效绝不可用 display: none");
  }
});

test("CleanPurify: 全部子开关支持在 simpleMode=false 下独立生效且零随机哈希类名", () => {
  const giftBar = buildCleanPurifyCss({ simpleMode: false, hideGiftBar: true });
  assert.ok(giftBar.includes("#BottomLayout"));
  assert.ok(giftBar.includes('[data-e2e="gifts-container"]'));
  assert.equal(giftBar.includes("#GiftEffectLayout"), false, "单独开 hideGiftBar 不应误关礼物特效");
  assert.equal(giftBar.includes("#ShortTouchLayout"), false, "单独开 hideGiftBar 不应隐藏短触区");

  const simpleOffAll = buildCleanPurifyCss({ simpleMode: false, hideGiftBar: false });
  assert.equal(simpleOffAll.includes("#BottomLayout"), false);

  const dynBg = buildCleanPurifyCss({ hideDynamicBg: true });
  assert.ok(dynBg.includes("#DynamicBackgroundLayout"));

  const pkAct = buildCleanPurifyCss({ hidePkAndActivity: true });
  assert.ok(pkAct.includes("#EcmoCardLayout"));
  assert.ok(pkAct.includes('[data-e2e*="pk-progress" i]'));

  const topNav = buildCleanPurifyCss({ hideTopNavNotice: true });
  assert.ok(topNav.includes("#douyin-header"));
  assert.ok(topNav.includes("red-dot"));

  // 确认零历史随机 Webpack 哈希类名
  const allCss = buildCleanPurifyCss({
    simpleMode: true,
    hideGiftBar: true,
    hideGiftEffects: true,
    hideDynamicBg: true,
    hidePkAndActivity: true,
    hideTopNavNotice: true,
  });
  const hashedClasses = ["dVxrjT_h", "LMUtLyr9", "ycjwPFJI", "VWPnhGkt", "qR53KhLu", "KH9DQgyz"];
  for (const cls of hashedClasses) {
    assert.equal(allCss.includes(cls), false, `CSS 不应包含随机哈希类名 ${cls}`);
  }
});

test("BUG-1: syncShortTouchVisibility 在 simpleMode + autoLottery 同开时仅隐藏非福袋卡片并支持还原", () => {
  const promoCard = createEl("div", { class: "promo-card" }, [
    createEl("img", { alt: "优惠券" }),
    createEl("span", { text: "限时商品 03:00" }),
  ]);
  const luckyCard = createEl("div", { role: "button", class: "short-touch-item" }, [
    createEl("img", { alt: "福袋" }),
    createEl("span", { text: "02:30" }),
  ]);
  const wrapper = createEl("div", { class: "short-touch-list" }, [promoCard, luckyCard]);
  const root = createEl("div", { id: "ShortTouchLayout" }, [wrapper]);

  assert.equal(isLotteryShortTouchNode(promoCard), false);
  assert.equal(isLotteryShortTouchNode(luckyCard), true);

  const hiddenSet = new Set();
  syncShortTouchVisibility(root, { simpleMode: true, autoLottery: true, hiddenSet });
  assert.equal(promoCard.style.display, "none");
  assert.notEqual(luckyCard.style.display, "none");

  syncShortTouchVisibility(root, { simpleMode: false, autoLottery: true, hiddenSet });
  assert.equal(promoCard.style.display, "");
  assert.equal(hiddenSet.size, 0);
});

// ==================== 3. F036 protectedRoomContent 守卫与被动登录提示分类器 ====================

test("protectedRoomContent 严格阻止触碰 video、控制栏、公屏、面板、主动登录与 CAPTCHA", () => {
  // 1. <video> 及其外层包装
  const video = createEl("video");
  const playerWrapper = createEl("div", { class: "login-banner" }, [video]);
  assert.equal(isProtectedRoomContent(video).protected, true);
  assert.equal(isProtectedRoomContent(playerWrapper).protected, true);

  // 2. #PlayerControlLayout 及其子节点
  const ctrlInner = createEl("div", { text: "登录后解锁高清" });
  const ctrlLayout = createEl("div", { id: "PlayerControlLayout" }, [ctrlInner]);
  assert.equal(isProtectedRoomContent(ctrlLayout).protected, true);
  assert.equal(isProtectedRoomContent(ctrlInner).protected, true);

  // 3. #chatroom 及其内部弹幕
  const chatMsg = createEl("div", { text: "登录后发弹幕 暂不登录" });
  const chatroom = createEl("div", { id: "chatroom" }, [chatMsg]);
  assert.equal(isProtectedRoomContent(chatroom).protected, true);
  assert.equal(isProtectedRoomContent(chatMsg).protected, true);

  // 4. 插件面板
  const panelHost = createEl("div", { id: "dyex-panel-host" });
  assert.equal(isProtectedRoomContent(panelHost).protected, true);

  // 5. CAPTCHA / 安全验证弹窗（文案与 iframe）
  const captchaDialog = createEl("div", { role: "dialog" }, [
    createEl("div", { text: "请完成安全验证，向右滑动拼图" }),
    createEl("button", { text: "关闭" }),
  ]);
  assert.equal(isProtectedRoomContent(captchaDialog).protected, true);
  assert.equal(isProtectedRoomContent(captchaDialog).reason, "captcha-or-verification");
  assert.equal(classifyPassiveLoginPrompt(captchaDialog).action, "ignore");

  const captchaIframeWrap = createEl("div", { role: "dialog" }, [
    createEl("iframe", { src: "https://verify.snssdk.com/captcha/index.html" }),
  ]);
  assert.equal(isProtectedRoomContent(captchaIframeWrap).protected, true);

  // 6. 用户主动触发的登录弹窗（时间窗口 / 显式标记 / 正在输入 / 完整账号登录表单）
  const nudgeModal = createEl("div", { role: "dialog" }, [
    createEl("div", { text: "登录后畅享蓝光画质" }),
    createEl("button", { text: "立即登录" }),
    createEl("button", { text: "暂不登录" }),
  ]);
  assert.equal(
    classifyPassiveLoginPrompt(nudgeModal, { userTriggeredLogin: true }).action,
    "ignore"
  );
  assert.equal(
    classifyPassiveLoginPrompt(nudgeModal, { lastLoginClickAt: 10000, now: 20000 }).action,
    "ignore"
  );
  assert.equal(
    classifyPassiveLoginPrompt(nudgeModal, { hasFocusedInput: true }).action,
    "ignore"
  );

  // 含手机号/验证码输入框的完整主动登录弹窗（即便超时也保守豁免）
  const fullAuthModal = createEl("div", { role: "dialog" }, [
    createEl("div", { text: "登录抖音解锁高清画质 验证码登录 密码登录" }),
    createEl("input", { type: "tel", placeholder: "请输入手机号" }),
    createEl("button", { "aria-label": "关闭", text: "×" }),
  ]);
  assert.equal(classifyPassiveLoginPrompt(fullAuthModal).action, "ignore");
  assert.equal(classifyPassiveLoginPrompt(fullAuthModal).protected, true);
});

test("classifyPassiveLoginPrompt 放行并温和关闭真正的被动登录引导浮窗与横幅", () => {
  const loginCta = createEl("button", { text: "立即登录" });
  const dismissBtn = createEl("button", { text: "暂不登录" });
  const passivePopup = createEl("div", { role: "dialog", class: "login-guide-popup" }, [
    createEl("p", { text: "登录后解锁更高清画质与弹幕互动" }),
    loginCta,
    dismissBtn,
  ]);

  const resPopup = classifyPassiveLoginPrompt(passivePopup, { lastLoginClickAt: 0, now: 60000 });
  assert.equal(resPopup.protected, false);
  assert.equal(resPopup.isPassiveLoginPrompt, true);
  assert.equal(resPopup.action, "click-close");
  assert.equal(resPopup.closeButton, dismissBtn, "绝不可误点立即登录 CTA，应精准命中暂不登录");

  const passiveBanner = createEl("div", { "data-e2e": "login-guide-banner" }, [
    createEl("span", { text: "游客模式观看中，登录享受高清画质" }),
    createEl("button", { text: "立即登录" }),
  ]);
  const resBanner = classifyPassiveLoginPrompt(passiveBanner);
  assert.equal(resBanner.protected, false);
  assert.equal(resBanner.action, "hide-banner");
});

// ==================== 4. F030 下播自动跳房倒计时浮层语义分类器 ====================

test("classifyCloseJumpOverlay 精准识别下播倒计时跳转浮层并匹配取消按钮（忽略立即进入与公屏消息）", () => {
  const enterNextBtn = createEl("button", { text: "立即进入" });
  const cancelBtn = createEl("button", { text: "取消" });
  const overlay = createEl("div", { role: "dialog" }, [
    createEl("div", { text: "本场直播已结束，5秒后进入下一个直播间" }),
    enterNextBtn,
    cancelBtn,
  ]);

  const res1 = classifyCloseJumpOverlay(overlay);
  assert.equal(res1.matched, true);
  assert.equal(res1.countdownSeconds, 5);
  assert.equal(res1.cancelButton, cancelBtn);

  // 变体：「即将跳转」+「暂不跳转」
  const stayBtn = createEl("div", { role: "button", text: "暂不跳转" });
  const overlay2 = createEl("div", {}, [
    createEl("span", { text: "即将跳转至推荐直播间 3s" }),
    stayBtn,
  ]);
  const res2 = classifyCloseJumpOverlay(overlay2);
  assert.equal(res2.matched, true);
  assert.equal(res2.countdownSeconds, 3);
  assert.equal(res2.cancelButton, stayBtn);

  // 变体：「自动切换」+ aria-label="关闭"
  const closeIcon = createEl("button", { "aria-label": "关闭弹窗", text: "×" });
  const overlay3 = createEl("div", {}, [
    createEl("span", { text: "主播已下播，将为你自动切换其他直播间" }),
    closeIcon,
  ]);
  const res3 = classifyCloseJumpOverlay(overlay3);
  assert.equal(res3.matched, true);
  assert.equal(res3.cancelButton, closeIcon);
  assert.equal(findCloseJumpCancelButton(overlay3), closeIcon);

  // 公屏里有人发送“即将跳转”绝不能误触
  const fakeChatItem = createEl("div", { class: "webcast-chatroom___item" }, [
    createEl("span", { text: "即将跳转 5秒后进入 取消" }),
    createEl("button", { text: "取消" }),
  ]);
  createEl("div", { id: "chatroom" }, [fakeChatItem]);
  assert.equal(classifyCloseJumpOverlay(fakeChatItem).matched, false);

  // 福袋弹窗绝不能误触
  const lotteryModal = createEl("div", { role: "dialog" }, [
    createEl("div", { text: "参与条件 5秒后进入开奖 福袋口令" }),
    createEl("button", { text: "关闭" }),
  ]);
  assert.equal(classifyCloseJumpOverlay(lotteryModal).matched, false);
});

// ==================== 5. 模块注册表取代与 HotkeySettings 管理器联动回归 ====================

test("CleanPurify 互斥取代 legacy-clean-mode 且 HotkeySettings 与 hotkey 管理器完整协同", () => {
  const legacyCleanStub = {
    id: "legacy-clean-mode",
    name: "旧简洁模式",
    tab: "player",
    order: 40,
    routes: ["room"],
    settings: {
      simpleMode: { type: "boolean", default: false },
      hideGiftBar: { type: "boolean", default: false },
      simpleRestore: { type: "any", default: null },
    },
  };
  const externalHotkeyStub = {
    id: "camera-capture-stub",
    name: "截图",
    tab: "player",
    order: 38,
    routes: ["room"],
    hotkeys: [
      { id: "camera:screenshot", defaultKey: "Alt+S", label: "直播画面截图", handler: () => {} },
    ],
  };

  const registry = createRegistry([
    legacyCleanStub,
    cleanPurifyModule,
    disableCloseJumpModule,
    hotkeySettingsModule,
    externalHotkeyStub,
  ]);

  assert.equal(registry.isActive("clean-purify"), true);
  assert.equal(registry.isPreempted("legacy-clean-mode"), true);
  assert.equal(registry.isActive("disable-close-jump"), true);
  assert.equal(registry.isActive("hotkey-settings"), true);
  assert.equal(registry.getModule("hotkey-settings").persist, true);

  // 注册所有活跃快捷键并应用持久化改键覆盖（含跨包快捷键 Alt+S）
  const hk = createHotkeyManager({ isFocused: () => true });
  for (const spec of registry.getHotkeys()) {
    hk.register({
      id: spec.id,
      defaultKey: spec.defaultKey,
      combo: spec.defaultKey,
      label: spec.label,
      description: spec.description,
      handler: () => {},
    });
  }

  const fakeCtx = {
    registry,
    hotkey: hk,
    getSettings: () => ({
      hotkeyOverrides: {
        "dyex:panel-toggle": "Alt+K",
        "camera:screenshot": "Alt+K", // 故意制造跨包冲突
        "dyex:toggle-mute": "", // 清除禁用
      },
    }),
  };

  applyHotkeyOverrides(fakeCtx);
  const all = collectAllActiveHotkeys(fakeCtx);
  assert.equal(all.length, 8); // 7 内置 + 1 跨包

  const panelHk = all.find((x) => x.id === "dyex:panel-toggle");
  const shotHk = all.find((x) => x.id === "camera:screenshot");
  const muteHk = all.find((x) => x.id === "dyex:toggle-mute");
  assert.equal(panelHk.combo, "Alt+K");
  assert.equal(shotHk.combo, "Alt+K");
  assert.equal(muteHk.combo, "");

  assert.deepEqual(hk.findConflicts("Alt+K", "dyex:panel-toggle"), ["camera:screenshot"]);
  assert.deepEqual(hk.getAllConflicts(), {
    "Alt+K": ["dyex:panel-toggle", "camera:screenshot"],
  });
});

test("回归：mountHotkeySettings 与 ROUTE_CHANGE 严格保留 settingKey 绑定的自定义/清空快捷键（不覆写为 defaultKey）", () => {
  const playbackStub = {
    id: "playback-control-stub",
    name: "播放控制",
    tab: "player",
    order: 20,
    routes: ["room"],
    settings: {
      hotkeyRecallBack: { type: "string", default: "Alt+ArrowLeft" },
      hotkeyRecallForward: { type: "string", default: "Alt+ArrowRight" },
    },
    hotkeys: [
      {
        id: "playback-control:recall-back",
        defaultKey: "Alt+ArrowLeft",
        settingKey: "hotkeyRecallBack",
        label: "直播回看后退",
        handler: () => {},
      },
      {
        id: "playback-control:recall-forward",
        defaultKey: "Alt+ArrowRight",
        settingKey: "hotkeyRecallForward",
        label: "直播回看前进",
        handler: () => {},
      },
    ],
  };

  const registry = createRegistry([hotkeySettingsModule, playbackStub]);
  const storage = createStorage({
    backend: createMemoryBackend(),
    schema: registry.getSettingsSchema(),
  });
  // 用户已通过 settingKey 自定义回退键为 Ctrl+ArrowLeft、并清空前进键，且 hotkeyOverrides 为空
  storage.setSetting("hotkeyRecallBack", "Ctrl+ArrowLeft");
  storage.setSetting("hotkeyRecallForward", "");
  assert.deepEqual(storage.getSettings().hotkeyOverrides, {});

  // 1. liveList 尚未填充时 collectAllActiveHotkeys 也应读到 settingKey 值
  const preList = collectAllActiveHotkeys({
    registry,
    hotkey: { getBindings: () => [] },
    getSettings: () => storage.getSettings(),
  });
  assert.equal(preList.find((x) => x.id === "playback-control:recall-back").combo, "Ctrl+ArrowLeft");
  assert.equal(preList.find((x) => x.id === "playback-control:recall-forward").combo, "");

  // 2. 模拟 main.js:96-113 按 settingKey 初始化注册快捷键
  const hk = createHotkeyManager({ isFocused: () => true });
  for (const spec of registry.getHotkeys()) {
    const savedCombo = spec.settingKey ? storage.getSettings()[spec.settingKey] : undefined;
    hk.register({
      id: spec.id,
      combo: savedCombo !== undefined ? savedCombo : spec.defaultKey,
      defaultKey: spec.defaultKey,
      label: spec.label,
      handler: () => {},
    });
  }

  const bus = createEventBus();
  const ac = new AbortController();
  const scheduled = [];
  const ctx = {
    registry,
    hotkey: hk,
    eventBus: bus,
    signal: ac.signal,
    getSettings: () => storage.getSettings(),
    setSetting: (k, v) => storage.setSetting(k, v),
    onSettingChange: (fn) => storage.onSettingChange(fn),
    setTimeout: (fn) => {
      scheduled.push(fn);
      return scheduled.length;
    },
  };

  // 3. mountHotkeySettings 不得把 Ctrl+ArrowLeft 或 "" 覆写回默认键
  mountHotkeySettings(ctx);
  let byId = new Map(hk.getBindings().map((b) => [b.id, b.combo]));
  assert.equal(byId.get("playback-control:recall-back"), "Ctrl+ArrowLeft");
  assert.equal(byId.get("playback-control:recall-forward"), "");

  // 4. 非房间路由变更不触发无意义的 200ms 延迟重绑，仅房间路由触发
  bus.emit(EVENTS.ROUTE_CHANGE, { route: { type: "non-room", isRoom: false, key: "non-room:www" } });
  assert.equal(scheduled.length, 0);

  // 切房触发 ROUTE_CHANGE 延迟补齐后同样不得覆写
  bus.emit(EVENTS.ROUTE_CHANGE, { route: { type: "room", isRoom: true, webRid: "999" } });
  assert.equal(scheduled.length, 1);
  scheduled[0]();
  byId = new Map(hk.getBindings().map((b) => [b.id, b.combo]));
  assert.equal(byId.get("playback-control:recall-back"), "Ctrl+ArrowLeft");
  assert.equal(byId.get("playback-control:recall-forward"), "");

  // 5. 先重置 settingKey 再清空 hotkeyOverrides，同步触发 onSettingChange 后精准还原默认键
  storage.setSetting("hotkeyRecallBack", "Alt+ArrowLeft");
  storage.setSetting("hotkeyRecallForward", "Alt+ArrowRight");
  storage.setSetting("hotkeyOverrides", {});
  byId = new Map(hk.getBindings().map((b) => [b.id, b.combo]));
  assert.equal(byId.get("playback-control:recall-back"), "Alt+ArrowLeft");
  assert.equal(byId.get("playback-control:recall-forward"), "Alt+ArrowRight");

  ac.abort();
});

test("v0.2.3 回归：内部 CLEAN_*_CSS 常量不再对外导出", async () => {
  const mod = await import("../src/lib/hotkeyConfig.js");
  for (const name of [
    "CLEAN_GIFT_BAR_CSS",
    "CLEAN_GIFT_EFFECTS_CSS",
    "CLEAN_DYNAMIC_BG_CSS",
    "CLEAN_PK_AND_ACTIVITY_CSS",
    "CLEAN_PLAYER_TOP_RIGHT_BADGES_CSS",
    "CLEAN_SHORT_TOUCH_CSS",
    "CLEAN_TOP_NAV_NOTICE_CSS",
  ]) {
    assert.equal(name in mod, false, `${name} 不应继续对外导出`);
  }
});

// ==================== 6. Issue #6 播放器右上角排行榜/PK/活动标识精准可配置隐藏 ====================

test("Issue #6: buildCleanPurifyCss 支持独立开关 hidePlayerTopRightBadges，不误伤底栏/礼物特效/小黄车且零哈希类名", () => {
  assert.equal(buildCleanPurifyCss({ hidePlayerTopRightBadges: false }), "");

  const onlyTopRight = buildCleanPurifyCss({ hidePlayerTopRightBadges: true });
  assert.ok(onlyTopRight.includes("#room_info_bar"));
  assert.ok(onlyTopRight.includes('[data-e2e="hour-rank-entrance"]'));
  assert.ok(onlyTopRight.includes('[data-e2e="game-rank-entrance"]'));
  assert.ok(onlyTopRight.includes('[data-e2e="exhibition-banner"]'));
  assert.ok(onlyTopRight.includes('iframe[src*="live_pc_indicator_container"]'));
  assert.ok(onlyTopRight.includes(`[${PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR}="1"]`));
  assert.ok(onlyTopRight.includes('[data-e2e="rooom-info-bar-anchor"]'), "CSS 必须通过 :not(:has(...)) 保护左侧主播信息区");
  // 独立开启时绝不误伤底栏、礼物特效、小黄车与短触区
  assert.equal(onlyTopRight.includes("#BottomLayout"), false);
  assert.equal(onlyTopRight.includes("#GiftEffectLayout"), false);
  assert.equal(onlyTopRight.includes("#EcmoCardLayout"), false);
  assert.equal(onlyTopRight.includes("#ShortTouchLayout"), false);

  // 绝不包含真实直播间抓包中出现的随机 Webpack 哈希类名
  for (const hashCls of ["okqvVSXQ", "Le05kxO_", "u0CSdkDJ", "fEQMf59B", "F4gIvJUc", "WDEuOF0B"]) {
    assert.equal(onlyTopRight.includes(hashCls), false, `不得硬编码随机哈希类名 ${hashCls}`);
  }

  // 收窄校验：绝不使用宽泛父级 `> :has([data-e2e...])` 整槽隐藏规则，且 iframe 包装槽规则必须排除含 button/a/svg/分享/举报/观众/聊天的混合槽位
  assert.equal(
    onlyTopRight.includes('> :has([data-e2e$="-rank-entrance"'),
    false,
    "不得用宽泛父级 :has([data-e2e...]) 误杀同槽常规控件"
  );
  assert.ok(
    onlyTopRight.includes(":not(:has(button, a, [role=\"button\"], svg,"),
    "iframe 包装槽规则必须排除含按钮/链接/SVG/受保护控件的混合槽位"
  );

  // 独立解耦：仅开 hidePkAndActivity / simpleMode（hidePlayerTopRightBadges=false）时，绝不生成右上角顶栏徽章隐藏规则
  const onlyPkAct = buildCleanPurifyCss({ hidePkAndActivity: true, hidePlayerTopRightBadges: false });
  assert.equal(onlyPkAct.includes('[data-e2e="game-rank-entrance"]'), false);
  assert.equal(onlyPkAct.includes('iframe[src*="live_pc_indicator_container"]'), false);
  assert.equal(onlyPkAct.includes(`[${PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR}="1"]`), false);
  assert.ok(onlyPkAct.includes('#EcmoCardLayout'), "hidePkAndActivity 仍应保留非顶栏区域的小黄车/活动屏蔽");

  const onlySimple = buildCleanPurifyCss({ simpleMode: true, hidePlayerTopRightBadges: false });
  assert.equal(onlySimple.includes('[data-e2e="game-rank-entrance"]'), false);
  assert.equal(onlySimple.includes('iframe[src*="live_pc_indicator_container"]'), false);
  assert.equal(onlySimple.includes(`[${PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR}="1"]`), false);
  assert.ok(onlySimple.includes("#BottomLayout"), "simpleMode 仍应保留底部礼物栏屏蔽");
  assert.ok(onlySimple.includes("#EcmoCardLayout"), "simpleMode 仍应保留小黄车屏蔽");
});

test("Issue #6: syncPlayerTopRightBadges 精准隐藏右上角榜单/展馆/活动 iframe/PK 标识并严格保护主播信息与常规控件，支持即时恢复与动态更新", () => {
  const backBtn = createEl("div", { "data-e2e": "fullscreen-back" });
  const anchorInfo = createEl("div", { class: "__leftContainer" }, [
    createEl("div", { "data-e2e": "rooom-info-bar-anchor", text: "看海老师 175.3万本场点赞" }),
    createEl("button", { "data-e2e": "live-followbutton", text: "关注 G" }),
  ]);
  const leftGroup = createEl("div", { class: "left-slot" }, [backBtn, anchorInfo]);

  const hourRank = createEl("div", { "data-e2e": "hour-rank-entrance", text: "小时榜 100+ 人气榜 100+" });
  const gameRank = createEl("div", { "data-e2e": "game-rank-entrance", text: "英雄联盟主播 第13名" });
  const exhibition = createEl("div", { "data-e2e": "exhibition-banner" }, [
    createEl("div", {}, [
      createEl("iframe", {
        src: "https://lf-normal-gr-sourcecdn.bytegecko.com/obj/byte-gurd-source-gr/webcast/mono/h5/live_pc_indicator_container_douyin/index.html",
      }),
    ]),
  ]);
  // 无 data-e2e 的跨年/活动 iframe 卡片（真实房 141601416352 实测形态）
  const activityIframeCard = createEl("div", {}, [
    createEl("div", {}, [
      createEl("iframe", {
        src: "https://lf-normal-gr-sourcecdn.bytegecko.com/obj/byte-gurd-source-gr/webcast/mono/h5/live_pc_indicator_container_douyin/activity.html",
      }),
    ]),
  ]);
  // 无 data-e2e 且无 iframe 的动态 PK / 活动文案卡片
  const dynamicPkBadge = createEl("div", { text: "PK连胜 3连胜" });
  // 假设右侧并存的常规用户操作控件（分享/举报/在线观众）——绝不可误伤
  const shareBtn = createEl("button", { "aria-label": "分享", text: "分享" });
  const audienceBadge = createEl("div", { text: "在线观众" });

  const rightGroup = createEl("div", { class: "right-slot" }, [
    hourRank,
    gameRank,
    exhibition,
    activityIframeCard,
    dynamicPkBadge,
    shareBtn,
    audienceBadge,
  ]);
  const roomInfoBar = createEl("div", { id: "room_info_bar" }, [leftGroup, rightGroup]);

  assert.equal(isProtectedRoomInfoBarSlot(leftGroup), true);
  assert.equal(isProtectedRoomInfoBarSlot(shareBtn), true);
  assert.equal(isProtectedRoomInfoBarSlot(audienceBadge), true);
  assert.equal(isPlayerTopRightActivityBadge(hourRank).matched, true);
  assert.equal(isPlayerTopRightActivityBadge(gameRank).matched, true);
  assert.equal(isPlayerTopRightActivityBadge(exhibition).matched, true);
  assert.equal(isPlayerTopRightActivityBadge(activityIframeCard).matched, true);
  assert.equal(isPlayerTopRightActivityBadge(dynamicPkBadge).matched, true);
  assert.equal(isPlayerTopRightActivityBadge(leftGroup).matched, false);
  assert.equal(isPlayerTopRightActivityBadge(shareBtn).matched, false);
  assert.equal(isPlayerTopRightActivityBadge(audienceBadge).matched, false);

  const hiddenSet = new Set();

  // 1. 开启：精准标记 5 个活动/榜单/PK 徽章，不动行内 style.display，不误伤左侧与常规按钮
  syncPlayerTopRightBadges(roomInfoBar, { enabled: true, hiddenSet });
  for (const badge of [hourRank, gameRank, exhibition, activityIframeCard, dynamicPkBadge]) {
    assert.equal(badge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), "1");
    assert.equal(badge.style.display, undefined, "不得覆写行内 style.display");
  }
  assert.equal(leftGroup.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);
  assert.equal(shareBtn.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);
  assert.equal(audienceBadge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);

  // 2. 动态插入新闪动标识（如「解锁七彩祥云 1.4/20」）并复用旧槽位为普通控件
  const dynamicUnlock = createEl("div", { text: "解锁七彩祥云 1.4/20" });
  dynamicUnlock.parentElement = rightGroup;
  rightGroup.children.push(dynamicUnlock);
  dynamicPkBadge._text = "分享"; // 模拟槽位复用到受保护按钮
  syncPlayerTopRightBadges(roomInfoBar, { enabled: true, hiddenSet });
  assert.equal(dynamicUnlock.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), "1");
  assert.equal(
    dynamicPkBadge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR),
    null,
    "槽位复用为常规按钮后必须解除隐藏属性"
  );

  // 3. 关闭：即时清除所有隐藏属性，完整恢复原生显示
  syncPlayerTopRightBadges(roomInfoBar, { enabled: false, hiddenSet });
  for (const node of [hourRank, gameRank, exhibition, activityIframeCard, dynamicUnlock]) {
    assert.equal(node.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);
  }
  assert.equal(hiddenSet.size, 0);
});

test("Issue #6: CleanPurify 模块声明 hidePlayerTopRightBadges 且开关切换即时同步 CSS 与 DOM 属性", () => {
  assert.equal(cleanPurifyModule.settings.hidePlayerTopRightBadges?.type, "boolean");
  assert.equal(cleanPurifyModule.settings.hidePlayerTopRightBadges?.default, false);

  const leftGroup = createEl("div", {}, [
    createEl("div", { "data-e2e": "rooom-info-bar-anchor", text: "测试主播" }),
  ]);
  const rankBadge = createEl("div", { "data-e2e": "game-rank-entrance", text: "游戏主播热度 第2名" });
  const rightGroup = createEl("div", {}, [rankBadge]);
  const roomInfoBar = createEl("div", { id: "room_info_bar" }, [leftGroup, rightGroup]);

  const appliedStyles = new Map();
  const prevDoc = globalThis.document;
  globalThis.document = {
    head: {},
    body: null,
    getElementById: (id) => (id === "room_info_bar" ? roomInfoBar : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };

  const storage = createStorage({
    backend: createMemoryBackend(),
    schema: cleanPurifyModule.settings,
  });
  const ac = new AbortController();
  const cleanups = [];

  try {
    mountCleanPurify({
      signal: ac.signal,
      getSettings: () => storage.getSettings(),
      setSetting: (k, v) => storage.setSetting(k, v),
      onSettingChange: (fn) => storage.onSettingChange(fn),
      onCleanup: (fn) => cleanups.push(fn),
      setInterval: () => 0,
      waitFor: async () => null,
      styles: {
        applyStyle: (_head, id, css) => appliedStyles.set(id, css),
        removeStyle: (_head, id) => appliedStyles.delete(id),
      },
    });

    // 默认关闭：无样式注入、无隐藏属性
    assert.equal(appliedStyles.has("dyex-clean-purify"), false);
    assert.equal(rankBadge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);

    // 实时开启：立即注入样式并标记目标节点，保留左侧主播区
    storage.setSetting("hidePlayerTopRightBadges", true);
    assert.ok(appliedStyles.get("dyex-clean-purify")?.includes("#room_info_bar"));
    assert.equal(rankBadge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), "1");
    assert.equal(leftGroup.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);

    // 实时关闭：立即撤销样式与隐藏属性
    storage.setSetting("hidePlayerTopRightBadges", false);
    assert.equal(appliedStyles.has("dyex-clean-purify"), false);
    assert.equal(rankBadge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);
  } finally {
    ac.abort();
    while (cleanups.length) cleanups.pop()();
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test("Issue #6 同槽混合边界回归：活动徽章与分享/举报/在线人数/展开聊天/未知按钮嵌在同一槽位时绝不误藏整槽，仅精准隐藏徽章子项", () => {
  const leftGroup = createEl("div", {}, [
    createEl("div", { "data-e2e": "rooom-info-bar-anchor", text: "主播A" }),
  ]);

  // 混合槽 1：小时榜 + 分享按钮同槽
  const nestedHourRank = createEl("div", { "data-e2e": "hour-rank-entrance", text: "小时榜 100+" });
  const nestedShareBtn = createEl("button", { "aria-label": "分享直播间", text: "分享" });
  const mixedSlotShare = createEl("div", { class: "mixed-share-slot" }, [nestedHourRank, nestedShareBtn]);

  // 混合槽 2：动效活动 iframe 包装 + 展开聊天/6万观众胶囊同槽
  const nestedIframeWrap = createEl("div", { class: "iframe-wrap" }, [
    createEl("iframe", {
      src: "https://lf-normal-gr-sourcecdn.bytegecko.com/obj/byte-gurd-source-gr/webcast/mono/h5/live_pc_indicator_container_douyin/index.html",
    }),
  ]);
  const nestedChatExpand = createEl("div", { class: "chat-expand-pill" }, [
    createEl("svg"),
    createEl("span", { text: "展开聊天" }),
  ]);
  const nestedViewerCount = createEl("div", { class: "viewer-pill" }, [
    createEl("svg"),
    createEl("span", { text: "6万" }),
  ]);
  const mixedSlotChatAndViewers = createEl("div", { class: "mixed-chat-slot" }, [
    nestedIframeWrap,
    nestedChatExpand,
    nestedViewerCount,
  ]);

  // 混合槽 2b：无文本 indicator iframe 包装 + 单个「展开聊天」控件同槽（外槽 getText() 恰好等于「展开聊天」）
  const nestedIframeWrapSolo = createEl("div", { class: "iframe-wrap-solo" }, [
    createEl("iframe", {
      src: "https://lf-normal-gr-sourcecdn.bytegecko.com/obj/byte-gurd-source-gr/webcast/mono/h5/live_pc_indicator_container_douyin/solo.html",
    }),
  ]);
  const nestedChatExpandSolo = createEl("div", { class: "chat-expand-solo" }, [
    createEl("svg"),
    createEl("span", { text: "展开聊天" }),
  ]);
  const mixedSlotIframeAndChatOnly = createEl("div", { class: "mixed-iframe-chat-only" }, [
    nestedIframeWrapSolo,
    nestedChatExpandSolo,
  ]);

  // 混合槽 3：无 data-e2e 的 PK 徽章 + 举报控件 + 未知自定义按钮同槽
  const nestedPkBadge = createEl("div", { text: "PK连胜 3连胜" });
  const nestedReportBtn = createEl("div", { "data-e2e": "live-report-btn", text: "举报" });
  const nestedCustomBtn = createEl("button", { text: "房间工具" });
  const mixedSlotPkReport = createEl("div", { class: "mixed-pk-slot" }, [
    nestedPkBadge,
    nestedReportBtn,
    nestedCustomBtn,
  ]);

  // 对比纯榜单卡内含类似「6万」数字子 span（非独立观众胶囊），仍应正常整卡隐藏
  const rankCardWithWan = createEl("div", { class: "pure-rank-card" }, [
    createEl("span", { text: "人气榜" }),
    createEl("span", { text: "6万" }),
  ]);

  const rightGroup = createEl("div", { class: "right-group" }, [
    mixedSlotShare,
    mixedSlotChatAndViewers,
    mixedSlotIframeAndChatOnly,
    mixedSlotPkReport,
    rankCardWithWan,
  ]);
  const roomInfoBar = createEl("div", { id: "room_info_bar" }, [leftGroup, rightGroup]);

  // 混合父槽自身绝不可被判为可隐藏徽章
  assert.equal(isProtectedRoomInfoBarSlot(mixedSlotShare), true);
  assert.equal(isPlayerTopRightActivityBadge(mixedSlotShare).matched, false);
  assert.equal(isProtectedRoomInfoBarSlot(mixedSlotChatAndViewers), true);
  assert.equal(isPlayerTopRightActivityBadge(mixedSlotChatAndViewers).matched, false);
  assert.equal(isProtectedRoomInfoBarSlot(mixedSlotIframeAndChatOnly), true);
  assert.equal(isPlayerTopRightActivityBadge(mixedSlotIframeAndChatOnly).matched, false);
  assert.equal(isProtectedRoomInfoBarSlot(mixedSlotPkReport), true);
  assert.equal(isPlayerTopRightActivityBadge(mixedSlotPkReport).matched, false);
  assert.equal(isPlayerTopRightActivityBadge(rankCardWithWan).matched, true);

  const hiddenSet = new Set();
  syncPlayerTopRightBadges(roomInfoBar, { enabled: true, hiddenSet });

  // 混合外槽全部保留（未标隐藏）
  for (const outer of [mixedSlotShare, mixedSlotChatAndViewers, mixedSlotIframeAndChatOnly, mixedSlotPkReport]) {
    assert.equal(outer.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null, `${outer.className} 绝不可整槽隐藏`);
  }
  // 混合槽内的受保护/常规交互子控件全部保留
  for (const kept of [nestedShareBtn, nestedChatExpand, nestedViewerCount, nestedChatExpandSolo, nestedReportBtn, nestedCustomBtn, leftGroup]) {
    assert.equal(kept.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);
  }
  // 混合槽内的纯活动/榜单/PK 子节点 + 纯榜单卡均精准隐藏
  for (const hidden of [nestedHourRank, nestedIframeWrap, nestedIframeWrapSolo, nestedPkBadge, rankCardWithWan]) {
    assert.equal(hidden.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), "1");
  }

  // 关闭开关后全部瞬间还原
  syncPlayerTopRightBadges(roomInfoBar, { enabled: false, hiddenSet });
  for (const hidden of [nestedHourRank, nestedIframeWrap, nestedIframeWrapSolo, nestedPkBadge, rankCardWithWan]) {
    assert.equal(hidden.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);
  }
  assert.equal(hiddenSet.size, 0);
});

test("Issue #6 独立开关 8 种组合全矩阵：hidePlayerTopRightBadges 独占控制播放器右上角标识，关闭时即使 simpleMode/hidePkAndActivity 开启也绝不掩盖或残留 CSS/标记", () => {
  const combos = [];
  for (const simpleMode of [false, true]) {
    for (const hidePkAndActivity of [false, true]) {
      for (const hidePlayerTopRightBadges of [false, true]) {
        combos.push({ simpleMode, hidePkAndActivity, hidePlayerTopRightBadges });
      }
    }
  }
  assert.equal(combos.length, 8);

  // 1. 纯 CSS 8 组合矩阵验证
  for (const cfg of combos) {
    const css = buildCleanPurifyCss(cfg);
    const label = `simple=${cfg.simpleMode},pk=${cfg.hidePkAndActivity},topRight=${cfg.hidePlayerTopRightBadges}`;
    const hasTopRightRules =
      css.includes('#room_info_bar [data-e2e="game-rank-entrance"]') &&
      css.includes('iframe[src*="live_pc_indicator_container"]') &&
      css.includes(`[${PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR}="1"]`);

    assert.equal(
      hasTopRightRules,
      cfg.hidePlayerTopRightBadges,
      `[${label}] 顶栏右上角隐藏规则必须且仅在 hidePlayerTopRightBadges=true 时生成`
    );

    const otherPurifyOn = cfg.simpleMode || cfg.hidePkAndActivity;
    assert.equal(
      css.includes("#EcmoCardLayout"),
      otherPurifyOn,
      `[${label}] 非顶栏区域的小黄车/PK 净化规则必须仅由 simpleMode/hidePkAndActivity 控制`
    );

    if (otherPurifyOn && !cfg.hidePlayerTopRightBadges) {
      // 旧 CLEAN_PK_AND_ACTIVITY_CSS 中可能与右上角重名的选择器必须严格排除 #room_info_bar 与 #HeaderRightLayout
      for (const sel of [
        '[data-e2e="exhibition-banner"]',
        '[data-e2e="hour-rank-entrance"]',
        '[data-e2e*="activity-banner" i]',
        'iframe[data-container-id^="@annie/"]',
        '[data-e2e*="pk-bar" i]',
        '[data-e2e*="pk-progress" i]',
      ]) {
        const expectedScoped = `${sel}:not(#room_info_bar *, #HeaderRightLayout *)`;
        assert.ok(
          css.includes(expectedScoped),
          `[${label}] 缺少作用域豁免：${expectedScoped}`
        );
      }
    }
  }

  // 2. 运行时 mountCleanPurify 8 组合矩阵 + 同槽保护 + 非顶栏小黄车独立性验证
  const leftGroup = createEl("div", {}, [
    createEl("div", { "data-e2e": "rooom-info-bar-anchor", text: "测试主播" }),
  ]);
  const hourBadge = createEl("div", { "data-e2e": "hour-rank-entrance", text: "小时榜 100+" });
  const gameBadge = createEl("div", { "data-e2e": "game-rank-entrance", text: "游戏主播热度 第2名" });
  const exhibBadge = createEl("div", { "data-e2e": "exhibition-banner" }, [
    createEl("iframe", {
      src: "https://lf-normal-gr-sourcecdn.bytegecko.com/obj/byte-gurd-source-gr/webcast/mono/h5/live_pc_indicator_container_douyin/index.html",
    }),
  ]);
  const nestedShare = createEl("button", { "aria-label": "分享直播间", text: "分享" });
  const nestedPk = createEl("div", { text: "PK连胜 3连胜" });
  const mixedSlot = createEl("div", { class: "mixed" }, [nestedPk, nestedShare]);
  const rightGroup = createEl("div", {}, [hourBadge, gameBadge, exhibBadge, mixedSlot]);
  const roomInfoBar = createEl("div", { id: "room_info_bar" }, [leftGroup, rightGroup]);
  const yellowCart = createEl("div", { "data-e2e": "yellowCart-container", text: "全部商品" });

  const appliedStyles = new Map();
  const prevDoc = globalThis.document;
  globalThis.document = {
    head: {},
    body: null,
    getElementById: (id) => (id === "room_info_bar" ? roomInfoBar : null),
    querySelectorAll: (sel) => (sel.includes("yellowCart-container") ? [yellowCart] : []),
    addEventListener: () => {},
  };

  const storage = createStorage({
    backend: createMemoryBackend(),
    schema: cleanPurifyModule.settings,
  });
  const ac = new AbortController();
  const cleanups = [];

  try {
    mountCleanPurify({
      signal: ac.signal,
      getSettings: () => storage.getSettings(),
      setSetting: (k, v) => storage.setSetting(k, v),
      onSettingChange: (fn) => storage.onSettingChange(fn),
      onCleanup: (fn) => cleanups.push(fn),
      setInterval: () => 0,
      waitFor: async () => null,
      styles: {
        applyStyle: (_head, id, css) => appliedStyles.set(id, css),
        removeStyle: (_head, id) => appliedStyles.delete(id),
      },
    });

    for (const cfg of combos) {
      storage.setSettings(cfg);
      const label = `simple=${cfg.simpleMode},pk=${cfg.hidePkAndActivity},topRight=${cfg.hidePlayerTopRightBadges}`;
      const expectedAttr = cfg.hidePlayerTopRightBadges ? "1" : null;

      for (const target of [hourBadge, gameBadge, exhibBadge, nestedPk]) {
        assert.equal(
          target.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR),
          expectedAttr,
          `[${label}] 右上角目标节点隐藏属性应严格跟随 hidePlayerTopRightBadges`
        );
      }
      assert.equal(mixedSlot.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null, `[${label}] 混合外槽不得隐藏`);
      assert.equal(nestedShare.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null, `[${label}] 同槽分享按钮不得隐藏`);
      assert.equal(leftGroup.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null, `[${label}] 主播区不得隐藏`);

      // 非顶栏小黄车仍由 simpleMode || hidePkAndActivity 独立控制
      const wantCartHidden = cfg.simpleMode || cfg.hidePkAndActivity;
      assert.equal(
        yellowCart.style.display === "none",
        wantCartHidden,
        `[${label}] 非顶栏小黄车隐藏状态应保持既有语义`
      );
    }
  } finally {
    ac.abort();
    while (cleanups.length) cleanups.pop()();
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});

test("Issue #6 旧配置升级/持久化、动态 DOM、全屏重挂与路由卸载清理回归", () => {
  // 1. 模拟 v0.2.5 老用户升级：已有 simpleMode=true, hidePkAndActivity=true，无 hidePlayerTopRightBadges 键
  const v025Backend = createMemoryBackend({
    "dyex:meta": { schemaVersion: 2 },
    "dyex:settings": {
      schemaVersion: 2,
      simpleMode: true,
      hidePkAndActivity: true,
    },
  });
  const upgradedStorage = createStorage({
    backend: v025Backend,
    schema: cleanPurifyModule.settings,
  });
  assert.equal(upgradedStorage.getSettings().simpleMode, true);
  assert.equal(upgradedStorage.getSettings().hidePkAndActivity, true);
  assert.equal(
    upgradedStorage.getSettings().hidePlayerTopRightBadges,
    false,
    "旧配置升级后新开关默认应为 false，不隐式强制隐藏"
  );

  // 2. 模拟 v1 更早配置迁移到 v2
  const v1Backend = createMemoryBackend({
    settings: { simpleMode: true, hideGiftBar: true },
  });
  const migratedStorage = createStorage({
    backend: v1Backend,
    schema: cleanPurifyModule.settings,
  });
  assert.equal(migratedStorage.getSettings().simpleMode, true);
  assert.equal(migratedStorage.getSettings().hidePlayerTopRightBadges, false);

  // 3. 动态 DOM + 全屏重挂 + 双向实时切换 + 刷新持久化 + 路由卸载清理
  const makeRoomBar = () => {
    const left = createEl("div", {}, [
      createEl("div", { "data-e2e": "rooom-info-bar-anchor", text: "主播B" }),
    ]);
    const badge = createEl("div", { "data-e2e": "game-rank-entrance", text: "游戏主播热度 第1名" });
    const right = createEl("div", {}, [badge]);
    const bar = createEl("div", { id: "room_info_bar" }, [left, right]);
    return { bar, left, right, badge };
  };

  let curDom = makeRoomBar();
  const appliedStyles = new Map();
  let fsCb = null;
  let intervalCb = null;
  const observers = [];

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.disconnected = false;
      observers.push(this);
    }
    observe(target) {
      this.target = target;
      this.disconnected = false;
    }
    disconnect() {
      this.disconnected = true;
    }
    trigger() {
      if (!this.disconnected) this.cb([]);
    }
  }

  const prevDoc = globalThis.document;
  const prevMO = globalThis.MutationObserver;
  globalThis.MutationObserver = FakeMutationObserver;
  globalThis.document = {
    head: {},
    body: null,
    getElementById: (id) => (id === "room_info_bar" ? curDom.bar : null),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };

  const ac = new AbortController();
  const cleanups = [];

  try {
    mountCleanPurify({
      signal: ac.signal,
      getSettings: () => upgradedStorage.getSettings(),
      setSetting: (k, v) => upgradedStorage.setSetting(k, v),
      onSettingChange: (fn) => upgradedStorage.onSettingChange(fn),
      onCleanup: (fn) => cleanups.push(fn),
      setInterval: (fn) => {
        intervalCb = fn;
        return 1;
      },
      waitFor: async () => null,
      player: {
        onFullscreenChange: (fn) => {
          fsCb = fn;
          return () => {
            fsCb = null;
          };
        },
      },
      styles: {
        applyStyle: (_head, id, css) => appliedStyles.set(id, css),
        removeStyle: (_head, id) => appliedStyles.delete(id),
      },
    });

    // 初始：simpleMode=true, hidePkAndActivity=true, hidePlayerTopRightBadges=false
    // 右上角徽章必须可见（无隐藏属性、不挂观察者、CSS 不含顶栏徽章规则）
    assert.equal(curDom.badge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);
    assert.equal(observers.length, 0);
    assert.equal(appliedStyles.get("dyex-clean-purify")?.includes('game-rank-entrance'), false);

    // 实时开启新开关：立即隐藏并挂载局部观察者
    upgradedStorage.setSetting("hidePlayerTopRightBadges", true);
    assert.equal(curDom.badge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), "1");
    assert.ok(appliedStyles.get("dyex-clean-purify")?.includes('game-rank-entrance'));
    assert.equal(observers.length, 1);
    assert.equal(observers[0].target, curDom.bar);
    assert.equal(observers[0].disconnected, false);

    // 动态 DOM 新增活动标识 + 受保护控件
    const dynActivity = createEl("div", { text: "解锁七彩祥云 1.4/20" });
    const dynShare = createEl("button", { text: "分享" });
    dynActivity.parentElement = curDom.right;
    dynShare.parentElement = curDom.right;
    curDom.right.children.push(dynActivity, dynShare);
    observers[0].trigger();
    assert.equal(dynActivity.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), "1");
    assert.equal(dynShare.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);

    // 模拟全屏重建 #room_info_bar：onFullscreenChange 立即重绑并隐藏新节点
    const fsDom = makeRoomBar();
    curDom = fsDom;
    fsCb?.(true);
    assert.equal(fsDom.badge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), "1");
    assert.equal(observers[0].disconnected, true);
    assert.equal(observers[1].target, fsDom.bar);

    // 实时关闭新开关（仍保持 simpleMode=true, hidePkAndActivity=true）：立即恢复显示、清属性、断观察者、清顶栏 CSS
    upgradedStorage.setSetting("hidePlayerTopRightBadges", false);
    assert.equal(fsDom.badge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);
    assert.equal(observers[1].disconnected, true);
    assert.equal(appliedStyles.get("dyex-clean-purify")?.includes('game-rank-entrance'), false);
    assert.ok(appliedStyles.get("dyex-clean-purify")?.includes("#BottomLayout"), "其他净化样式仍保持生效");

    // 关闭态下再触发全屏变化与 1200ms 轮询：绝不可重新隐藏
    fsCb?.(false);
    intervalCb?.();
    assert.equal(fsDom.badge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);

    // 模拟刷新持久化：重新开启后构造新 storage 实例读取同一 backend
    upgradedStorage.setSetting("hidePlayerTopRightBadges", true);
    assert.equal(fsDom.badge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), "1");
    const reloadedStorage = createStorage({
      backend: v025Backend,
      schema: cleanPurifyModule.settings,
    });
    assert.equal(reloadedStorage.getSettings().hidePlayerTopRightBadges, true);
    assert.equal(reloadedStorage.getSettings().simpleMode, true);
    assert.equal(reloadedStorage.getSettings().hidePkAndActivity, true);

    // 模拟切房 / 路由卸载清理：清空全部属性、样式与观察者
    ac.abort();
    while (cleanups.length) cleanups.pop()();
    assert.equal(fsDom.badge.getAttribute(PLAYER_TOP_RIGHT_BADGE_HIDDEN_ATTR), null);
    assert.equal(appliedStyles.has("dyex-clean-purify"), false);
    assert.ok(observers.every((o) => o.disconnected), "卸载后必须断开全部 MutationObserver");
  } finally {
    if (prevMO === undefined) delete globalThis.MutationObserver;
    else globalThis.MutationObserver = prevMO;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
  }
});
