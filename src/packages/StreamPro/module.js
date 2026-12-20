/**
 * F033 StreamPro — 增强直播流解析、主/备 CDN 线路、H264/H265 编码识别与外置播放器联动。
 *
 * 取代 `legacy-stream-copy`：
 * - 主真源：`earlyHooks.getCachedRoomEnter(webRid)` + 实时 `EVENTS.ROOM_ENTER` / `onRoomEnterPayload`
 * - 无缝回退：`src/lib/streamData.js`（内部回退 `src/lib/stream.js` `extractStreamFromPaceF`）
 * - 支持双流 `pull_datas`、全档位（origin/uhd/hd/sd/ld/ao）、主/备线切换、VCodec 角标、
 *   一键复制 FLV/HLS、拉起 `potplayer://<url>` 与一键复制带 Referer 的 FFmpeg 录制命令。
 */

import { defineModule } from "../../core/registry.js";
import { EVENTS } from "../../core/eventBus.js";
import { earlyHooks as defaultEarlyHooks } from "../../core/earlyHooks.js";
import { parseLiveRoute } from "../../core/router.js";
import { win, copyText } from "../../common/env.js";
import { toast } from "../../common/dom.js";
import {
  STREAM_LINE_LABELS,
  resolveStreamBundle,
  pickStreamVariant,
  buildPotPlayerUrl,
  buildFfmpegCommand,
} from "../../lib/streamData.js";

let latestRoomEnterEntry = null;

function showToast(ctx, msg, type = "info") {
  if (typeof ctx?.toast === "function") {
    ctx.toast(msg, type);
    return;
  }
  if (ctx?.eventBus?.listenerCount?.("ui:toast") > 0) {
    ctx.eventBus.emit("ui:toast", { message: msg, msg, text: msg, type });
    return;
  }
  toast(msg, type);
}

function resolveWebRid(ctx) {
  if (ctx?.webRid) return String(ctx.webRid).trim();
  const route = ctx?.router?.getCurrentRoute?.();
  if (route?.webRid) return String(route.webRid).trim();
  if (typeof location !== "undefined" && location?.href) {
    return parseLiveRoute(location.href).webRid;
  }
  return null;
}

function getCurrentBundle(ctx) {
  const webRid = resolveWebRid(ctx);
  const hooks = ctx?.earlyHooks || defaultEarlyHooks;
  const cachedRoomEnter =
    typeof hooks?.getCachedRoomEnter === "function"
      ? hooks.getCachedRoomEnter(webRid) || (!webRid ? hooks.getLatestRoomEnter?.() : null)
      : null;

  return resolveStreamBundle({
    liveRoomEnter: latestRoomEnterEntry,
    cachedRoomEnter,
    paceF: win?.__pace_f,
    webRid,
  });
}

function launchExternalProtocol(protocolUrl) {
  if (!protocolUrl || typeof document === "undefined") return false;
  try {
    const a = document.createElement("a");
    a.href = protocolUrl;
    a.rel = "noopener noreferrer";
    a.style.display = "none";
    const host = document.body || document.documentElement;
    if (!host) return false;
    host.appendChild(a);
    a.click();
    a.remove();
    return true;
  } catch {
    return false;
  }
}

function formatSourceLabel(source) {
  if (source === "roomEnter") return "房间接口实时捕获";
  if (source === "paceF") return "SSR 页面深度解析";
  if (source === "paceF-fallback") return "SSR 基础回退";
  return "直播流已就绪";
}

function formatBitrate(kbpsOrBps) {
  const n = Number(kbpsOrBps);
  if (!Number.isFinite(n) || n <= 0) return "";
  // 抖音 sdk_params.vbitrate 通常为 bps 或 kbps：大于 50000 视为 bps
  const kbps = n > 50000 ? Math.round(n / 1000) : Math.round(n);
  if (kbps >= 1000) return `${(kbps / 1000).toFixed(1)} Mbps`;
  return `${kbps} kbps`;
}

function createBadge(text, accent = false) {
  const badge = document.createElement("span");
  badge.className = "dyex-badge";
  badge.textContent = text;
  if (accent) {
    badge.style.background = "var(--dyex-accent-soft, rgba(254, 44, 85, 0.16))";
    badge.style.border = "1px solid var(--dyex-accent-border, rgba(254, 44, 85, 0.42))";
    badge.style.color = "#ff8fa3";
  }
  return badge;
}

