import { defineModule } from "../../core/registry.js";
import { chatSender } from "../../core/chatSender.js";
import { registerProSenderTiers } from "./tiers.js";

/**
 * 增强聊天发送管线模块（`chat-send-pro`）：
 * - 在 Wave 0b 存量 Tier 30/40/50 之上注册 Tier 1（priority 10: `react-fiber-setText`）
 *   与 Tier 2（priority 20: `slate-clipboard-paste`）；
 * - SPA 切房或模块卸载时通过 `ctx.onCleanup` 彻底反注册所有 Tier。
 */
const chatSendProModule = defineModule({
  id: "chat-send-pro",
  name: "增强聊天发送管线",
  tab: "interact",
  order: 4,
  routes: ["room"],
  mount(ctx = {}) {
    const sender = ctx.chatSender || chatSender;
    const dispose = registerProSenderTiers(sender, ctx.signal || null);
    ctx.onCleanup?.(dispose);
    return dispose;
  },
});

export default chatSendProModule;
