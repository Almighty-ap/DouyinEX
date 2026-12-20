/**
 * 存量滚轮调音量模块（`legacy-wheel-volume`）。
 * Wave 1 `PlaybackControl` 声明 `replaces: ["legacy-wheel-volume"]` 后将自动接管，零双监听冲突。
 */

export function mountWheelVolume(ctx) {
  const { signal } = ctx;

  const onWheel = (e) => {
    if (!ctx.getSettings().wheelVolume) return;
    const playerEl = ctx.player?.getPlayerContainer?.() || document.querySelector(".douyin-player");
    const video = ctx.player?.getVideo?.() || document.querySelector(".douyin-player video");
    if (!playerEl || !video || !e.target || !playerEl.contains(e.target)) return;
    e.preventDefault();
    const step = e.deltaY < 0 ? 0.05 : -0.05;
    video.muted = false;
    video.volume = Math.min(1, Math.max(0, Math.round((video.volume + step) * 100) / 100));
  };

  document.addEventListener("wheel", onWheel, { passive: false, capture: true, signal });
}
