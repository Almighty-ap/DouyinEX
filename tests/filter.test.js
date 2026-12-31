import test from "node:test";
import assert from "node:assert/strict";
import {
  parseKeywords,
  matchKeywords,
  parseLevelFromSrc,
  createRepeatFilter,
  createDomRepeatTracker,
  isActionableChatText,
} from "../src/lib/filter.js";
import { createStorage, createMemoryBackend } from "../src/core/storage.js";

test("parseKeywords 支持子串与正则，忽略空行与非法正则", () => {
  const rules = parseKeywords("刷屏\n\n/^6{3,}$/i\n/(/\n");
  assert.equal(rules.length, 3);
  assert.equal(rules[0].type, "str");
  assert.equal(rules[1].type, "re");
  assert.equal(rules[2].type, "str"); // 非法正则退化
});

test("matchKeywords 命中判断", () => {
  const rules = parseKeywords("刷屏\n/^6{3,}$/");
  assert.equal(matchKeywords("不要刷屏", rules), true);
  assert.equal(matchKeywords("6666", rules), true);
  assert.equal(matchKeywords("66", rules), false);
});

test("parseLevelFromSrc 提取用户等级", () => {
  const src = "https://p11.douyinpic.com/img/webcast/new_user_grade_level_v1_9.png~tplv-obj.image";
  assert.equal(parseLevelFromSrc(src), 9);
  assert.equal(parseLevelFromSrc("https://x/y.png"), null);
  assert.equal(parseLevelFromSrc(undefined), null);
});

test("isActionableChatText 只给正常聊天正文挂 +1 / 收藏", () => {
  assert.equal(isActionableChatText("小明：这波操作可以"), true);
  assert.equal(isActionableChatText("  来了 "), false); // 进场提示
  assert.equal(isActionableChatText("亚托狗史 来了"), false);
  assert.equal(isActionableChatText(""), false); // 空正文（系统占位条目）
  assert.equal(isActionableChatText("   "), false);
  assert.equal(isActionableChatText(null), false);
  assert.equal(isActionableChatText(undefined), false);
  assert.equal(isActionableChatText("来了就别走"), true); // 只在结尾判定进场
});

test("createRepeatFilter 窗口内重复判定，过期后重置", () => {
  const isRepeat = createRepeatFilter(1000);
  assert.equal(isRepeat("哈哈", 0), false);
  assert.equal(isRepeat("哈哈", 500), true);
  assert.equal(isRepeat("哈哈", 2000), false);
});

test("createRepeatFilter 空串/纯空白守卫、reset() 与 FIFO 上限淘汰", () => {
  const isRepeat = createRepeatFilter(10000, 2);

  // 空串、纯空白、null/undefined 恒返回 false，且不污染 seen
  assert.equal(isRepeat("", 0), false);
  assert.equal(isRepeat("", 10), false);
  assert.equal(isRepeat("   \t\n ", 20), false);
  assert.equal(isRepeat("   ", 30), false);
  assert.equal(isRepeat(null, 40), false);
  assert.equal(isRepeat(undefined, 50), false);

  // 首尾空白归一化
  assert.equal(isRepeat(" 哈哈 ", 100), false);
  assert.equal(isRepeat("哈哈", 200), true);

  // reset() 立即清空窗口状态
  isRepeat.reset();
  assert.equal(isRepeat("哈哈", 250), false);

  // 超过 max=2 时按 FIFO 逐条淘汰最旧项，绝不整表清空导致漏网
  isRepeat.reset();
  assert.equal(isRepeat("a", 1000), false);
  assert.equal(isRepeat("b", 1010), false);
  assert.equal(isRepeat("c", 1020), false); // 淘汰最旧的 "a"，保留 "b" 与 "c"
  assert.equal(isRepeat("b", 1030), true);
  assert.equal(isRepeat("c", 1040), true);
  assert.equal(isRepeat("a", 1050), false); // "a" 已被淘汰
});

