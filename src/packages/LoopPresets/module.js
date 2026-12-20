import { defineModule } from "../../core/registry.js";
import { storage, STORAGE_KEYS } from "../../core/storage.js";
import { eventBus } from "../../core/eventBus.js";
import { chatSender } from "../../core/chatSender.js";
import { toast } from "../../common/dom.js";
import {
  LOOP_LIMIT_MIN_CEIL,
  LOOP_LIMIT_MIN_FLOOR,
  LOOP_MIN_FLOOR_MS,
  clampLoopTiming,
  createLoopPreset,
  createLoopRunner,
  deleteLoopPreset,
  normalizeLoopPresets,
  parseLoopLines,
  renameLoopPreset,
  resolveActivePreset,
  updateLoopPreset,
} from "../../lib/loopPresets.js";

/**
 * F042 多预设循环发送弹幕模块（`loop-presets`，`replaces: ["legacy-chat-loop"]`）：
 * - 多套命名预设存入分片 `dyex:loopPresets`（支持新建 / 切换 / 重命名 / 删除 / 编辑行 / 顺序或随机 / 限时 / BUG-5 硬钳位）；
 * - 严格遵守 #28 教训：运行中的循环定时器和状态仅锚定 `mount(roomCtx)` 的房间级 `ctx.signal`，
 *   面板 `sectionCtx` / `tabSignal` 绝不覆写房间级上下文，关闭面板或切换 Tab 绝不误杀运行中的循环；
 * - 经 `ctx.chatSender.sendChat(line, { record: false, source: "loop", allowExpand: false, respectDraft: true, minGapMs: clamped.loopMin })` 发送，
 *   遵守 BUG-7 与草稿礼让守卫，连续 3 次真实发送失败自动熔断停止；零外网语录 API。
 */

function notify(ctx, message, type = "info") {
  const bus = ctx?.eventBus || eventBus;
  if (bus?.listenerCount?.("ui:toast") > 0) {
    bus.emit("ui:toast", { message, msg: message, text: message, type });
    return;
  }
  toast(message, type);
}

function readPresetsBundle(store) {
  const s = store?.getSettings?.() || {};
  const rawShard = store?.getShard ? store.getShard(STORAGE_KEYS.LOOP_PRESETS, []) : [];
  const presets = normalizeLoopPresets(rawShard, s);
  const active = resolveActivePreset(presets, s.loopActivePresetId);
  return { presets, active };
}

function writePresetsBundle(store, presets, activeId) {
  const normalized = normalizeLoopPresets(presets);
  store.setShard(STORAGE_KEYS.LOOP_PRESETS, normalized);
  const active = resolveActivePreset(normalized, activeId);
  if (active && store.getSettings?.().loopActivePresetId !== active.id) {
    store.setSetting("loopActivePresetId", active.id);
  }
  return { presets: normalized, active };
}

// 房间级运行时锚点：严禁被面板 render 的 sectionCtx / tabSignal 覆盖
let mountedRoomCtx = null;
let mountedRunner = null;
const proxyStateListeners = new Set();

function broadcastState(snap) {
  for (const fn of Array.from(proxyStateListeners)) {
    try {
      fn(snap);
    } catch {}
  }
}

export function getLoopPresetState() {
  if (mountedRunner) return mountedRunner.getState();
  return {
    running: false,
    sentCount: 0,
    consecutiveFailures: 0,
    activePresetId: null,
    activePresetName: "",
    lastStopReason: null,
  };
}

export function isLoopPresetRunning() {
  return !!mountedRunner?.isRunning();
}

export function onLoopPresetState(fn) {
  if (typeof fn !== "function") return () => {};
  proxyStateListeners.add(fn);
  return () => proxyStateListeners.delete(fn);
}

/**
 * 启动循环发送：严格在房间级 `mountedRunner` 上执行，绝不接受外部 `tabSignal`。
 */
export function startLoopPreset({ presetId = null } = {}) {
  if (!mountedRunner) return false;
  return mountedRunner.start({ presetId });
}

export function stopLoopPreset(reason = "manual") {
  if (!mountedRunner) return false;
  return mountedRunner.stop(reason);
}

