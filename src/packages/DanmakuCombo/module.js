import { defineModule } from "../../core/registry.js";
import { storage } from "../../core/storage.js";
import { danmakuBridge } from "../../core/danmakuBridge.js";
import * as coreStyles from "../../core/styles.js";
import { isElement } from "../../core/player.js";
import { createBoundUi } from "../Panel/ui.js";
import {
  COMBO_WINDOW_MIN_SEC,
  COMBO_WINDOW_MAX_SEC,
  COMBO_WINDOW_DEFAULT_SEC,
  COMBO_MAX_FONT_MIN,
  COMBO_MAX_FONT_MAX,
  COMBO_MAX_FONT_DEFAULT,
  COMBO_DEFAULT_MAX_BUCKETS,
  createComboTracker,
} from "../../lib/barrageCombo.js";

export const COMBO_STYLE_ID = "dyex-danmaku-combo";

export const COMBO_CSS = `
/* F049 悬浮弹幕重复聚合（×N）角标与热度缩放样式（Light DOM） */
#dyex-dm-layer .dyex-dm-item.dyex-combo-active {
  transition: font-size 0.22s ease-out;
  z-index: 1;
}

#dyex-dm-layer .dyex-combo-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  margin-left: 6px;
  padding: 0 7px;
  border-radius: 999px;
  font-size: 0.68em;
  font-weight: 800;
  line-height: 1.38;
  letter-spacing: 0.2px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  color: #ffffff;
  background: linear-gradient(135deg, #f59e0b, #f97316);
  border: 1px solid rgba(255, 255, 255, 0.35);
  box-shadow: 0 1px 6px rgba(0, 0, 0, 0.45);
  text-shadow: 0 1px 2px rgba(0, 0, 0, 0.45);
  transform-origin: center center;
  will-change: transform;
}

#dyex-dm-layer .dyex-combo-badge[data-heat="2"] {
  background: linear-gradient(135deg, #f97316, #fe2c55);
  box-shadow: 0 2px 10px rgba(254, 44, 85, 0.5);
}

#dyex-dm-layer .dyex-combo-badge[data-heat="3"] {
  background: linear-gradient(135deg, #fe2c55, #ff2e93);
  border-color: rgba(255, 232, 163, 0.72);
  box-shadow: 0 2px 14px rgba(254, 44, 85, 0.68);
}

@keyframes dyex-combo-pop {
  0% { transform: scale(1); }
  35% { transform: scale(1.38); }
  70% { transform: scale(0.92); }
  100% { transform: scale(1); }
}

#dyex-dm-layer .dyex-combo-badge.is-pop {
  animation: dyex-combo-pop 0.3s cubic-bezier(0.22, 1.35, 0.36, 1);
}
`;

function isTargetAlive(target) {
  if (!target || !isElement(target.el) || !target.el.isConnected) return false;
  const state = target.anim?.playState;
  if (state === "finished" || state === "idle") return false;

  // 若弹幕主体已经飘离画面左侧边缘，则视为过期，允许重新发射可见新弹幕
  try {
    if (
      isElement(target.layer) &&
      typeof target.el.getBoundingClientRect === "function" &&
      typeof target.layer.getBoundingClientRect === "function"
    ) {
      const ir = target.el.getBoundingClientRect();
      const lr = target.layer.getBoundingClientRect();
      if (lr.width > 0 && ir.width > 0 && ir.right <= lr.left + 16) {
        return false;
      }
    }
  } catch {}

  return true;
}

function triggerPopAnimation(badge, popAnims) {
  if (!isElement(badge)) return;
  if (typeof badge.animate === "function") {
    const prev = popAnims.get(badge);
    if (prev) {
      try {
        prev.cancel();
      } catch {}
    }
    try {
      const anim = badge.animate(
        [
          { transform: "scale(1)" },
          { transform: "scale(1.38)", offset: 0.35 },
          { transform: "scale(0.92)", offset: 0.7 },
          { transform: "scale(1)" },
        ],
        { duration: 300, easing: "cubic-bezier(0.22, 1.35, 0.36, 1)" }
      );
      popAnims.set(badge, anim);
      return;
    } catch {}
  }

  // WAAPI 不可用时的轻量 CSS class 回退
  badge.classList.remove("is-pop");
  void badge.offsetWidth;
  badge.classList.add("is-pop");
}

