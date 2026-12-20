import { win } from "../../common/env.js";

/** 同步时间按钮：紧贴原生「刷新」右侧，样式与原生控制栏图标保持一致 */
const SYNC_TIME_CSS = `
.dyex-sync-time {
  position: relative;
  width: 32px;
  height: 32px;
  margin-left: 8px;
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  opacity: .88;
  /* 原生控制栏整体为 pointer-events:none，交互项各自置为 auto */
  pointer-events: auto;
  transition: opacity .15s, transform .1s;
  -webkit-tap-highlight-color: transparent;
}
.dyex-sync-time:hover { opacity: 1; }
.dyex-sync-time:active { transform: scale(.9); }
.dyex-sync-time svg { width: 22px; height: 22px; display: block; }
.dyex-sync-time::after {
  content: "同步时间";
  position: absolute;
  left: 50%;
  bottom: 40px;
  transform: translateX(-50%);
  padding: 4px 8px;
  border-radius: 4px;
  background: rgba(0, 0, 0, .78);
  color: #fff;
  font-size: 12px;
  line-height: 18px;
  white-space: nowrap;
  opacity: 0;
  pointer-events: none;
  transition: opacity .15s;
}
.dyex-sync-time:hover::after { opacity: 1; }
`;

const SYNC_ICON = `
<svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <path d="M938.1888 534.016h-80.7936c0.4096-7.3728 0.6144-14.6432 0.6144-22.016 0-218.624-176.8448-400.7936-389.12-400.7936C257.024 111.2064 80.6912 293.1712 80.6912 512c0 218.7264 176.4352 400.7936 388.1984 400.7936 74.752 0 149.0944-22.016 208.1792-60.0064l42.7008 68.608c-75.0592 48.9472-161.9968 74.8544-250.7776 74.752C209.8176 996.1472 0 779.264 0 512S209.8176 27.8528 468.8896 27.8528C728.3712 27.8528 938.7008 244.736 938.7008 512c0 7.3728-0.2048 14.6432-0.512 22.016z m-26.4192-158.1056L426.7008 556.032V291.9424h64v226.5088L689.5616 635.904l-38.912 58.7776z m245.3504-6.656L768 512h256L896 688.0256z" fill="#fff"/>
</svg>`;

const STYLE_ID = "dyex-sync-time";
let lastSyncAt = 0;

function findRefreshSlot(left) {
  if (!left) return null;
  const byText = Array.from(left.children).find((el) =>
    (el.textContent || "").trim().startsWith("刷新")
  );
  if (byText) return byText;
  const second = left.children[1];
  return second && second.querySelector("svg") ? second : null;
}

function triggerClick(el) {
  if (!el) return false;
  try {
    el.dispatchEvent(
      new MouseEvent("click", {
        bubbles: true,
        cancelable: true,
        view: win,
      })
    );
    return true;
  } catch {
    if (typeof el.click === "function") {
      el.click();
      return true;
    }
  }
  return false;
}

/** 跳到直播最新画面：优先 proxy.refresh()，再点原生刷新，最后 MSE buffered 末端兜底 */
export function syncToLive(ctx = null) {
  if (Date.now() - lastSyncAt < 1500) return false;
  lastSyncAt = Date.now();

  const proxy = ctx?.player?.getPlayerProxy?.() || (() => {
    const el = document.querySelector(".douyin-player");
    const raw = el ? el.wrappedJSObject || el : null;
    return raw?._player?.proxy || null;
  })();

  if (proxy && typeof proxy.refresh === "function") {
    try {
      proxy.refresh();
      return true;
    } catch {}
  }

  const slot = findRefreshSlot(document.querySelector(".douyin-player-controls-left"));
  const refreshIcon = slot && (slot.querySelector("svg") || slot);
  if (refreshIcon && triggerClick(refreshIcon)) return true;

  const video = ctx?.player?.getVideo?.() || document.querySelector(".douyin-player video");
  if (video && video.buffered && video.buffered.length) {
    try {
      video.currentTime = video.buffered.end(video.buffered.length - 1);
      return true;
    } catch {}
  }
  return false;
}

function createSyncTimeButton(ctx) {
  const btn = document.createElement("div");
  btn.className = "dyex-sync-time";
  btn.setAttribute("role", "button");
  btn.setAttribute("aria-label", "同步时间");
  btn.innerHTML = SYNC_ICON;
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    syncToLive(ctx);
  });
  return btn;
}

function ensureSyncTimeButton(ctx) {
  const left = document.querySelector(".douyin-player-controls-left");
  if (!left) return false;
  const slot = findRefreshSlot(left);
  if (!slot) return false;
  const existing = left.querySelector(".dyex-sync-time");
  if (existing) {
    if (existing.previousElementSibling !== slot) slot.insertAdjacentElement("afterend", existing);
    return true;
  }
  slot.insertAdjacentElement("afterend", createSyncTimeButton(ctx));
  return true;
}

export function mountSyncTime(ctx) {
  ctx.styles?.applyStyle?.(document.head, STYLE_ID, SYNC_TIME_CSS);
  ensureSyncTimeButton(ctx);
  ctx.setInterval(() => ensureSyncTimeButton(ctx), 1200);

  ctx.onCleanup(() => {
    document.querySelectorAll(".dyex-sync-time").forEach((el) => {
      try {
        el.remove();
      } catch {}
    });
    ctx.styles?.removeStyle?.(document.head, STYLE_ID);
  });
}
