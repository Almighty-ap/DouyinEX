/**
 * F029 — 智能画质偏好、手动选择记忆与 Cookie 同步模块（互斥取代 `legacy-quality`）：
 * - 复用 `autoQuality` 布尔配置，扩展 `preferredQuality`（highest/origin/uhd/hd/sd/ld）、
 *   `rememberManualQuality`（自动记住用户在 `[data-e2e="quality-selector"]` 中的手动选择）
 *   与 `syncQualityCookie`（可选同步 `webcast_local_quality` Cookie）；
 * - 严格跳过带「登录即享」受限档位，绝不绕过登录鉴权；
 * - BUG-6 串行契约：每次进房 / SPA 切房绑定 `ctx.roomEpoch` 与 `ctx.signal`，无论成功、
 *   跳过还是超时，始终在结束后派发 `quality:settled`，避免阻塞 `legacy-fullscreen`。
 */

import { defineModule } from "../../core/registry.js";
import { isElement } from "../../core/player.js";
import { storage as defaultStorage } from "../../core/storage.js";
import { eventBus as defaultEventBus } from "../../core/eventBus.js";
import { sleep, toast, waitFor as defaultWaitFor } from "../../common/dom.js";
import {
  PREFERRED_QUALITY_VALUES,
  QUALITY_TIER_LABEL,
  buildQualityCookieString,
  isLoginGatedText,
  normalizePreferredQuality,
  parseQualityTier,
  rankQualityOptions,
} from "../../lib/keepalive.js";

const QUALITY_CURRENT_SEL = '[data-e2e="quality"]';
const QUALITY_SELECTOR_SEL = '[data-e2e="quality-selector"]';

const QUALITY_SELECT_OPTIONS = Object.freeze([
  { value: "highest", label: "最高可用画质" },
  { value: "origin", label: "原画 (origin)" },
  { value: "uhd", label: "蓝光 / 超清 (uhd)" },
  { value: "hd", label: "高清 (hd)" },
  { value: "sd", label: "标清 (sd)" },
  { value: "ld", label: "流畅 (ld)" },
]);

let programmaticClickUntil = 0;
let isRememberingManualClick = false;
let activeApplyToken = 0;
let activeRoomSignal = null;

function showToast(ctx, msg, type = "info") {
  if (typeof ctx?.toast === "function") {
    ctx.toast(msg, type);
    return;
  }
  const bus = ctx?.eventBus || defaultEventBus;
  if (bus?.listenerCount?.("ui:toast") > 0) {
    bus.emit("ui:toast", { message: msg, msg, text: msg, type });
    return;
  }
  toast(msg, type);
}

function writeQualityCookie(preferredQuality) {
  if (typeof document === "undefined") return false;
  const cookieStr = buildQualityCookieString(preferredQuality);
  if (!cookieStr) return false;
  try {
    document.cookie = cookieStr;
    return true;
  } catch {
    return false;
  }
}

/**
 * 向上查找仅包裹当前单个画质档位的行容器（严禁越界进入包含多个档位的菜单列表容器）。
 */
function findSingleOptionRow(el, selectorRoot) {
  let row = el;
  let cur = el?.parentElement;
  let depth = 0;
  while (isElement(cur) && cur !== selectorRoot && depth < 3) {
    const qualityLeaves = Array.from(cur.querySelectorAll("div, span, li, button")).filter(
      (n) => isElement(n) && n.children.length === 0 && parseQualityTier(n.textContent || "")
    );
    if (qualityLeaves.length > 1) break;
    row = cur;
    cur = cur.parentElement;
    depth += 1;
  }
  return row;
}

/**
 * 判定某个画质候选节点是否带「登录即享」角标或处于禁用状态（仅检测当前单个选项行，避免误扫整个菜单）。
 * 未登录时角标节点可能为 visibility:hidden（悬停才显示），已登录时节点不存在，故直接检查文本存在性。
 */
function isLoginGatedOption(el, selectorRoot) {
  if (!isElement(el)) return true;
  const selfText = (el.textContent || "").trim();
  if (isLoginGatedText(selfText)) return true;
  if (el.hasAttribute("disabled") || el.getAttribute("aria-disabled") === "true") return true;

  const row = findSingleOptionRow(el, selectorRoot);
  if (isElement(row) && row !== el && row !== selectorRoot) {
    if (isLoginGatedText(row.textContent || "")) return true;
    if (row.hasAttribute("disabled") || row.getAttribute("aria-disabled") === "true") {
      return true;
    }
  }
  return false;
}