function updateTargetInPlace(target, merged, popAnims) {
  const el = target?.el;
  if (!isElement(el) || !el.isConnected) return false;

  const doc = el.ownerDocument || (typeof document !== "undefined" ? document : null);
  if (!doc) return false;

  const host = isElement(target.bodyEl) && target.bodyEl.isConnected ? target.bodyEl : el;
  let badge = target.badgeEl;
  if (!isElement(badge) || !badge.isConnected) {
    badge = doc.createElement("span");
    badge.className = "dyex-combo-badge";
    host.append(badge);
    target.badgeEl = badge;
  }

  badge.textContent = merged.badge;
  badge.dataset.heat = String(merged.heat);
  el.classList.add("dyex-combo-active");
  el.dataset.dyexComboCount = String(merged.count);
  el.style.fontSize = `${merged.fontSize}px`;
  triggerPopAnimation(badge, popAnims);
  return true;
}

function bindAnimationCleanup(anim, onDone) {
  if (!anim) return () => {};
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    onDone();
  };

  // 使用 addEventListener 而非覆盖 anim.onfinish，确保绝不破坏 Layer.js 的节点清理回调
  if (typeof anim.addEventListener === "function") {
    anim.addEventListener("finish", finish, { once: true });
    anim.addEventListener("cancel", finish, { once: true });
    return () => {
      try {
        anim.removeEventListener?.("finish", finish);
        anim.removeEventListener?.("cancel", finish);
      } catch {}
    };
  }

  if (anim.finished && typeof anim.finished.then === "function") {
    anim.finished.then(finish, finish);
  }
  return () => {};
}

export function mountDanmakuCombo(ctx = {}) {
  const store = ctx.storage || storage;
  const bridge = ctx.danmakuBridge || danmakuBridge;
  const styleSvc = ctx.styles || coreStyles;
  const doc = ctx.doc || (typeof document !== "undefined" ? document : null);
  const signal = ctx.signal || null;

  const getS = () =>
    typeof ctx.getSettings === "function" ? ctx.getSettings() : store.getSettings();
  const isAborted = () => !!signal?.aborted;

  const popAnims = new WeakMap();
  const animUnsubs = new WeakMap();
  let styleApplied = false;

  const tracker = createComboTracker({
    windowSec: getS().dmComboWindowSec ?? COMBO_WINDOW_DEFAULT_SEC,
    maxScaleFont: getS().dmComboMaxScaleFont ?? COMBO_MAX_FONT_DEFAULT,
    normalize: getS().dmComboNormalize !== false,
    maxBuckets: COMBO_DEFAULT_MAX_BUCKETS,
    isAlive: isTargetAlive,
    onEvict(bucket) {
      const target = bucket?.target;
      if (target && isElement(target.el)) {
        const unbind = animUnsubs.get(target.el);
        if (unbind) {
          unbind();
          animUnsubs.delete(target.el);
        }
      }
    },
  });

  function syncStyle(enabled) {
    if (!doc?.head) return;
    if (enabled) {
      if (!styleApplied) {
        styleSvc.applyStyle(doc.head, COMBO_STYLE_ID, COMBO_CSS);
        styleApplied = true;
      }
    } else if (styleApplied) {
      styleSvc.removeStyle(doc.head, COMBO_STYLE_ID);
      styleApplied = false;
    }
  }

  function syncFromSettings() {
    const s = getS();
    tracker.configure({
      windowSec: s.dmComboWindowSec ?? COMBO_WINDOW_DEFAULT_SEC,
      maxScaleFont: s.dmComboMaxScaleFont ?? COMBO_MAX_FONT_DEFAULT,
      normalize: s.dmComboNormalize !== false,
    });
    const active = !!s.dmComboEnabled;
    syncStyle(active);
    if (!active) {
      tracker.clear("disabled");
    }
  }

  syncFromSettings();

  const unsubPre = bridge.registerPreprocessor(
    (item) => {
      if (isAborted()) return;
      const s = getS();
      if (!s.dmComboEnabled) return;
      if (!item || item.isGift || !item.text) return;

      const res = tracker.tryMerge(item.text);
      if (res.merged) {
        if (updateTargetInPlace(res.target, res, popAnims)) {
          return { action: "consume" };
        }
        // 目标节点恰好在渲染瞬间失活，移除失效桶并允许新弹幕正常上屏
        tracker.remove(res.key, res.target);
      }

      if (res.key) {
        return { ...item, _dyexComboKey: res.key };
      }
    },
    { id: "danmaku-combo", priority: 20, signal }
  );

  const unsubPost = bridge.registerPostRender(
    (el, item, api = {}) => {
      if (isAborted() || !isElement(el)) return;
      const s = getS();
      if (!s.dmComboEnabled) return;
      if (!item || item.isGift || !item.text) return;

      const key = item._dyexComboKey || tracker.getKey(item.text);
      if (!key) return;

      const bodyEl =
        (isElement(api.bodyEl) && api.bodyEl) || el.querySelector?.(".dyex-dm-text") || el;
      const target = {
        el,
        bodyEl,
        layer: api.layer || el.parentElement || null,
        anim: api.anim || null,
        badgeEl: null,
      };
      const baseFontSize =
        Number.isFinite(Number(api.style?.fontSize))
          ? Number(api.style.fontSize)
          : parseFloat(el.style?.fontSize) || 20;

      tracker.register(item.text, target, { baseFontSize, key });

      const unbind = bindAnimationCleanup(api.anim, () => {
        animUnsubs.delete(el);
        tracker.remove(key, target);
      });
      animUnsubs.set(el, unbind);
    },
    { id: "danmaku-combo", priority: 20, signal }
  );

  const registerInterval =
    typeof ctx.setInterval === "function" ? ctx.setInterval : (fn, ms) => setInterval(fn, ms);
  const sweepId = registerInterval(() => {
    if (!isAborted()) tracker.purge();
  }, 5000);

  const unsubSetting = (ctx.onSettingChange || store.onSettingChange)((key, value) => {
    if (isAborted()) return;
    if (
      key === "dmComboEnabled" ||
      key === "dmComboWindowSec" ||
      key === "dmComboMaxScaleFont" ||
      key === "dmComboNormalize"
    ) {
      syncFromSettings();
    } else if (key === "danmakuTakeover" && !value) {
      tracker.clear("takeover-off");
    }
  });

  let cleaned = false;
  const dispose = () => {
    if (cleaned) return;
    cleaned = true;
    if (typeof ctx.setInterval !== "function") clearInterval(sweepId);
    if (typeof ctx.onSettingChange !== "function") unsubSetting?.();
    unsubPre?.();
    unsubPost?.();
    tracker.clear("dispose");
    syncStyle(false);
  };

  if (signal && typeof signal.addEventListener === "function") {
    signal.addEventListener("abort", dispose, { once: true });
  }
  ctx.onCleanup?.(dispose);
  return dispose;
}

