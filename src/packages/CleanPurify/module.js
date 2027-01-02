/**
 * CleanPurify 分级净化套件（F009 / F010 / F027 / F036）：
 * - 互斥取代存量 `legacy-clean-mode`，完整保留 `simpleMode`、`hideGiftBar`、`simpleRestore` 与 BUG-1 福袋保护
 * - 提供 6 项可独立开关、亦与简洁模式联动的精细净化选项
 */

import { defineModule } from "../../core/registry.js";
import { mountCleanPurify } from "./CleanPurify.js";

export default defineModule({
  id: "clean-purify",
  name: "简洁模式与净化",
  tab: "player",
  order: 40,
  routes: ["room"],
  replaces: ["legacy-clean-mode"],
  settings: {
    simpleMode: { type: "boolean", default: false },
    simpleRestore: { type: "any", default: null },
    hideGiftBar: { type: "boolean", default: false },
    hideGiftEffects: { type: "boolean", default: false },
    hideDynamicBg: { type: "boolean", default: false },
    hidePkAndActivity: { type: "boolean", default: false },
    hidePlayerTopRightBadges: { type: "boolean", default: false },
    hideTopNavNotice: { type: "boolean", default: false },
    dismissPassiveLoginPrompt: { type: "boolean", default: false },
  },
  toolbar: [
    {
      id: "clean-purify:simple",
      label: "简洁模式",
      order: 40,
      isActive: (ctx) => !!ctx?.getSettings?.().simpleMode,
      onClick: (ctx) => {
        const next = !ctx?.getSettings?.().simpleMode;
        ctx?.setSetting?.("simpleMode", next);
      },
    },
  ],
  panel: {
    title: "简洁模式与净化",
    order: 40,
    render(container, ctx) {
      const ui = ctx.ui;
      container.append(
        ui.createSwitchRow({
          key: "simpleMode",
          label: "简洁模式（总开关）",
          desc: "一键屏蔽礼物特效/小黄车/活动与原生送礼弹幕；开启自动抢福袋时保留福袋入口",
        }),
        ui.createDivider(),
        ui.createSwitchRow({
          key: "hideGiftBar",
          label: "隐藏底部礼物栏",
          desc: "隐藏底部送礼栏、礼物面板入口与充值按钮",
        }),
        ui.createSwitchRow({
          key: "hideGiftEffects",
          label: "隐藏礼物特效与连击横幅",
          desc: "用 visibility:hidden 隐藏，不打断礼物动画队列",
        }),
        ui.createSwitchRow({
          key: "hideDynamicBg",
          label: "隐藏直播间动态背景",
          desc: "隐藏房间氛围动效与动态背景层，减少干扰和渲染开销",
        }),
        ui.createSwitchRow({
          key: "hidePkAndActivity",
          label: "隐藏 PK 条、小黄车与活动推广",
          desc: "屏蔽 PK 进度条、小黄车商品卡片与非福袋活动横幅（播放器右上角标识由下方独立开关控制）",
        }),
        ui.createSwitchRow({
          key: "hidePlayerTopRightBadges",
          label: "隐藏播放器右上角榜单与活动标识",
          desc: "独立控制播放器右上角小时榜、品类榜、礼物展馆、PK 与闪动活动图标，关闭即时恢复且不受简洁模式覆盖",
        }),
        ui.createSwitchRow({
          key: "hideTopNavNotice",
          label: "隐藏顶栏未读红点通知",
          desc: "隐藏页面顶部导航栏的未读消息红点与数字角标",
        }),
        ui.createSwitchRow({
          key: "dismissPassiveLoginPrompt",
          label: "自动关闭被动登录提示",
          desc: "仅关闭被动登录引导浮窗/横幅，不动播放器、公屏、主动登录或安全验证弹窗",
        })
      );
    },
  },
  mount(ctx) {
    mountCleanPurify(ctx);
  },
});
