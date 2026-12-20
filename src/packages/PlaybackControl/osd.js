/**
 * 播放器中央半透明胶囊 OSD 提示器（F023 音量 / F013 倍速 / F015 回看）。
 * 严格使用 isElement（跨 realm 安全）与 styles.applyStyle，卸载时彻底清理节点、定时器与样式。
 */

import { isElement } from "../../core/player.js";

export const OSD_STYLE_ID = "dyex-playback-osd";

export const OSD_CSS = `
.dyex-playback-osd {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%) scale(0.96);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 9px 16px;
  border-radius: 999px;
  background: rgba(16, 16, 22, 0.78);
  backdrop-filter: blur(10px) saturate(140%);
  -webkit-backdrop-filter: blur(10px) saturate(140%);
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.42);
  color: #ffffff;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC",
    "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
  font-size: 14px;
  font-weight: 600;
  line-height: 1.25;
  letter-spacing: 0.2px;
  white-space: nowrap;
  pointer-events: none;
  user-select: none;
  -webkit-user-select: none;
  z-index: 99999;
  opacity: 0;
  transition: opacity 0.15s ease, transform 0.15s ease;
}
.dyex-playback-osd.is-visible {
  opacity: 1;
  transform: translate(-50%, -50%) scale(1);
}
.dyex-playback-osd-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  color: #fe2c55;
}
.dyex-playback-osd-icon svg {
  width: 18px;
  height: 18px;
  display: block;
}
.dyex-playback-osd-text {
  font-variant-numeric: tabular-nums;
}
.dyex-playback-osd-bar {
  display: block;
  width: 68px;
  height: 4px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.22);
  overflow: hidden;
  flex-shrink: 0;
}
.dyex-playback-osd-fill {
  display: block;
  height: 100%;
  width: 0%;
  border-radius: 999px;
  background: linear-gradient(90deg, #fe2c55, #ff6b86);
  transition: width 0.08s linear;
}
`;

const ICONS = {
  volume: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><path d="M15.54 8.46a5 5 0 0 1 0 7.07"/><path d="M19.07 4.93a10 10 0 0 1 0 14.14"/></svg>`,
  muted: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5"/><line x1="23" y1="9" x2="17" y2="15"/><line x1="17" y1="9" x2="23" y2="15"/></svg>`,
  speed: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>`,
  recall: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>`,
};

/**
 * 创建与房间生命周期绑定的播放器 OSD 控制器。
 */
export function createPlayerOsdController(ctx) {
  let hideTimer = null;
  let activeEl = null;
  let styleInjected = false;

  function ensureStyle() {
    if (styleInjected || typeof document === "undefined" || !document.head) return;
    ctx?.styles?.applyStyle?.(document.head, OSD_STYLE_ID, OSD_CSS);
    styleInjected = true;
  }

  function ensureNode(container) {
    if (!isElement(container)) return null;
    if (activeEl && activeEl.parentNode === container) {
      return activeEl;
    }
    if (activeEl) {
      try {
        activeEl.remove();
      } catch {}
      activeEl = null;
    }

    const existing = container.querySelector('.dyex-playback-osd[data-dyex-osd="1"]');
    if (isElement(existing)) {
      activeEl = existing;
      return activeEl;
    }

    const doc = container.ownerDocument || document;
    const pill = doc.createElement("div");
    pill.className = "dyex-playback-osd";
    pill.dataset.dyexOsd = "1";
    pill.setAttribute("role", "status");
    pill.setAttribute("aria-live", "polite");

    const icon = doc.createElement("span");
    icon.className = "dyex-playback-osd-icon";

    const text = doc.createElement("span");
    text.className = "dyex-playback-osd-text";

    const bar = doc.createElement("span");
    bar.className = "dyex-playback-osd-bar";
    const fill = doc.createElement("span");
    fill.className = "dyex-playback-osd-fill";
    bar.appendChild(fill);

    pill.append(icon, text, bar);
    container.appendChild(pill);
    activeEl = pill;
    return pill;
  }

  function show(container, { text = "", kind = "volume", percent = null, duration = 900 } = {}) {
    if (!text || !isElement(container)) return false;
    ensureStyle();
    const pill = ensureNode(container);
    if (!pill) return false;

    const iconEl = pill.querySelector(".dyex-playback-osd-icon");
    const textEl = pill.querySelector(".dyex-playback-osd-text");
    const barEl = pill.querySelector(".dyex-playback-osd-bar");
    const fillEl = pill.querySelector(".dyex-playback-osd-fill");

    if (iconEl) iconEl.innerHTML = ICONS[kind] || ICONS.volume;
    if (textEl) textEl.textContent = String(text);

    if (barEl && fillEl) {
      if (percent !== null && Number.isFinite(Number(percent))) {
        const clamped = Math.min(100, Math.max(0, Math.round(Number(percent))));
        barEl.style.display = "";
        fillEl.style.width = `${clamped}%`;
      } else {
        barEl.style.display = "none";
      }
    }

    pill.classList.add("is-visible");
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    const ms = Math.max(300, Number(duration) || 900);
    hideTimer = setTimeout(() => {
      hideTimer = null;
      pill.classList.remove("is-visible");
    }, ms);
    return true;
  }

  function dispose() {
    if (hideTimer !== null) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    if (activeEl) {
      try {
        activeEl.remove();
      } catch {}
      activeEl = null;
    }
    if (typeof document !== "undefined") {
      document.querySelectorAll('.dyex-playback-osd[data-dyex-osd="1"]').forEach((el) => {
        try {
          el.remove();
        } catch {}
      });
      if (styleInjected && document.head) {
        ctx?.styles?.removeStyle?.(document.head, OSD_STYLE_ID);
      }
    }
    styleInjected = false;
  }

  return { show, dispose };
}