function renderDanmakuComboPanel(container, ctx = {}) {
  const ui = ctx.ui || createBoundUi(ctx);

  container.append(
    ui.createSwitchRow({
      key: "dmComboEnabled",
      label: "启用重复弹幕聚合放大（×N）",
      desc: "滑动时间窗内相同悬浮弹幕原地叠加 ×N 角标，并随热度平滑放大",
    }),
    ui.createSliderRow({
      key: "dmComboWindowSec",
      label: "合并时间窗口",
      desc: "相邻重复弹幕在此秒数内自动合入同一条在屏弹幕",
      min: COMBO_WINDOW_MIN_SEC,
      max: COMBO_WINDOW_MAX_SEC,
      step: 1,
      unit: " 秒",
    }),
    ui.createSliderRow({
      key: "dmComboMaxScaleFont",
      label: "热度放大字号上限",
      desc: "按对数曲线随 ×N 增长，严格封顶不超过 40px",
      min: COMBO_MAX_FONT_MIN,
      max: COMBO_MAX_FONT_MAX,
      step: 1,
      unit: " px",
    }),
    ui.createSwitchRow({
      key: "dmComboNormalize",
      label: "智能模糊归并",
      desc: "忽略大小写、全半角、空格与标点差异（如 666 / 666!! / ６６６）",
    }),
    ui.createHint(
      "需开启上方「接管悬浮弹幕」生效；若同时勾选「屏蔽重复弹幕」，重复项会先被过滤，建议关闭以体验聚合效果。"
    )
  );
}

export default defineModule({
  id: "danmaku-combo",
  name: "重复弹幕聚合",
  tab: "danmaku",
  order: 12,
  routes: ["room"],
  settings: {
    dmComboEnabled: { type: "boolean", default: false },
    dmComboWindowSec: {
      type: "number",
      min: COMBO_WINDOW_MIN_SEC,
      max: COMBO_WINDOW_MAX_SEC,
      integer: true,
      default: COMBO_WINDOW_DEFAULT_SEC,
    },
    dmComboMaxScaleFont: {
      type: "number",
      min: COMBO_MAX_FONT_MIN,
      max: COMBO_MAX_FONT_MAX,
      integer: true,
      default: COMBO_MAX_FONT_DEFAULT,
    },
    dmComboNormalize: { type: "boolean", default: true },
  },
  panel: {
    id: "danmaku-combo:panel",
    title: "重复弹幕聚合（×N）",
    tab: "danmaku",
    order: 12,
    render: renderDanmakuComboPanel,
  },
  mount(ctx) {
    return mountDanmakuCombo(ctx);
  },
});