test("createDomRepeatTracker 空正文守卫、固定首见时间戳不续期、同节点幂等与行归属边界", () => {
  let now = 0;
  const liveMap = new WeakMap();
  const tracker = createDomRepeatTracker({
    windowMs: 10000,
    max: 3,
    getOwnerKey: (el) => liveMap.get(el) || "",
    getNow: () => now,
  });

  const makeEl = (text) => {
    const el = { isConnected: true };
    liveMap.set(el, text);
    return el;
  };

  // 空串/纯空白直接放行，不污染 seen
  const empty1 = makeEl("");
  const empty2 = makeEl("   ");
  assert.equal(tracker.shouldBlock(empty1, { content: "", ownerKey: "" }), false);
  assert.equal(tracker.shouldBlock(empty2, { content: "   ", ownerKey: "   " }), false);

  // t=0 首次放行 winner
  const el1 = makeEl("张三：666");
  assert.equal(tracker.shouldBlock(el1, { content: "666", ownerKey: "张三：666" }), false);

  // 同节点幂等：重评、新增/移除前缀徽章词、无昵称补全为「用户名：正文」均不翻转
  liveMap.set(el1, "铁粉 张三：666");
  assert.equal(tracker.shouldBlock(el1, { content: "666", ownerKey: "铁粉 张三：666" }), false);
  liveMap.set(el1, "张三：666");
  assert.equal(tracker.shouldBlock(el1, { content: "666", ownerKey: "张三：666" }), false);

  const elProg = makeEl("777");
  assert.equal(tracker.shouldBlock(elProg, { content: "777", ownerKey: "777" }), false);
  liveMap.set(elProg, "王五：777");
  assert.equal(tracker.shouldBlock(elProg, { content: "777", ownerKey: "王五：777" }), false);

  // t=6000 不同用户重复：拦截，且不得续期 winner 时间戳
  now = 6000;
  const el2 = makeEl("李四：666");
  assert.equal(tracker.shouldBlock(el2, { content: "666", ownerKey: "李四：666" }), true);
  // 用户名后缀巧合但不带空白边界（小张三 vs 张三）必须判为不同用户并拦截
  const elSimilar = makeEl("小张三：666");
  assert.equal(tracker.shouldBlock(elSimilar, { content: "666", ownerKey: "小张三：666" }), true);

  // t=9000 原槽位平移到 el0，原 el1 覆写为别的消息：所有权转移且 ts 仍固定为 0
  now = 9000;
  liveMap.set(el1, "赵六：hi");
  const el0 = makeEl("张三：666");
  assert.equal(tracker.shouldBlock(el0, { content: "666", ownerKey: "张三：666" }), false);

  // 同槽位复用给不同用户（同正文）必须穿透同节点快路径并拦截
  liveMap.set(el0, "李四：666");
  assert.equal(tracker.shouldBlock(el0, { content: "666", ownerKey: "李四：666" }), true);

  // t=10500 超过首次放行 ts=0 + 10000ms：过期放行（证明 6000ms 拦截与 9000ms 移位均未续期）
  now = 10500;
  const el3 = makeEl("钱七：666");
  assert.equal(tracker.shouldBlock(el3, { content: "666", ownerKey: "钱七：666" }), false);
});

