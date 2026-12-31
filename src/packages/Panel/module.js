/**
 * 设置面板模块声明（自动发现入口：`virtual:dyex-modules`）。
 * 持久常驻于所有直播间与非房间页，挂载 Open Shadow DOM 5-Tab 设置中心与悬浮球。
 */

import { defineModule } from "../../core/registry.js";
import { mountPanel } from "./Panel.js";

const handleMenuToggle = (services) => {
  services?.ensureHotkeysRegistered?.();
  services?.lifecycle?.ensureModuleMounted?.("panel");
  services?.eventBus?.emit?.("panel:toggle");
};

export default defineModule({
  id: "panel",
  name: "设置面板",
  tab: "system",
  order: 0,
  routes: ["room", "non-room"],
  persist: true,
  settings: {
    ballPos: { type: "any", default: null },
    ballHidden: { type: "boolean", default: false },
  },
  menu: [
    {
      id: "panel:toggle",
      label: "打开/关闭设置面板",
      order: 1,
      onClick: handleMenuToggle,
      action: handleMenuToggle,
    },
  ],
  mount(ctx) {
    return mountPanel(ctx);
  },
});
