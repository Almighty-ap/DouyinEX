import test from "node:test";
import assert from "node:assert/strict";
import {
  parseCountdownSeconds,
  extractCommentCommand,
  classifyConditionItem,
  parseConditionsFromText,
  evaluateLotteryEligibility,
  parseLotteryResultText,
} from "../src/lib/lottery.js";
import {
  buildCleanPurifyCss,
  isLotteryShortTouchNode,
  syncShortTouchVisibility,
} from "../src/lib/hotkeyConfig.js";
import {
  SELECTORS,
  computeJitteredClickPoint,
  findLotteryEntry,
  findParticipationDialog,
  findResultDialog,
  isAlreadyJoinedModal,
  extractModalConditions,
  findModalActionButton,
  findDialogCloseButton,
  findResultDismissButton,
  mountLottery,
} from "../src/packages/Lottery/Lottery.js";

// ==================== 轻量纯 Node Mock DOM（仅用于单元测试，零外部依赖） ====================

function matchesSimple(el, simple) {
  if (!el || !simple) return false;
  if (simple === "*") return true;

  let rest = simple.trim();
  const tagMatch = rest.match(/^[a-zA-Z][a-zA-Z0-9-]*/);
  if (tagMatch) {
    if (el.tagName.toLowerCase() !== tagMatch[0].toLowerCase()) return false;
    rest = rest.slice(tagMatch[0].length);
  }

  while (rest.length > 0) {
    if (rest[0] === "#") {
      const m = rest.match(/^#([a-zA-Z0-9_-]+)/);
      if (!m || el.id !== m[1]) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === ".") {
      const m = rest.match(/^\.([a-zA-Z0-9_-]+)/);
      if (!m) return false;
      const classes = String(el.className || "").split(/\s+/).filter(Boolean);
      if (!classes.includes(m[1])) return false;
      rest = rest.slice(m[0].length);
    } else if (rest[0] === "[") {
      const m = rest.match(/^\[([a-zA-Z0-9_-]+)(?:(\*?=)"([^"]*)"(?:\s+(i))?)?\]/);
      if (!m) return false;
      const [, attr, op, expected, ci] = m;
      const actual = el.getAttribute(attr);
      if (actual === null) return false;
      if (op === "=") {
        const a = ci ? actual.toLowerCase() : actual;
        const b = ci ? expected.toLowerCase() : expected;
        if (a !== b) return false;
      } else if (op === "*=") {
        const a = ci ? actual.toLowerCase() : actual;
        const b = ci ? expected.toLowerCase() : expected;
        if (!a.includes(b)) return false;
      }
      rest = rest.slice(m[0].length);
    } else {
      return false;
    }
  }
  return true;
}

function matchesSingleChain(el, selector) {
  const parts = selector.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return false;
  if (!matchesSimple(el, parts[parts.length - 1])) return false;
  let cur = el.parentElement;
  for (let i = parts.length - 2; i >= 0; i--) {
    while (cur && !matchesSimple(cur, parts[i])) {
      cur = cur.parentElement;
    }
    if (!cur) return false;
    cur = cur.parentElement;
  }
  return true;
}

function createEl(tag, attrs = {}, children = []) {
  const attrMap = { ...attrs };
  const el = {
    nodeType: 1,
    tagName: tag.toUpperCase(),
    id: attrMap.id || "",
    className: attrMap.class || attrMap.className || "",
    style: { ...(attrMap.style || {}) },
    attributes: attrMap,
    children: [],
    parentElement: null,
    isConnected: true,
    _text: typeof attrMap.text === "string" ? attrMap.text : "",
    get textContent() {
      if (this.children.length === 0) return this._text;
      return (this._text ? [this._text] : [])
        .concat(this.children.map((c) => c.textContent))
        .join(" ");
    },
    get innerText() {
      return this.textContent;
    },
    getAttribute(name) {
      if (name === "id") return this.id || null;
      if (name === "class") return this.className || null;
      return name in this.attributes ? String(this.attributes[name]) : null;
    },
    getBoundingClientRect() {
      return { left: 0, top: 0, width: 48, height: 48 };
    },
    matches(sel) {
      return String(sel)
        .split(",")
        .some((part) => matchesSingleChain(this, part));
    },
    closest(sel) {
      let cur = this;
      while (cur) {
        if (cur.matches(sel)) return cur;
        cur = cur.parentElement;
      }
      return null;
    },
    querySelectorAll(sel) {
      const out = [];
      const walk = (node) => {
        for (const c of node.children) {
          if (c.matches(sel)) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    },
    querySelector(sel) {
      return this.querySelectorAll(sel)[0] || null;
    },
  };

  for (const child of children) {
    if (!child) continue;
    child.parentElement = el;
    el.children.push(child);
  }
  return el;
}

function createDoc(children = []) {
  const root = createEl("body", {}, children);
  return {
    body: root,
    querySelectorAll: (sel) => root.querySelectorAll(sel),
    querySelector: (sel) => root.querySelector(sel),
    getElementById: (id) => root.querySelector(`#${id}`),
  };
}

// ==================== 存量纯函数核心测试（完整保留） ====================

test("parseCountdownSeconds 解析 MM:SS 与 HH:MM:SS 并过滤非法值", () => {
  assert.equal(parseCountdownSeconds("02:35"), 155);
  assert.equal(parseCountdownSeconds("倒计时 01:05"), 65);
  assert.equal(parseCountdownSeconds("01:00:00"), 3600);
  assert.equal(parseCountdownSeconds("--:--"), null);
  assert.equal(parseCountdownSeconds("00:00"), null);
  assert.equal(parseCountdownSeconds(""), null);
});

test("extractCommentCommand 提取口令并忽略泛指指令与尾部状态", () => {
  assert.equal(extractCommentCommand("发送评论：恭喜发财"), "恭喜发财");
  assert.equal(extractCommentCommand("发送口令「666」 未达成"), "666");
  assert.equal(extractCommentCommand("发表评论：“关注主播不迷路” 已达成"), "关注主播不迷路");
  assert.equal(extractCommentCommand("去发表评论"), "");
  assert.equal(extractCommentCommand("发送评论"), "");
});

test("classifyConditionItem 优先识别含敏感词的评论口令，准确区分粉丝团/关注/看播", () => {
  const commentWithKeyword = classifyConditionItem({
    requirement: "发送评论：加入粉丝团关注主播",
    status: "未达成",
  });
  assert.equal(commentWithKeyword.type, "comment");
  assert.equal(commentWithKeyword.command, "加入粉丝团关注主播");
  assert.equal(commentWithKeyword.completed, false);

  const fan = classifyConditionItem({ requirement: "加入主播粉丝团", status: "未达成" });
  assert.equal(fan.type, "fansclub");
  assert.equal(fan.completed, false);

  const watch = classifyConditionItem({ requirement: "观看直播 5 分钟", status: "已达成" });
  assert.equal(watch.type, "watch");
  assert.equal(watch.completed, true);
});

test("parseConditionsFromText 从弹窗纯文本提取条件列表", () => {
  const raw = "参与条件\n关注主播 已达成\n发送评论：好运连连 未达成\n";
  const list = parseConditionsFromText(raw);
  assert.equal(list.length, 2);
  assert.deepEqual(list[0], { requirement: "关注主播", status: "已达成" });
  assert.deepEqual(list[1], { requirement: "发送评论：好运连连", status: "未达成" });
});

test("evaluateLotteryEligibility 覆盖纯评论、老粉已达成粉丝团、付费拦截、看播等待与可选关注", () => {
  // 1. 纯评论条件 -> join_comment
  const pureComment = evaluateLotteryEligibility({
    conditions: [{ requirement: "发送评论：666", status: "未达成" }],
    buttonText: "一键发评论参与福袋",
  });
  assert.equal(pureComment.action, "join_comment");
  assert.equal(pureComment.command, "666");

  // 2. 未达成粉丝团 -> skip
  const unpaidFan = evaluateLotteryEligibility({
    conditions: [
      { requirement: "加入粉丝团", status: "未达成" },
      { requirement: "发送评论：666", status: "未达成" },
    ],
    buttonText: "加入粉丝团(1钻石)",
  });
  assert.equal(unpaidFan.action, "skip");

  // 3. 粉丝团已达成 + 评论未达成 -> join_comment（老粉免费白嫖）
  const metFan = evaluateLotteryEligibility({
    conditions: [
      { requirement: "加入粉丝团", status: "已达成" },
      { requirement: "发送评论：大气", status: "未达成" },
    ],
    buttonText: "一键发评论参与福袋",
  });
  assert.equal(metFan.action, "join_comment");
  assert.equal(metFan.command, "大气");

  // 4. 看播时长未达成且剩余时间充足 -> wait_watch
  const waitWatch = evaluateLotteryEligibility({
    conditions: [
      { requirement: "观看直播 3 分钟", status: "未达成" },
      { requirement: "发送评论：中奖", status: "未达成" },
    ],
    remainingSeconds: 120,
  });
  assert.equal(waitWatch.action, "wait_watch");
  assert.equal(waitWatch.retryDelaySec, 60);

  // 5. 看播时长未达成但临近开奖（<=25s）-> skip
  const lateWatch = evaluateLotteryEligibility({
    conditions: [{ requirement: "观看直播 3 分钟", status: "未达成" }],
    remainingSeconds: 15,
  });
  assert.equal(lateWatch.action, "skip");

  // 6. 需关注主播：allowFollow=false 时跳过，allowFollow=true 时 follow_then_join
  const followConds = [
    { requirement: "关注主播", status: "未达成" },
    { requirement: "发送评论：支持主播", status: "未达成" },
  ];
  const skipFollow = evaluateLotteryEligibility({
    conditions: followConds,
    allowFollow: false,
  });
  assert.equal(skipFollow.action, "skip");

  const allowFollowRes = evaluateLotteryEligibility({
    conditions: followConds,
    allowFollow: true,
  });
  assert.equal(allowFollowRes.action, "follow_then_join");
  assert.equal(allowFollowRes.command, "支持主播");

  // 7. 无门槛手动参与 -> join_direct
  const manualJoin = evaluateLotteryEligibility({
    conditions: [{ requirement: "手动参与", status: "未达成" }],
    buttonText: "参与福袋",
  });
  assert.equal(manualJoin.action, "join_direct");
});

test("parseLotteryResultText 识别中奖与未中奖文案", () => {
  assert.equal(parseLotteryResultText("很遗憾，本次未抽中福袋").status, "lost");
  assert.equal(parseLotteryResultText("恭喜你获得福袋奖品").status, "won");
  assert.equal(parseLotteryResultText(""), null);
});

// ==================== BUG-1 简洁模式 × 自动抢福袋联动测试 ====================

test("BUG-1: buildCleanPurifyCss 仅在 autoLottery 关闭时整块隐藏 #ShortTouchLayout", () => {
  const onlySimple = buildCleanPurifyCss({ simpleMode: true, autoLottery: false });
  assert.ok(onlySimple.includes("#ShortTouchLayout"));

  const withLottery = buildCleanPurifyCss({ simpleMode: true, autoLottery: true });
  assert.ok(withLottery.includes("#GiftTrayLayout"));
  assert.equal(withLottery.includes("#ShortTouchLayout"), false);

  assert.equal(buildCleanPurifyCss({ simpleMode: false, autoLottery: true }), "");
});

test("BUG-1: simpleMode + autoLottery 同开时仅隐藏非福袋短触卡片，福袋保持可见并可被扫描", () => {
  const gameCard = createEl("div", { class: "promo-game" }, [
    createEl("img", { alt: "小游戏" }),
    createEl("span", { text: "玩小游戏" }),
  ]);
  const shopCard = createEl("div", { class: "promo-shop" }, [
    createEl("img", { alt: "优惠券" }),
    createEl("span", { text: "限时商品 04:30" }),
  ]);
  const luckyCard = createEl("div", { role: "button", class: "lucky-entry" }, [
    createEl("img", { alt: "福袋" }),
    createEl("span", { text: "02:15" }),
  ]);
  const wrapper = createEl("div", { class: "ShortTouchContainer" }, [gameCard, luckyCard, shopCard]);
  const layout = createEl("div", { id: "ShortTouchLayout" }, [wrapper]);
  const doc = createDoc([layout]);

  assert.equal(isLotteryShortTouchNode(gameCard), false);
  assert.equal(isLotteryShortTouchNode(shopCard), false);
  assert.equal(isLotteryShortTouchNode(luckyCard), true);

  const hiddenSet = new Set();
  syncShortTouchVisibility(layout, { simpleMode: true, autoLottery: true, hiddenSet });

  assert.equal(layout.style.display, undefined);
  assert.equal(gameCard.style.display, "none");
  assert.equal(shopCard.style.display, "none");
  assert.notEqual(luckyCard.style.display, "none");

  // Lottery 能在简洁模式下正常扫描到福袋入口和倒计时
  const entry = findLotteryEntry({ doc });
  assert.ok(entry);
  assert.equal(entry.el, luckyCard);
  assert.equal(entry.remainingSeconds, 135);
  assert.equal(entry.strategy, "semantic-attr");

  // 关闭简洁模式后所有被隐藏的推广卡片自动还原
  syncShortTouchVisibility(layout, { simpleMode: false, autoLottery: true, hiddenSet });
  assert.equal(gameCard.style.display, "");
  assert.equal(shopCard.style.display, "");
  assert.equal(hiddenSet.size, 0);
});

// ==================== 决策 4A：去脆弱化语义选择器测试（零随机哈希类名） ====================

test("SELECTORS.primary 不含任何随机 Webpack 哈希类名，历史兜底全部隔离在 legacyFallback", () => {
  const hashedClasses = [
    "dVxrjT_h",
    "LMUtLyr9",
    "ycjwPFJI",
    "VWPnhGkt",
    "qR53KhLu",
    "hJ3SHYaQ",
    "UU67CvI1",
    "QOARtY3v",
    "aMOCkQGL",
    "oojA302O",
    "q6Dj7eFU",
    "HHKLyVbA",
    "HHkLyvba",
    "EJpzW6yC",
    "VA93rNkB",
    "U8EWGi24",
  ];
  const primaryText = Object.values(SELECTORS.primary).join(" ");
  const fallbackText = Object.values(SELECTORS.legacyFallback).join(" ");
  for (const cls of hashedClasses) {
    assert.equal(primaryText.includes(cls), false, `primary 不应包含哈希类名 ${cls}`);
    assert.equal(fallbackText.includes(cls), true, `legacyFallback 应记录兼容类名 ${cls}`);
  }
});

test("语义选择器在零哈希类名 DOM 中精准匹配结构化福袋入口（图标 + 倒计时），排除商品倒计时卡片", () => {
  const shopCountdown = createEl("div", { role: "button" }, [
    createEl("svg"),
    createEl("span", { text: "商品限时秒杀 05:00" }),
  ]);
  const bagWithoutLabel = createEl("div", { role: "button" }, [
    createEl("svg"),
    createEl("span", { text: "01:45" }),
  ]);
  const layout = createEl("div", { id: "ShortTouchLayout" }, [shopCountdown, bagWithoutLabel]);
  const doc = createDoc([layout]);

  const entry = findLotteryEntry({ doc });
  assert.ok(entry);
  assert.equal(entry.el, bagWithoutLabel);
  assert.equal(entry.remainingSeconds, 105);
  assert.equal(entry.strategy, "semantic-structure");
});

test("语义选择器在零哈希类名 DOM 中匹配参与弹窗、条件行、主按钮、关闭按钮与付费闸门", () => {
  const closeBtn = createEl("button", { "aria-label": "关闭弹窗", text: "×" });
  const condRow1 = createEl("div", {}, [
    createEl("span", { text: "加入粉丝团" }),
    createEl("span", { text: "已达成" }),
  ]);
  const condRow2 = createEl("div", {}, [
    createEl("span", { text: "发送评论：好运来" }),
    createEl("span", { text: "未达成" }),
  ]);
  const joinBtn = createEl("button", { text: "一键发评论参与福袋" });
  const modal = createEl("div", { role: "dialog", "aria-modal": "true" }, [
    closeBtn,
    createEl("div", { text: "直播间福袋 倒计时 03:10" }),
    createEl("div", { text: "参与条件" }),
    condRow1,
    condRow2,
    joinBtn,
  ]);
  const doc = createDoc([modal]);

  assert.equal(findParticipationDialog({ doc }), modal);
  assert.equal(isAlreadyJoinedModal(modal), false);
  assert.equal(findDialogCloseButton(modal, { doc }), closeBtn);

  const conditions = extractModalConditions(modal);
  assert.deepEqual(conditions, [
    { requirement: "加入粉丝团", status: "已达成" },
    { requirement: "发送评论：好运来", status: "未达成" },
  ]);

  const btn = findModalActionButton(modal);
  assert.equal(btn, joinBtn);

  const decision = evaluateLotteryEligibility({
    conditions,
    buttonText: btn.textContent,
    remainingSeconds: 190,
  });
  assert.equal(decision.action, "join_comment");
  assert.equal(decision.command, "好运来");

  // 付费按钮同样会被语义识别并被付费安全闸门严格拦截
  const paidBtn = createEl("button", { text: "加入粉丝团(1钻石)" });
  const paidModal = createEl("div", { role: "dialog" }, [
    createEl("div", { text: "参与条件" }),
    paidBtn,
  ]);
  const foundPaid = findModalActionButton(paidModal);
  assert.equal(foundPaid, paidBtn);
  assert.equal(
    evaluateLotteryEligibility({ conditions: [], buttonText: foundPaid.textContent }).action,
    "skip"
  );
});

test("语义选择器在零哈希类名 DOM 中区分开奖结果弹窗与参与弹窗，并识别「知道了」按钮", () => {
  const knowBtn = createEl("button", { text: "知道了" });
  const lostDialog = createEl("div", { role: "dialog", "aria-modal": "true" }, [
    createEl("div", { text: "很遗憾，本次未抽中福袋" }),
    knowBtn,
  ]);
  const doc = createDoc([lostDialog]);

  // 结果弹窗不应被误判为参与弹窗
  assert.equal(findParticipationDialog({ doc }), null);
  assert.equal(findResultDialog({ doc }), lostDialog);
  assert.equal(findResultDismissButton(lostDialog), knowBtn);
});

test("Strategy 2 收紧：排除 PK/红包/任务/宝箱/非福袋文案倒计时卡片，保留纯倒计时与含福袋文案", () => {
  const pkCard = createEl("div", { role: "button" }, [
    createEl("svg"),
    createEl("span", { text: "PK倒计时 03:20" }),
  ]);
  const redPacketCard = createEl("div", { role: "button" }, [
    createEl("img"),
    createEl("span", { text: "红包雨 01:10" }),
  ]);
  const labeledPromoCard = createEl("div", { role: "button" }, [
    createEl("svg"),
    createEl("span", { text: "集赞活动 02:30" }),
  ]);
  const onlyNoiseDoc = createDoc([
    createEl("div", { id: "ShortTouchLayout" }, [pkCard, redPacketCard, labeledPromoCard]),
  ]);
  assert.equal(findLotteryEntry({ doc: onlyNoiseDoc }), null);

  // 点击坐标抖动严格落在包围盒 [25%, 75%] 内区，不锁死 50% 几何中心
  const rect = { left: 100, top: 200, width: 80, height: 40 };
  const pMin = computeJitteredClickPoint(rect, () => 0);
  const pMax = computeJitteredClickPoint(rect, () => 1);
  assert.deepEqual(pMin, { clientX: 120, clientY: 210 });
  assert.deepEqual(pMax, { clientX: 160, clientY: 230 });
});

test("mountLottery: 抖动递归 setTimeout 轮询、误点无弹窗立即退避防死循环、草稿冲突 10s 短重试", async () => {
  let clock = 100000;
  let clicks = 0;
  const scheduledDelays = [];
  let nextTimerId = 1;
  const activeTimers = new Map();

  const fakeCard = createEl("div", { role: "button", class: "ambiguous-card" }, [
    createEl("svg"),
    createEl("span", { text: "01:40" }),
  ]);
  fakeCard.click = () => {
    clicks += 1;
  };
  fakeCard.dispatchEvent = () => true;

  const layout = createEl("div", { id: "ShortTouchLayout" }, [fakeCard]);
  const doc = createDoc([layout]);

  let api = null;
  const ac = new AbortController();
  const stop = mountLottery({
    doc,
    signal: ac.signal,
    getSettings: () => ({ autoLottery: true, autoLotteryFollow: false }),
    onSettingChange: () => () => {},
    rng: () => 0.5, // 2600 + 0.5*(4800-2600) = 3700ms
    now: () => clock,
    dialogTimeoutMs: 500,
    sleepFn: async (ms) => {
      clock += ms;
    },
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      scheduledDelays.push(ms);
      activeTimers.set(id, fn);
      return id;
    },
    clearTimeout: (id) => {
      activeTimers.delete(id);
    },
    _exposeTestApi: (exposed) => {
      api = exposed;
    },
  });

  // 1. 首次挂载按 [2600, 4800]ms 抖动调度（非固定 3000ms setInterval）
  assert.equal(scheduledDelays.length, 1);
  assert.ok(scheduledDelays[0] >= 2600 && scheduledDelays[0] <= 4800);
  assert.equal(scheduledDelays[0], 3700);

  // 2. 点击 Strategy 2 卡片后未弹出福袋弹窗 -> 立即进入 >= 120s 退避，绝不每 3s 死循环重点击
  await api.runTick();
  assert.equal(clicks, 1);
  assert.equal(api.isEntryBackedOff(fakeCard, "semantic-structure"), true);

  // 20s 后再次 tick：即使全局 15s 冷却已过，该错误元素仍在 >= 120s 退避中，不会被再次点击
  clock += 20000;
  await api.runTick();
  assert.equal(clicks, 1);

  stop();
  ac.abort();

  // 3. 评论口令因 draft_active 跳过时仅按 10s 短重试，不锁整轮倒计时（180s）
  let clock2 = 200000;
  const closeBtn = createEl("button", { "aria-label": "关闭弹窗", text: "×" });
  closeBtn.click = () => {};
  closeBtn.dispatchEvent = () => true;
  const modal = createEl("div", { role: "dialog", "aria-modal": "true" }, [
    closeBtn,
    createEl("div", { text: "直播间福袋 倒计时 03:00" }),
    createEl("div", { text: "参与条件" }),
    createEl("div", {}, [
      createEl("span", { text: "发送评论：好运来" }),
      createEl("span", { text: "未达成" }),
    ]),
  ]);
  const doc2 = createDoc([modal]);
  let api2 = null;
  const ac2 = new AbortController();
  const stop2 = mountLottery({
    doc: doc2,
    signal: ac2.signal,
    getSettings: () => ({ autoLottery: true, autoLotteryFollow: false }),
    onSettingChange: () => () => {},
    chatSender: {
      sendChatDetailed: async () => ({ ok: false, reason: "draft_active" }),
      sendChat: async () => false,
    },
    rng: () => 0.25,
    now: () => clock2,
    sleepFn: async (ms) => {
      clock2 += ms;
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    _exposeTestApi: (exposed) => {
      api2 = exposed;
    },
  });

  await api2.runTick();
  assert.equal(api2.getCooldownUntil() - clock2, 10000, "draft_active 应按 10s 短重试而非锁整轮 180s");
  stop2();
  ac2.abort();
});