const streamProModule = defineModule({
  id: "stream-pro",
  name: "直播流与外置播放",
  tab: "stream",
  order: 20,
  routes: ["room"],
  replaces: ["legacy-stream-copy"],
  panel: {
    title: "直播流与外置播放 (StreamPro)",
    order: 20,
    render(container, ctx) {
      let selectedStreamId = null;
      let selectedQuality = null;
      let selectedLine = "main";

      const root = document.createElement("div");
      root.className = "dyex-row-stack";
      root.style.gap = "8px";
      container.appendChild(root);

      const copyWithToast = async (text, successMsg) => {
        if (!text) {
          showToast(ctx, "当前档位/线路暂无可用地址", "error");
          return;
        }
        try {
          await copyText(text);
          showToast(ctx, successMsg, "success");
        } catch {
          showToast(ctx, "剪贴板写入失败，请检查浏览器权限", "error");
        }
      };

      const renderView = () => {
        if (ctx.signal?.aborted) return;
        root.replaceChildren();

        const webRid = resolveWebRid(ctx);
        const bundle = getCurrentBundle(ctx);

        // 顶栏：数据源状态 + 编码/分辨率角标 + 刷新按钮
        const topRow = document.createElement("div");
        topRow.className = "dyex-row";

        const badgeWrap = document.createElement("div");
        badgeWrap.className = "dyex-row-inline";

        const refreshBtn = document.createElement("button");
        refreshBtn.type = "button";
        refreshBtn.className = "dyex-btn dyex-btn-sm";
        refreshBtn.textContent = "刷新流";
        refreshBtn.addEventListener("click", renderView);

        if (!bundle || !bundle.streams?.length) {
          badgeWrap.appendChild(createBadge("未捕获到流"));
          topRow.append(badgeWrap, refreshBtn);

          const empty = document.createElement("div");
          empty.className = "dyex-hint";
          empty.textContent =
            "暂未获取到直播流地址（直播间未开播或页面数据未就绪，可稍后点击「刷新流」）。";

          root.append(topRow, empty);
          return;
        }

        // 同步选中项到当前 bundle
        const activeStream =
          bundle.streams.find((s) => s.id === selectedStreamId) || bundle.streams[0];
        selectedStreamId = activeStream.id;

        if (!selectedQuality || !activeStream.qualities[selectedQuality]) {
          selectedQuality =
            (activeStream.defaultQuality && activeStream.qualities[activeStream.defaultQuality]
              ? activeStream.defaultQuality
              : activeStream.orderedQualities.find((q) => q !== "ao")) ||
            activeStream.orderedQualities[0];
        }

        const currentTier = activeStream.qualities[selectedQuality];
        if (!currentTier?.lines?.[selectedLine]) {
          selectedLine = currentTier?.lines?.main ? "main" : "backup";
        }

        const picked = pickStreamVariant(bundle, {
          streamId: selectedStreamId,
          quality: selectedQuality,
          line: selectedLine,
          protocol: "flv",
        });

        badgeWrap.appendChild(createBadge(formatSourceLabel(bundle.source)));
        if (picked?.vcodec) {
          badgeWrap.appendChild(createBadge(picked.vcodec, picked.vcodec === "H265"));
        } else if (picked?.isAudioOnly) {
          badgeWrap.appendChild(createBadge("AUDIO ONLY", true));
        }
        if (picked?.resolution) {
          badgeWrap.appendChild(createBadge(picked.resolution));
        }
        const brText = formatBitrate(picked?.bitrate);
        if (brText) {
          badgeWrap.appendChild(createBadge(brText));
        }

        topRow.append(badgeWrap, refreshBtn);
        root.appendChild(topRow);

        // 1. 双流机位切换（仅在 pull_datas 存在多路独立流时展示）
        if (bundle.hasDualStream) {
          const streamBlock = document.createElement("div");
          streamBlock.className = "dyex-row-stack";
          const lbl = document.createElement("span");
          lbl.className = "dyex-desc";
          lbl.textContent = "多路机位 (pull_datas)";
          const chips = document.createElement("div");
          chips.className = "dyex-row-inline";
          for (const s of bundle.streams) {
            const chip = document.createElement("button");
            chip.type = "button";
            chip.className = `dyex-chip${s.id === selectedStreamId ? " is-active" : ""}`;
            chip.textContent = s.label;
            chip.addEventListener("click", () => {
              selectedStreamId = s.id;
              renderView();
            });
            chips.appendChild(chip);
          }
          streamBlock.append(lbl, chips);
          root.appendChild(streamBlock);
        }

        // 2. 清晰度档位选择（origin/uhd/hd/sd/ld/ao）
        const qualityBlock = document.createElement("div");
        qualityBlock.className = "dyex-row-stack";
        const qLabel = document.createElement("span");
        qLabel.className = "dyex-desc";
        qLabel.textContent = "清晰度档位";
        const qChips = document.createElement("div");
        qChips.className = "dyex-row-inline";

        for (const qKey of activeStream.orderedQualities) {
          const tier = activeStream.qualities[qKey];
          if (!tier) continue;
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = `dyex-chip${qKey === selectedQuality ? " is-active" : ""}`;
          const codecHint =
            tier.lines[selectedLine]?.vcodec ||
            tier.lines.main?.vcodec ||
            tier.lines.backup?.vcodec ||
            "";
          chip.textContent = codecHint ? `${tier.label} · ${codecHint}` : tier.label;
          chip.title = `SDK 键: ${qKey}`;
          chip.addEventListener("click", () => {
            selectedQuality = qKey;
            renderView();
          });
          qChips.appendChild(chip);
        }
        qualityBlock.append(qLabel, qChips);
        root.appendChild(qualityBlock);

        // 3. CDN 主线/备线选择
        const lineRow = document.createElement("div");
        lineRow.className = "dyex-row";
        const lineLbl = document.createElement("span");
        lineLbl.className = "dyex-desc";
        lineLbl.textContent = "CDN 线路";
        const lineChips = document.createElement("div");
        lineChips.className = "dyex-row-inline";

        for (const lineKey of ["main", "backup"]) {
          const hasLine = !!currentTier?.lines?.[lineKey];
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = `dyex-chip${selectedLine === lineKey && hasLine ? " is-active" : ""}`;
          chip.disabled = !hasLine;
          chip.textContent = STREAM_LINE_LABELS[lineKey];
          if (!hasLine) {
            chip.title = "当前档位未提供该线路";
            chip.style.opacity = "0.45";
            chip.style.cursor = "not-allowed";
          } else {
            chip.addEventListener("click", () => {
              selectedLine = lineKey;
              renderView();
            });
          }
          lineChips.appendChild(chip);
        }
        lineRow.append(lineLbl, lineChips);
        root.appendChild(lineRow);

        // 4. 操作区：复制 FLV / 复制 HLS / PotPlayer 播放 / 复制 FFmpeg 命令
        const actionGrid = document.createElement("div");
        actionGrid.className = "dyex-grid-2";

        const flvUrl = picked?.flv || "";
        const hlsUrl = picked?.hls || "";
        const primaryUrl = flvUrl || hlsUrl;
        const primaryProto = flvUrl ? "flv" : "hls";

        const copyFlvBtn = document.createElement("button");
        copyFlvBtn.type = "button";
        copyFlvBtn.className = "dyex-btn";
        copyFlvBtn.textContent = "复制 FLV";
        copyFlvBtn.disabled = !flvUrl;
        copyFlvBtn.addEventListener("click", () =>
          copyWithToast(
            flvUrl,
            `已复制 ${picked.qualityLabel} (${picked.line}) FLV 地址`
          )
        );

        const copyHlsBtn = document.createElement("button");
        copyHlsBtn.type = "button";
        copyHlsBtn.className = "dyex-btn";
        copyHlsBtn.textContent = "复制 HLS";
        copyHlsBtn.disabled = !hlsUrl;
        copyHlsBtn.addEventListener("click", () =>
          copyWithToast(
            hlsUrl,
            `已复制 ${picked.qualityLabel} (${picked.line}) HLS 地址`
          )
        );

        const potBtn = document.createElement("button");
        potBtn.type = "button";
        potBtn.className = "dyex-btn dyex-btn-primary";
        potBtn.textContent = "PotPlayer 播放";
        potBtn.disabled = !primaryUrl;
        potBtn.title = "通过 potplayer:// 协议调用 Windows 本地 PotPlayer 播放";
        potBtn.addEventListener("click", () => {
          const potUrl = buildPotPlayerUrl(primaryUrl);
          if (!potUrl) {
            showToast(ctx, "流地址无效，无法拉起 PotPlayer", "error");
            return;
          }
          const ok = launchExternalProtocol(potUrl);
          showToast(
            ctx,
            ok
              ? `已尝试通过 PotPlayer 打开 ${picked.qualityLabel} (${primaryProto.toUpperCase()})`
              : "拉起外部协议失败，请复制流地址手动打开",
            ok ? "success" : "error"
          );
        });

        const ffmpegBtn = document.createElement("button");
        ffmpegBtn.type = "button";
        ffmpegBtn.className = "dyex-btn";
        ffmpegBtn.textContent = "复制 FFmpeg 命令";
        ffmpegBtn.disabled = !primaryUrl;
        ffmpegBtn.title = "复制带 Referer 请求头的无损拷贝 FFmpeg 录制命令";
        ffmpegBtn.addEventListener("click", () => {
          const cmd = buildFfmpegCommand(primaryUrl, {
            webRid: webRid || bundle.webRid || "",
            protocol: primaryProto,
          });
          copyWithToast(
            cmd,
            `已复制 ${picked.qualityLabel} FFmpeg 命令（已附带 Referer）`
          );
        });

        actionGrid.append(copyFlvBtn, copyHlsBtn, potBtn, ffmpegBtn);
        root.appendChild(actionGrid);

        // 5. 过期与 Referer 提示
        const divider = document.createElement("hr");
        divider.className = "dyex-divider";
        const hint = document.createElement("p");
        hint.className = "dyex-hint";
        hint.textContent =
          "提示：直播流地址含时效签名会过期，且部分 CDN 节点会校验 Referer（https://live.douyin.com/）。Windows 推荐优先用 PotPlayer 打开，或直接使用上方已带 Referer 的 FFmpeg 命令录制。";
        root.append(divider, hint);
      };

      renderView();

      const unsubs = [];
      const cleanup = () => {
        while (unsubs.length) {
          try {
            unsubs.pop()();
          } catch {}
        }
      };

      const refreshIfAlive = (entry) => {
        if (entry && typeof entry === "object" && entry.payload) {
          latestRoomEnterEntry = entry;
        }
        if (ctx.signal?.aborted || !container.isConnected) {
          cleanup();
          return;
        }
        renderView();
      };

      if (ctx.eventBus?.on) {
        unsubs.push(
          ctx.eventBus.on(EVENTS.ROOM_ENTER, refreshIfAlive, { signal: ctx.signal })
        );
        unsubs.push(
          ctx.eventBus.on(EVENTS.ROUTE_CHANGE, () => refreshIfAlive(null), {
            signal: ctx.signal,
          })
        );
      }

      const hooks = ctx.earlyHooks || defaultEarlyHooks;
      if (typeof hooks?.onRoomEnterPayload === "function") {
        unsubs.push(hooks.onRoomEnterPayload(refreshIfAlive));
      }

      ctx.signal?.addEventListener?.("abort", cleanup, { once: true });
      return cleanup;
    },
  },
  mount(ctx) {
    latestRoomEnterEntry = null;
    const hooks = ctx.earlyHooks || defaultEarlyHooks;
    const cached = hooks?.getCachedRoomEnter?.(ctx.webRid);
    if (cached) {
      latestRoomEnterEntry = cached;
    }

    const onEnter = (entry) => {
      if (ctx.signal?.aborted) return;
      if (entry && typeof entry === "object") {
        latestRoomEnterEntry = entry;
      }
    };

    ctx.eventBus?.on?.(EVENTS.ROOM_ENTER, onEnter, { signal: ctx.signal });
    if (typeof hooks?.onRoomEnterPayload === "function") {
      const off = hooks.onRoomEnterPayload(onEnter);
      ctx.onCleanup(off);
    }
    ctx.onCleanup(() => {
      latestRoomEnterEntry = null;
    });
  },
});

export default streamProModule;