/** 挂载房间级循环发送运行时（严格绑定 `roomCtx.signal`） */
export function mountLoopPresets(roomCtx = {}) {
  if (mountedRunner) {
    try {
      mountedRunner.dispose();
    } catch {}
    mountedRunner = null;
  }

  mountedRoomCtx = roomCtx || {};
  const store = roomCtx.storage || storage;
  const sender = roomCtx.chatSender || chatSender;

  const runner = createLoopRunner({
    roomSignal: roomCtx.signal || null,
    chatSender: sender,
    getPreset: (presetId) => {
      const { presets, active } = readPresetsBundle(store);
      const target = presetId ? presets.find((p) => p.id === presetId) || active : active;
      if (!target) return null;
      const clamped = clampLoopTiming(target);
      return { ...target, ...clamped };
    },
    onNotify: (msg, type) => notify(mountedRoomCtx, msg, type),
    ...(typeof roomCtx.setTimeoutFn === "function" ? { setTimeoutFn: roomCtx.setTimeoutFn } : {}),
    ...(typeof roomCtx.clearTimeoutFn === "function"
      ? { clearTimeoutFn: roomCtx.clearTimeoutFn }
      : {}),
    ...(typeof roomCtx.rng === "function" ? { rng: roomCtx.rng } : {}),
  });

  const offRunnerState = runner.onState(broadcastState);
  mountedRunner = runner;

  let cleaned = false;
  const dispose = () => {
    if (cleaned) return;
    cleaned = true;
    offRunnerState?.();
    runner.dispose();
    if (mountedRunner === runner) {
      mountedRunner = null;
    }
    if (mountedRoomCtx === roomCtx) {
      mountedRoomCtx = null;
    }
    broadcastState(getLoopPresetState());
  };

  roomCtx.onCleanup?.(dispose);
  return dispose;
}

function formatStatusText(runState, activePreset) {
  if (runState.running) {
    const presetLabel = runState.activePresetName || activePreset?.name || "";
    const failHint =
      runState.consecutiveFailures > 0 ? ` · 失败 ${runState.consecutiveFailures}/3` : "";
    return `运行中「${presetLabel}」· 已发 ${runState.sentCount} 条${failHint}`;
  }
  if (runState.lastStopReason === "circuit_breaker") {
    return "已熔断停止（连续 3 次发送失败）";
  }
  if (runState.lastStopReason === "time_limit") {
    return `已定时停止 · 共发 ${runState.sentCount} 条`;
  }
  const lineCount = activePreset?.lines?.length || 0;
  return `待机 · 当前预设 ${lineCount} 条`;
}

