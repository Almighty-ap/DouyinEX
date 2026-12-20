/**
 * HotkeySettings（全局自定义快捷键系统）：
 * - 提供 7 组安全 `Alt+*` 默认快捷键（严避抖音原生单键 Space/H/Y/B/M/Arrow）
 * - 在系统设置 Tab 聚合列出所有活跃包注册的快捷键，支持点击录制、Esc 取消、Backspace 清除、单项/全部重置、实时改键与冲突高亮
 */

import { defineModule } from "../../core/registry.js";
import { normalizeHotkeyOverrides } from "../../lib/hotkeyConfig.js";
import {
  BUILTIN_HOTKEY_SPECS,
  mountHotkeySettings,
  renderHotkeySettingsPanel,
} from "./HotkeySettings.js";

export default defineModule({
  id: "hotkey-settings",
  name: "全局快捷键",
  tab: "system",
  order: 20,
  routes: ["room", "non-room"],
  persist: true,
  settings: {
    hotkeyOverrides: {
      type: "object",
      default: () => ({}),
      normalize: normalizeHotkeyOverrides,
    },
  },
  hotkeys: BUILTIN_HOTKEY_SPECS,
  panel: {
    title: "全局快捷键",
    order: 20,
    render(container, ctx) {
      renderHotkeySettingsPanel(container, ctx);
    },
  },
  mount(ctx) {
    mountHotkeySettings(ctx);
  },
});