test("createDomRepeatTracker 稳定 msgId 幂等、同用户并发连发、卸载重挂载、FIFO 淘汰与 reset", () => {
  const liveMap = new WeakMap();
  const tracker = createDomRepeatTracker({
    windowMs: 10000,
    max: 2,
    getOwnerKey: (el) => liveMap.get(el) || "",
  });

  const makeEl = (text, connected = true) => {
    const el = { isConnected: connected };
    liveMap.set(el, text);
    return el;
  };

  // 同用户并发连发两条同时在 DOM 中：第 1 条放行，第 2 条拦截
  const a1 = makeEl("张三：冲");
  const a2 = makeEl("张三：冲");
  assert.equal(tracker.shouldBlock(a1, { content: "冲", ownerKey: "张三：冲", now: 100 }), false);
  assert.equal(tracker.shouldBlock(a2, { content: "冲", ownerKey: "张三：冲", now: 200 }), true);

  // 原节点卸载重挂载：a1 断开后 a3 承接放行，不自杀
  a1.isConnected = false;
  const a3 = makeEl("张三：冲");
  assert.equal(tracker.shouldBlock(a3, { content: "冲", ownerKey: "张三：冲", now: 300 }), false);

  // 稳定 msgId 终身幂等，异 msgId 精准拦截
  const m1 = makeEl("小红：棒");
  const m1Clone = makeEl("小红：棒");
  const m2 = makeEl("小红：棒");
  assert.equal(
    tracker.shouldBlock(m1, { content: "棒", ownerKey: "小红：棒", msgId: "id-1", now: 400 }),
    false
  );
  assert.equal(
    tracker.shouldBlock(m1Clone, { content: "棒", ownerKey: "小红：棒", msgId: "id-1", now: 500 }),
    false
  );
  assert.equal(
    tracker.shouldBlock(m2, { content: "棒", ownerKey: "小红：棒", msgId: "id-2", now: 600 }),
    true
  );
  // 同一槽位覆写新 msgId 不误走旧 msgId 快路径
  assert.equal(
    tracker.shouldBlock(m1, { content: "棒", ownerKey: "小红：棒", msgId: "id-3", now: 650 }),
    true
  );

  // FIFO max=2：插入第 3 个正文 "赞" 时淘汰最旧的 "冲"，保留 "棒" 与 "赞"
  const z1 = makeEl("小蓝：赞");
  assert.equal(tracker.shouldBlock(z1, { content: "赞", ownerKey: "小蓝：赞", now: 700 }), false);
  const bDup = makeEl("小黑：棒");
  assert.equal(tracker.shouldBlock(bDup, { content: "棒", ownerKey: "小黑：棒", now: 750 }), true);
  const cFresh = makeEl("小白：冲");
  assert.equal(tracker.shouldBlock(cFresh, { content: "冲", ownerKey: "小白：冲", now: 800 }), false);

  // reset() 清空全部内部状态（seen、msgIdState、itemState）
  tracker.reset();
  assert.equal(
    tracker.shouldBlock(m2, { content: "棒", ownerKey: "小红：棒", msgId: "id-2", now: 850 }),
    false
  );
});

test("createDomRepeatTracker 空正文复用与 forgetItem 清理残留 itemState，超窗后不永久误杀", () => {
  const liveMap = new WeakMap();
  const tracker = createDomRepeatTracker({
    windowMs: 10000,
    getOwnerKey: (el) => liveMap.get(el) || "",
  });

  const makeEl = (text) => {
    const el = { isConnected: true };
    liveMap.set(el, text);
    return el;
  };

  // 场景 A：槽位复用为空正文时清除旧 itemState
  const e1 = makeEl("张三：666");
  const e2 = makeEl("李四：666");
  assert.equal(tracker.shouldBlock(e1, { content: "666", ownerKey: "张三：666", now: 0 }), false);
  assert.equal(tracker.shouldBlock(e2, { content: "666", ownerKey: "李四：666", now: 100 }), true);

  liveMap.set(e2, "王五：");
  assert.equal(tracker.shouldBlock(e2, { content: "", ownerKey: "", now: 500 }), false);

  liveMap.set(e2, "李四：666");
  assert.equal(
    tracker.shouldBlock(e2, { content: "666", ownerKey: "李四：666", now: 15000 }),
    false
  );

  // 场景 B：forgetItem 清除被无状态规则短路槽位的旧 itemState
  const rA = makeEl("甲：888");
  const rB = makeEl("乙：888");
  assert.equal(tracker.shouldBlock(rA, { content: "888", ownerKey: "甲：888", now: 20000 }), false);
  assert.equal(tracker.shouldBlock(rB, { content: "888", ownerKey: "乙：888", now: 20100 }), true);

  tracker.forgetItem(rB);
  liveMap.set(rB, "乙：888");
  assert.equal(
    tracker.shouldBlock(rB, { content: "888", ownerKey: "乙：888", now: 36000 }),
    false
  );
});

test("BUG-5：storage 配置层强锁 loopMin >= 1000、loopMax >= loopMin、loopLimitMin >= 1", () => {
  const store = createStorage({ backend: createMemoryBackend() });
  assert.equal(store.setSetting("loopMin", 0), 1000);
  assert.equal(store.setSetting("loopMax", 200), 1000);
  assert.equal(store.setSetting("loopLimitMin", 0), 1);
});
