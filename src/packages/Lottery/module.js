import { defineModule } from "../../core/registry.js";
import { mountLottery } from "./Lottery.js";

function renderSwitchList(container, ctx, items) {
  const inputs = new Map();
  const readSettings = () => ctx.storage?.getSettings?.() || ctx.getSettings?.() || {};
  const writeSetting = (k, v) =>
    ctx.storage?.setSetting ? ctx.storage.setSetting(k, v) : ctx.setSetting?.(k, v);

  const settings = readSettings();
  for (const item of items) {
    const row = document.createElement("label");
    row.className = "dyex-row";

    const labelWrap = document.createElement("span");
    labelWrap.className = "dyex-label";
    labelWrap.textContent = item.label;
    if (item.desc) {
      const desc = document.createElement("span");
      desc.className = "dyex-desc";
      desc.textContent = item.desc;
      labelWrap.appendChild(desc);
    }

    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "dyex-switch";
    input.dataset.key = item.key;
    input.checked = !!settings[item.key];
    input.addEventListener("change", () => writeSetting(item.key, input.checked));

    row.append(labelWrap, input);
    container.appendChild(row);
    inputs.set(item.key, input);
  }

  let unsub = () => {};
  const onChange = (key, val) => {
    if (!container.isConnected) {
      unsub();
      return;
    }
    const el = inputs.get(key);
    if (el) el.checked = !!val;
  };
  if (ctx.storage?.onSettingChange) unsub = ctx.storage.onSettingChange(onChange);
  else if (ctx.onSettingChange) unsub = ctx.onSettingChange(onChange);
  ctx.signal?.addEventListener?.("abort", unsub, { once: true });
  return unsub;
}

const autoLotteryModule = defineModule({
  id: "auto-lottery",
  name: "自动抢免费福袋",
  tab: "interact",
  order: 50,
  routes: ["room"],
  settings: {
    autoLottery: { type: "boolean", default: false },
    autoLotteryFollow: { type: "boolean", default: false },
  },
  panel: {
    title: "自动抢免费福袋",
    order: 50,
    render(container, ctx) {
      return renderSwitchList(container, ctx, [
        {
          key: "autoLottery",
          label: "自动抢免费福袋",
          desc: "支持口令/无门槛/老粉/看播达标，严格跳过付费与粉丝团门槛；可与简洁模式同时开启",
        },
        {
          key: "autoLotteryFollow",
          label: "抢福袋时允许自动关注主播",
          desc: "默认关闭，开启后将参与需关注主播的免费福袋",
        },
      ]);
    },
  },
  mount(ctx) {
    mountLottery(ctx);
  },
});

export default autoLotteryModule;
