/**
 * Player 包向后兼容聚合出口（供 Chat/send.js 等既有引用方平滑复用）。
 * 模块化声明见同目录 `./module.js`。
 */

export {
  isNativeFullscreen,
  isFullMode,
  isChatFolded,
  ensureChatPanelOpen,
  autoWebFull,
  autoFull,
  waitForQualitySettled,
  mountFullscreen,
} from "./fullscreen.js";

export { mountWheelVolume } from "./wheelVolume.js";
export { syncToLive, mountSyncTime } from "./syncTime.js";
export {
  SIMPLE_BASE_CSS,
  SIMPLE_SHORT_TOUCH_CSS,
  HIDE_GIFT_BAR_CSS,
  buildSimpleModeCss,
  isLotteryShortTouchNode,
  syncShortTouchVisibility,
  mountCleanMode,
} from "./cleanMode.js";