/** 从 `[data-e2e="quality-selector"]` 中提取当前可识别的画质选项列表 */
function collectQualityOptions(selector) {
  if (!isElement(selector) || typeof selector.querySelectorAll !== "function") return [];

  const extractFromNodes = (nodes) => {
    const out = [];
    const seen = new Set();
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (!isElement(el) || seen.has(el)) continue;
      if (el.children.length > 0) continue;
      const label = (el.textContent || "").replace(/\s+/g, " ").trim();
      const tier = parseQualityTier(label);
      if (!tier) continue;
      seen.add(el);
      out.push({
        el,
        label,
        tier,
        locked: isLoginGatedOption(el, selector),
        index: out.length,
      });
    }
    return out;
  };

  // 与原版 Stream.js 一致优先扫描 div 叶子节点，兼容后续可能改用 span/li/button
  const divOptions = extractFromNodes(selector.querySelectorAll("div"));
  if (divOptions.length > 0) return divOptions;
  return extractFromNodes(selector.querySelectorAll("span, li, button"));
}

/** 根据用户点击的节点反查其所选的单个画质选项元素与文案 */
function resolveClickedOption(target, selector) {
  if (!isElement(target) || !isElement(selector)) return null;

  // 1. 直接点到叶子文本节点
  if (target !== selector && target.children.length === 0) {
    const label = (target.textContent || "").replace(/\s+/g, " ").trim();
    if (parseQualityTier(label)) return { el: target, label };
  }

  // 2. 点到选项行容器时向上追溯至包含唯一画质叶子的行节点（兼容直接子行或嵌套列表包装）
  let cur = target;
  let depth = 0;
  while (isElement(cur) && cur !== selector && depth < 4) {
    const leaves = Array.from(cur.querySelectorAll("div, span, li, button")).filter(
      (n) => isElement(n) && n.children.length === 0 && parseQualityTier(n.textContent || "")
    );
    if (leaves.length === 1) {
      return {
        el: leaves[0],
        label: (leaves[0].textContent || "").replace(/\s+/g, " ").trim(),
      };
    }
    if (leaves.length > 1) return null;
    if (leaves.length === 0) {
      const text = (cur.textContent || "").replace(/\s+/g, " ").trim();
      if (text.length <= 20 && parseQualityTier(text)) {
        return { el: cur, label: text };
      }
    }
    cur = cur.parentElement;
    depth += 1;
  }
  return null;
}

/**
 * 按目标偏好自动切换画质（跳过「登录即享」，支持 AbortSignal 与回退重试）。
 */
export async function applyPreferredQuality({
  preferredQuality = "highest",
  signal = null,
  waitFor = null,
  timeout = 20000,
} = {}) {
  if (typeof document === "undefined" || signal?.aborted) {
    return { ok: false, reason: "aborted" };
  }

  const runToken = ++activeApplyToken;
  const isStale = () => !!signal?.aborted || runToken !== activeApplyToken;
  const waitFn =
    typeof waitFor === "function"
      ? waitFor
      : (sel, t) => defaultWaitFor(sel, t, 300, signal);

  const current = await waitFn(QUALITY_CURRENT_SEL, timeout);
  if (isStale()) return { ok: false, reason: "aborted" };

  let selector = document.querySelector(QUALITY_SELECTOR_SEL);
  if (!isElement(selector)) {
    selector = await waitFn(QUALITY_SELECTOR_SEL, Math.min(3000, timeout));
    if (isStale()) return { ok: false, reason: "aborted" };
  }
  if (!isElement(current) || !isElement(selector)) {
    return { ok: false, reason: "selector-missing" };
  }

  const pref = normalizePreferredQuality(preferredQuality);
  const rawOptions = collectQualityOptions(selector);
  const ranked = rankQualityOptions(rawOptions, pref);
  if (!ranked.length) {
    return { ok: false, reason: "no-available-option" };
  }

  const before = (current.textContent || "").replace(/\s+/g, " ").trim();
  const beforeTier = parseQualityTier(before);
  const best = ranked[0];

  if (
    best.label === before ||
    (pref !== "highest" && beforeTier === pref && best.tier === pref)
  ) {
    return {
      ok: true,
      alreadyMatched: true,
      tier: best.tier,
      label: before || best.label,
    };
  }

  for (const candidate of ranked) {
    if (isStale()) return { ok: false, reason: "aborted" };
    if (candidate.label === before) {
      return {
        ok: true,
        alreadyMatched: true,
        tier: candidate.tier,
        label: candidate.label,
      };
    }

    const optEl = candidate.raw?.el;
    if (!isElement(optEl)) continue;

    programmaticClickUntil = Date.now() + 500;
    try {
      optEl.click();
    } catch {
      continue;
    }

    await sleep(1200, signal);
    if (isStale()) return { ok: false, reason: "aborted" };

    const nowText =
      document.querySelector(QUALITY_CURRENT_SEL)?.textContent?.replace(/\s+/g, " ").trim() || "";
    if (nowText && nowText !== before) {
      return {
        ok: true,
        alreadyMatched: false,
        tier: parseQualityTier(nowText) || candidate.tier,
        label: nowText,
      };
    }
  }

  return { ok: false, reason: "switch-failed" };
}

