import { defineModule } from "../../core/registry.js";
import { EVENTS } from "../../core/eventBus.js";
import { toast } from "../../common/dom.js";
import { copyStream, getStreamMenuItems, autoHighestQuality } from "./Stream.js";

function showToast(ctx, msg, type = "info") {
  if (ctx?.eventBus?.listenerCount?.("ui:toast") > 0) {
    ctx.eventBus.emit("ui:toast", { message: msg, msg, text: msg, type });
    return;
  }
  toast(msg, type);
}

const legacyQualityModule = defineModule({
  id: "legacy-quality",
  name: "自动最高画质",
  tab: "stream",
  order: 10,
  routes: ["room"],
  settings: {
    autoQuality: { type: "boolean", default: true },
  },
  panel: {
    title: "画质控制",
    order: 10,
    render(container, ctx) {
      const readSettings = () => ctx.storage?.getSettings?.() || ctx.getSettings?.() || {};
      const writeSetting = (k, v) =>
        ctx.storage?.setSetting ? ctx.storage.setSetting(k, v) : ctx.setSetting?.(k, v);

      const row = document.createElement("label");
      row.className = "dyex-row";

      const labelWrap = document.createElement("span");
      labelWrap.className = "dyex-label";
      labelWrap.textContent = "进房自动最高画质";
      const desc = document.createElement("span");
      desc.className = "dyex-desc";
      desc.textContent = "自动跳过「登录即享」档位，并排在自动全屏之前执行";
      labelWrap.appendChild(desc);

      const input = document.createElement("input");
      input.type = "checkbox";
      input.className = "dyex-switch";
      input.dataset.key = "autoQuality";
      input.checked = !!readSettings().autoQuality;
      input.addEventListener("change", () => writeSetting("autoQuality", input.checked));

      row.append(labelWrap, input);
      container.appendChild(row);

      const actionRow = document.createElement("div");
      actionRow.className = "dyex-row";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "dyex-btn dyex-btn-primary";
      btn.textContent = "立即切最高画质";
      btn.addEventListener("click", async () => {
        btn.disabled = true;
        try {
          const ok = await autoHighestQuality();
          showToast(ctx, ok ? "已切换至当前最高可用画质" : "未找到可切换画质档位", ok ? "success" : "info");
        } finally {
          btn.disabled = false;
        }
      });
      actionRow.appendChild(btn);
      container.appendChild(actionRow);

      let unsub = () => {};
      const onChange = (key, val) => {
        if (!container.isConnected) {
          unsub();
          return;
        }
        if (key === "autoQuality") input.checked = !!val;
      };
      if (ctx.storage?.onSettingChange) unsub = ctx.storage.onSettingChange(onChange);
      else if (ctx.onSettingChange) unsub = ctx.onSettingChange(onChange);
      ctx.signal?.addEventListener?.("abort", unsub, { once: true });
      return unsub;
    },
  },
  mount(ctx) {
    const { signal, roomEpoch } = ctx;

    // FIX BUG-6：每次进房 / SPA 切房执行，并在完成或跳过时广播 quality:settled，
    // 让 legacy-fullscreen 严格串行在画质切换之后触发。
    (async () => {
      // 让同批房间模块先完成同步 mount（确保 legacy-fullscreen 已注册事件监听）
      await Promise.resolve();
      if (signal.aborted) return;

      const enabled = !!ctx.getSettings().autoQuality;
      let ok = false;
      try {
        if (enabled) {
          ok = await autoHighestQuality({ signal, waitFor: ctx.waitFor });
        }
      } catch {}

      if (!signal.aborted) {
        ctx.eventBus?.emit?.("quality:settled", {
          roomEpoch,
          ok,
          skipped: !enabled,
        });
      }
    })();

    ctx.onSettingChange((key, val) => {
      if (signal.aborted) return;
      if (key === "autoQuality" && val) {
        autoHighestQuality({ signal, waitFor: ctx.waitFor });
      }
    });
  },
});

const legacyStreamCopyModule = defineModule({
  id: "legacy-stream-copy",
  name: "直播流地址",
  tab: "stream",
  order: 20,
  routes: ["room"],
  panel: {
    title: "直播流地址",
    order: 20,
    render(container, ctx) {
      const grid = document.createElement("div");
      grid.className = "dyex-grid";

      const renderButtons = () => {
        if (ctx.signal?.aborted) return;
        grid.replaceChildren();
        const items = getStreamMenuItems(ctx);
        if (!items.length) {
          const empty = document.createElement("span");
          empty.className = "dyex-hint";
          empty.textContent = "暂未获取到流地址（未开播或页面数据未就绪）";
          grid.appendChild(empty);
          return;
        }
        for (const it of items) {
          const btn = document.createElement("button");
          btn.type = "button";
          btn.className = "dyex-btn";
          btn.textContent = it.label;
          btn.addEventListener("click", () => copyStream(it.type, it.quality, ctx));
          grid.appendChild(btn);
        }
      };

      const toolbar = document.createElement("div");
      toolbar.className = "dyex-row";
      const hint = document.createElement("span");
      hint.className = "dyex-hint";
      hint.textContent = "点击复制流地址，可用 PotPlayer / VLC 播放";
      const refreshBtn = document.createElement("button");
      refreshBtn.type = "button";
      refreshBtn.className = "dyex-btn";
      refreshBtn.textContent = "刷新";
      refreshBtn.addEventListener("click", renderButtons);
      toolbar.append(hint, refreshBtn);

      container.append(grid, toolbar);
      renderButtons();

      const unsubs = [];
      const cleanup = () => {
        while (unsubs.length) {
          try {
            unsubs.pop()();
          } catch {}
        }
      };

      if (ctx.eventBus?.on) {
        const refreshIfConnected = () => {
          if (ctx.signal?.aborted || !container.isConnected) {
            cleanup();
            return;
          }
          renderButtons();
        };
        unsubs.push(
          ctx.eventBus.on(EVENTS.ROOM_ENTER, refreshIfConnected, { signal: ctx.signal })
        );
        unsubs.push(
          ctx.eventBus.on(EVENTS.ROUTE_CHANGE, refreshIfConnected, { signal: ctx.signal })
        );
      }

      ctx.signal?.addEventListener?.("abort", cleanup, { once: true });
      return cleanup;
    },
  },
  mount() {
    // 被动流数据由 Stage 1 earlyHooks 自动捕获，无额外常驻轮询
  },
});

export default [legacyQualityModule, legacyStreamCopyModule];
