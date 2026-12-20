/**
 * DisableCloseJump（F030）：
 * 主播下播后检测自动跳转下一间直播间的倒计时浮层（纯语义文本 + 结构匹配，零哈希类名），
 * 自动点击取消/关闭并给出轻提示。
 */

import { defineModule } from "../../core/registry.js";
import { mountDisableCloseJump } from "./DisableCloseJump.js";

export default defineModule({
  id: "disable-close-jump",
  name: "禁止下播自动跳房",
  tab: "player",
  order: 48,
  routes: ["room"],
  settings: {
    disableCloseJump: { type: "boolean", default: true },
  },
  panel: {
    title: "禁止下播自动跳房",
    order: 48,
    render(container, ctx) {
      container.append(
        ctx.ui.createSwitchRow({
          key: "disableCloseJump",
          label: "阻止主播下播后自动跳房",
          desc: "检测到「即将跳转 / 秒后进入 / 自动切换」倒计时浮层时自动点击取消",
        })
      );
    },
  },
  mount(ctx) {
    mountDisableCloseJump(ctx);
  },
});