async function triggerManualApply(ctx) {
  const settings =
    ctx?.getSettings?.() || ctx?.storage?.getSettings?.() || defaultStorage.getSettings() || {};
  const pref = normalizePreferredQuality(settings.preferredQuality);
  if (settings.syncQualityCookie) {
    writeQualityCookie(pref);
  }
  const res = await applyPreferredQuality({
    preferredQuality: pref,
    signal: activeRoomSignal,
    timeout: 5000,
  });
  if (res.ok) {
    const tag = res.label || QUALITY_TIER_LABEL[res.tier] || QUALITY_TIER_LABEL[pref];
    showToast(
      ctx,
      res.alreadyMatched ? `当前已是目标画质：${tag}` : `已切换画质至：${tag}`,
      "success"
    );
  } else {
    showToast(ctx, "未找到可切换画质档位（或可用档位均需登录）", "info");
  }
  return res;
}

export default defineModule({
  id: "quality-pref",
  name: "画质偏好与记忆",
  tab: "stream",
  order: 10,
  routes: ["room"],
  replaces: ["legacy-quality"],
  settings: {
    autoQuality: { type: "boolean", default: true },
    preferredQuality: {
      type: "enum",
      enum: [...PREFERRED_QUALITY_VALUES],
      default: "highest",
    },
    rememberManualQuality: { type: "boolean", default: true },
    syncQualityCookie: { type: "boolean", default: false },
  },
  toolbar: [
    {
      id: "quality-pref:apply",
      label: "立即应用画质",
      title: "按偏好画质档位立即切换（自动跳过登录即享）",
      order: 10,
      onClick: (svcCtx) => triggerManualApply(svcCtx),
      action: (svcCtx) => triggerManualApply(svcCtx),
    },
  ],
  panel: {
    title: "画质控制与偏好",
    order: 10,
    render(container, ctx) {
      const ui = ctx.ui;

      const autoRow = ui.createSwitchRow({
        label: "进房自动应用画质",
        desc: "自动跳过「登录即享」档位，并严格排在自动全屏之前执行",
        key: "autoQuality",
      });

      const prefRow = ui.createSelectRow({
        label: "偏好画质档位",
        desc: "目标档位缺席或需登录时，按可用档位平滑降级匹配",
        key: "preferredQuality",
        options: QUALITY_SELECT_OPTIONS,
      });

      const rememberRow = ui.createSwitchRow({
        label: "记住手动选择的画质",
        desc: "在播放器画质菜单中手动点击档位时，自动更新偏好画质",
        key: "rememberManualQuality",
      });

      const cookieRow = ui.createSwitchRow({
        label: "同步画质至页面 Cookie",
        desc: "将偏好写入 webcast_local_quality，辅助进房初期直接起播目标档位",
        key: "syncQualityCookie",
      });

      const actionRow = document.createElement("div");
      actionRow.className = "dyex-row";

      const currentLabel = document.createElement("span");
      currentLabel.className = "dyex-desc";

      const updateCurrentLabel = () => {
        const cur =
          typeof document !== "undefined"
            ? document.querySelector(QUALITY_CURRENT_SEL)?.textContent?.trim()
            : "";
        const pref = normalizePreferredQuality(ctx.getSettings?.().preferredQuality);
        currentLabel.textContent = cur
          ? `当前画质：${cur} · 偏好：${QUALITY_TIER_LABEL[pref]}`
          : `当前偏好：${QUALITY_TIER_LABEL[pref]}`;
      };

      const applyBtn = ui.createButton({
        label: "立即应用画质",
        variant: "primary",
        size: "sm",
        async onClick() {
          applyBtn.disabled = true;
          try {
            await triggerManualApply(ctx);
            updateCurrentLabel();
          } finally {
            applyBtn.disabled = false;
          }
        },
      });

      actionRow.append(currentLabel, applyBtn);
      container.append(autoRow, prefRow, rememberRow, cookieRow, actionRow);
      updateCurrentLabel();

      ctx.onSettingChange?.((key) => {
        if (key === "preferredQuality" || key === "autoQuality") {
          updateCurrentLabel();
        }
      });
    },
  },

  mount(ctx) {
    const { signal, roomEpoch } = ctx;
    activeRoomSignal = signal;
    ctx.onCleanup?.(() => {
      if (activeRoomSignal === signal) activeRoomSignal = null;
    });

    // 1. 监听用户在 [data-e2e="quality-selector"] 中的手动点击，自动记忆偏好画质
    if (typeof document !== "undefined") {
      const onManualClick = (e) => {
        if (signal.aborted || !e.isTrusted) return;
        if (Date.now() <= programmaticClickUntil) return;

        const settings = ctx.getSettings?.() || {};
        if (settings.rememberManualQuality === false) return;

        const target = typeof e.composedPath === "function" ? e.composedPath()[0] : e.target;
        if (!isElement(target)) return;

        const selector = target.closest(QUALITY_SELECTOR_SEL);
        if (!isElement(selector)) return;

        const picked = resolveClickedOption(target, selector);
        if (!picked) return;
        if (isLoginGatedOption(picked.el, selector)) return;

        const tier = parseQualityTier(picked.label);
        if (!tier) return;

        const prevPref = normalizePreferredQuality(settings.preferredQuality);
        if (prevPref !== tier) {
          isRememberingManualClick = true;
          try {
            ctx.setSetting?.("preferredQuality", tier);
          } finally {
            isRememberingManualClick = false;
          }
          showToast(ctx, `已记住画质偏好：${QUALITY_TIER_LABEL[tier]}`, "info");
        }
        if (settings.syncQualityCookie) {
          writeQualityCookie(tier);
        }
      };

      document.addEventListener("click", onManualClick, {
        capture: true,
        passive: true,
        signal,
      });
    }

    // 2. FIX BUG-6：每次进房 / SPA 切房串行执行，无论成功、禁用或超时必派发 quality:settled
    (async () => {
      // 让同批房间模块先完成同步 mount（确保 legacy-fullscreen 已注册 quality:settled 监听）
      await Promise.resolve();
      if (signal.aborted) return;

      const settings = ctx.getSettings?.() || {};
      const pref = normalizePreferredQuality(settings.preferredQuality);
      if (settings.syncQualityCookie) {
        writeQualityCookie(pref);
      }

      const enabled = !!settings.autoQuality;
      let ok = false;
      const skipped = !enabled;

      try {
        if (enabled) {
          const res = await applyPreferredQuality({
            preferredQuality: pref,
            signal,
            waitFor: ctx.waitFor,
          });
          ok = !!res.ok;
        }
      } catch {
        ok = false;
      } finally {
        if (!signal.aborted) {
          ctx.eventBus?.emit?.("quality:settled", {
            roomEpoch,
            ok,
            skipped,
          });
        }
      }
    })();

    // 3. 监听设置变更实时生效（面板改选偏好或开启 Cookie 同步）
    ctx.onSettingChange((key, val) => {
      if (signal.aborted) return;
      const settings = ctx.getSettings?.() || {};
      const pref = normalizePreferredQuality(settings.preferredQuality);

      if (key === "syncQualityCookie" && val) {
        writeQualityCookie(pref);
        return;
      }

      if (key === "preferredQuality") {
        if (settings.syncQualityCookie) {
          writeQualityCookie(pref);
        }
        if (!isRememberingManualClick && settings.autoQuality) {
          applyPreferredQuality({
            preferredQuality: pref,
            signal,
            waitFor: ctx.waitFor,
            timeout: 5000,
          });
        }
        return;
      }

      if (key === "autoQuality" && val) {
        applyPreferredQuality({
          preferredQuality: pref,
          signal,
          waitFor: ctx.waitFor,
          timeout: 5000,
        });
      }
    });
  },
});