function renderLoopPresetsPanel(container, sectionCtx = {}) {
  const doc = container.ownerDocument || document;
  const store = sectionCtx.storage || storage;

  // 1. 预设切换与增删栏
  const presetBar = doc.createElement("div");
  presetBar.className = "dyex-row";

  const presetSelect = doc.createElement("select");
  presetSelect.className = "dyex-select dyex-grow";
  presetSelect.setAttribute("aria-label", "选择循环预设");

  const addBtn = doc.createElement("button");
  addBtn.type = "button";
  addBtn.className = "dyex-btn dyex-btn-sm";
  addBtn.textContent = "新建";
  addBtn.title = "新建一套循环预设";

  const delBtn = doc.createElement("button");
  delBtn.type = "button";
  delBtn.className = "dyex-btn dyex-btn-danger dyex-btn-sm";
  delBtn.textContent = "删除";
  delBtn.title = "删除当前选中的预设";

  presetBar.append(presetSelect, addBtn, delBtn);

  // 2. 内联预设重命名栏（免弹窗 prompt）
  const nameRow = doc.createElement("div");
  nameRow.className = "dyex-row";

  const nameLabel = doc.createElement("span");
  nameLabel.className = "dyex-label";
  nameLabel.textContent = "预设名称";

  const nameInput = doc.createElement("input");
  nameInput.type = "text";
  nameInput.className = "dyex-input dyex-grow";
  nameInput.placeholder = "输入预设名称";
  nameInput.maxLength = 32;

  const renameBtn = doc.createElement("button");
  renameBtn.type = "button";
  renameBtn.className = "dyex-btn dyex-btn-sm";
  renameBtn.textContent = "改名";

  nameRow.append(nameLabel, nameInput, renameBtn);

  // 3. 弹幕列表编辑框
  const linesWrap = doc.createElement("div");
  linesWrap.className = "dyex-row-stack";

  const linesLabel = doc.createElement("span");
  linesLabel.className = "dyex-desc";
  linesLabel.textContent = "循环弹幕文案（一行一条，支持 [微笑] 表情）";

  const textArea = doc.createElement("textarea");
  textArea.className = "dyex-textarea";
  textArea.rows = 4;
  textArea.placeholder = "一行一条，例如：\n主播666\n支持主播[微笑]";

  linesWrap.append(linesLabel, textArea);

  // 4. 发送间隔行（BUG-5 硬性 >= 1000ms）
  const gapRow = doc.createElement("div");
  gapRow.className = "dyex-row";

  const gapLabel = doc.createElement("span");
  gapLabel.className = "dyex-label";
  gapLabel.textContent = "间隔";

  const gapCtrl = doc.createElement("div");
  gapCtrl.className = "dyex-row-inline";

  const minInput = doc.createElement("input");
  minInput.type = "number";
  minInput.className = "dyex-input dyex-input-num";
  minInput.min = String(LOOP_MIN_FLOOR_MS);
  minInput.step = "500";

  const tilde = doc.createElement("span");
  tilde.className = "dyex-desc";
  tilde.textContent = "~";

  const maxInput = doc.createElement("input");
  maxInput.type = "number";
  maxInput.className = "dyex-input dyex-input-num";
  maxInput.min = String(LOOP_MIN_FLOOR_MS);
  maxInput.step = "500";

  const msLabel = doc.createElement("span");
  msLabel.className = "dyex-desc";
  msLabel.textContent = "ms（最低 1000）";

  gapCtrl.append(minInput, tilde, maxInput, msLabel);
  gapRow.append(gapLabel, gapCtrl);

  // 5. 定时上限与顺序/随机开关行
  const optRow = doc.createElement("div");
  optRow.className = "dyex-row";

  const limitCtrl = doc.createElement("div");
  limitCtrl.className = "dyex-row-inline";

  const limitLabel = doc.createElement("span");
  limitLabel.className = "dyex-label";
  limitLabel.textContent = "限时";

  const limitInput = doc.createElement("input");
  limitInput.type = "number";
  limitInput.className = "dyex-input dyex-input-num";
  limitInput.min = String(LOOP_LIMIT_MIN_FLOOR);
  limitInput.max = String(LOOP_LIMIT_MIN_CEIL);

  const limitUnit = doc.createElement("span");
  limitUnit.className = "dyex-desc";
  limitUnit.textContent = "分钟";

  limitCtrl.append(limitLabel, limitInput, limitUnit);

  const randWrap = doc.createElement("label");
  randWrap.className = "dyex-label";
  randWrap.style.cursor = "pointer";

  const randInput = doc.createElement("input");
  randInput.type = "checkbox";
  randInput.className = "dyex-switch";

  const randText = doc.createElement("span");
  randText.textContent = "随机顺序";

  randWrap.append(randInput, randText);
  optRow.append(limitCtrl, randWrap);

  // 6. 启停控制与状态行
  const actionRow = doc.createElement("div");
  actionRow.className = "dyex-row";

  const toggleBtn = doc.createElement("button");
  toggleBtn.type = "button";
  toggleBtn.className = "dyex-btn dyex-btn-primary";

  const statusBadge = doc.createElement("span");
  statusBadge.className = "dyex-badge";

  actionRow.append(toggleBtn, statusBadge);

  const hint = doc.createElement("p");
  hint.className = "dyex-hint";
  hint.textContent =
    "礼让手动草稿，不记入发送历史；连续 3 次发送失败自动熔断停止，关闭面板或切 Tab 不中断运行。";

  container.append(presetBar, nameRow, linesWrap, gapRow, optRow, actionRow, hint);

  let currentActiveId = "";

  function syncRunUi(runState = getLoopPresetState()) {
    const { active } = readPresetsBundle(store);
    toggleBtn.textContent = runState.running ? "停止发送" : "开始发送";
    toggleBtn.className = runState.running
      ? "dyex-btn dyex-btn-danger"
      : "dyex-btn dyex-btn-primary";
    statusBadge.textContent = formatStatusText(runState, active);
  }

  function renderFromStore() {
    const { presets, active } = readPresetsBundle(store);
    currentActiveId = active.id;

    presetSelect.replaceChildren();
    for (const p of presets) {
      const opt = doc.createElement("option");
      opt.value = p.id;
      opt.textContent = `${p.name}（${p.lines.length} 条）`;
      presetSelect.appendChild(opt);
    }
    presetSelect.value = active.id;
    delBtn.disabled = presets.length <= 1 && active.lines.length === 0;

    if (doc.activeElement !== nameInput) {
      nameInput.value = active.name;
    }
    const joinedLines = active.lines.join("\n");
    if (doc.activeElement !== textArea) {
      textArea.value = joinedLines;
    }
    minInput.value = String(active.loopMin);
    maxInput.value = String(active.loopMax);
    limitInput.value = String(active.loopLimitMin);
    randInput.checked = !!active.loopRandom;

    syncRunUi();
  }

  function commitActivePatch(patch) {
    const { presets, active } = readPresetsBundle(store);
    const targetId = currentActiveId || active.id;
    const { presets: next, preset } = updateLoopPreset(presets, targetId, patch);
    writePresetsBundle(store, next, preset ? preset.id : targetId);
    renderFromStore();
  }

  function commitRename() {
    const nextName = nameInput.value.trim();
    if (!nextName) {
      renderFromStore();
      nameInput.value = readPresetsBundle(store).active.name;
      return;
    }
    const { presets, active } = readPresetsBundle(store);
    const targetId = currentActiveId || active.id;
    const { presets: next, preset, changed } = renameLoopPreset(presets, targetId, nextName);
    if (changed) {
      writePresetsBundle(store, next, targetId);
      notify(sectionCtx, `已重命名为「${preset?.name || nextName}」`, "success");
    }
    renderFromStore();
    nameInput.value = readPresetsBundle(store).active.name;
  }

  presetSelect.addEventListener("change", () => {
    const nextId = presetSelect.value;
    store.setSetting("loopActivePresetId", nextId);
    currentActiveId = nextId;
    renderFromStore();
  });

  addBtn.addEventListener("click", () => {
    const { presets } = readPresetsBundle(store);
    const { presets: next, preset, limited } = createLoopPreset(presets);
    if (limited) {
      notify(sectionCtx, "已达预设数量上限", "info");
      return;
    }
    writePresetsBundle(store, next, preset.id);
    currentActiveId = preset.id;
    renderFromStore();
    nameInput.value = preset.name;
    textArea.value = "";
    notify(sectionCtx, `已新建「${preset.name}」`, "success");
  });

  delBtn.addEventListener("click", () => {
    const { presets, active } = readPresetsBundle(store);
    const targetId = currentActiveId || active.id;
    const target = presets.find((p) => p.id === targetId);
    const { presets: next, nextActiveId, deleted } = deleteLoopPreset(presets, targetId);
    if (!deleted) return;
    writePresetsBundle(store, next, nextActiveId);
    currentActiveId = nextActiveId;
    renderFromStore();
    notify(sectionCtx, target ? `已删除「${target.name}」` : "已重置默认预设", "info");
  });

  renameBtn.addEventListener("click", commitRename);
  nameInput.addEventListener("change", commitRename);
  nameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitRename();
    }
  });

  textArea.addEventListener("change", () => {
    commitActivePatch({ lines: parseLoopLines(textArea.value) });
  });

  minInput.addEventListener("change", () => {
    const rawMin = Number(minInput.value);
    commitActivePatch({ loopMin: Number.isFinite(rawMin) ? rawMin : 0 });
  });

  maxInput.addEventListener("change", () => {
    const rawMax = Number(maxInput.value);
    commitActivePatch({ loopMax: Number.isFinite(rawMax) ? rawMax : 0 });
  });

  limitInput.addEventListener("change", () => {
    const rawLimit = Number(limitInput.value);
    commitActivePatch({ loopLimitMin: Number.isFinite(rawLimit) ? rawLimit : 0 });
  });

  randInput.addEventListener("change", () => {
    commitActivePatch({ loopRandom: randInput.checked });
  });

  toggleBtn.addEventListener("click", () => {
    if (isLoopPresetRunning()) {
      stopLoopPreset("manual");
      return;
    }
    // 启动前先落盘当前未失焦的文案与参数，但不把 sectionCtx / tabSignal 传给房间级 runner
    const parseOptNum = (raw) => {
      const trimmed = String(raw ?? "").trim();
      return trimmed === "" ? undefined : Number(trimmed);
    };
    commitActivePatch({
      lines: parseLoopLines(textArea.value),
      loopMin: parseOptNum(minInput.value),
      loopMax: parseOptNum(maxInput.value),
      loopLimitMin: parseOptNum(limitInput.value),
      loopRandom: randInput.checked,
    });
    startLoopPreset({ presetId: currentActiveId });
  });

  renderFromStore();

  const offState = onLoopPresetState(syncRunUi);
  const offShard = store.onShardChange(STORAGE_KEYS.LOOP_PRESETS, renderFromStore);
  const offSetting = (sectionCtx.onSettingChange || store.onSettingChange)((key) => {
    if (key === "loopActivePresetId") renderFromStore();
  });

  // 切 Tab 或关闭面板仅清理面板 UI 订阅，严禁停止房间级运行中的循环
  const cleanup = () => {
    offState?.();
    offShard?.();
    offSetting?.();
  };
  sectionCtx.onCleanup?.(cleanup);
  return cleanup;
}

const loopPresetsModule = defineModule({
  id: "loop-presets",
  name: "多预设循环发送",
  tab: "interact",
  order: 30,
  routes: ["room"],
  replaces: ["legacy-chat-loop"],
  settings: {
    loopActivePresetId: { type: "string", default: "" },
    loopMin: { type: "number", min: 1000, max: 600000, integer: true, default: 3000 },
    loopMax: { type: "number", min: 1000, max: 600000, integer: true, default: 5000 },
    loopLimitMin: { type: "number", min: 1, max: 1440, integer: true, default: 5 },
    loopRandom: { type: "boolean", default: false },
  },
  panel: {
    id: "loop-presets:panel",
    title: "多预设循环发送（需登录）",
    tab: "interact",
    order: 30,
    render: renderLoopPresetsPanel,
  },
  mount(roomCtx = {}) {
    return mountLoopPresets(roomCtx);
  },
});

export default loopPresetsModule;
