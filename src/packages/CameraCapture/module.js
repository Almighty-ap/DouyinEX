/**
 * CameraCapture 模块声明（F022 原画截图 & 原生 MediaRecorder 短视频录制）。
 * 自动发现入口：`virtual:dyex-modules`。
 */

import { defineModule } from "../../core/registry.js";
import {
  CAPTURE_FORMATS,
  RECORD_DEFAULT_SECONDS,
  RECORD_MAX_SECONDS,
  RECORD_MIN_SECONDS,
  formatDuration,
  formatSurfaceModeLabel,
} from "../../lib/capture.js";
import { createCaptureController, notify } from "./captureEngine.js";

const HOTKEY_SCREENSHOT_ID = "camera-capture:screenshot";

let activeController = null;

function syncPreserveDrawingBuffer(earlyHooks, enabled) {
  if (!earlyHooks) return;
  if (enabled !== false) {
    earlyHooks.enablePreserveDrawingBuffer?.();
  } else {
    earlyHooks.disablePreserveDrawingBuffer?.();
  }
}

function getCurrentScreenshotShortcut(ctx) {
  const bindings = ctx?.hotkey?.getBindings?.();
  if (Array.isArray(bindings)) {
    const rec = bindings.find((b) => b.id === HOTKEY_SCREENSHOT_ID);
    if (rec) return rec.combo || "未绑定";
  }
  return "Alt+S";
}

function triggerScreenshot(callerCtx) {
  if (activeController) {
    return activeController.captureScreenshot(callerCtx);
  }
  const route = callerCtx?.router?.getCurrentRoute?.() || callerCtx?.route;
  if (!route?.isRoom) {
    notify(callerCtx, "请先进入直播间后再使用截图功能", "info");
    return Promise.resolve({ ok: false, reason: "not-in-room" });
  }
  const temp = createCaptureController(callerCtx);
  return temp.captureScreenshot(callerCtx).finally(() => temp.dispose());
}

function triggerManualDisplayCapture(callerCtx) {
  if (activeController) {
    return activeController.captureViaDisplayMediaManual(callerCtx);
  }
  const route = callerCtx?.router?.getCurrentRoute?.() || callerCtx?.route;
  if (!route?.isRoom) {
    notify(callerCtx, "请先进入直播间后再使用标签页捕获截图", "info");
    return Promise.resolve({ ok: false, reason: "not-in-room" });
  }
  const temp = createCaptureController(callerCtx);
  return temp.captureViaDisplayMediaManual(callerCtx).finally(() => temp.dispose());
}

function triggerToggleRecording(callerCtx) {
  if (activeController) {
    return activeController.toggleRecording(callerCtx);
  }
  const route = callerCtx?.router?.getCurrentRoute?.() || callerCtx?.route;
  if (!route?.isRoom) {
    notify(callerCtx, "请先进入直播间后再录制短视频", "info");
    return false;
  }
  notify(callerCtx, "直播间尚未挂载完成，请稍候重试", "warn");
  return false;
}

function isRecordingNow() {
  return !!activeController?.isRecording?.();
}

function getRecordToolbarLabel() {
  if (!activeController?.isRecording?.()) return "开始录制";
  const st = activeController.getRecordingState();
  return `停止录制 (${formatDuration(st.elapsedSeconds)})`;
}

function renderPanel(container, ctx) {
  const ui = ctx.ui;
  const inRoom = !!ctx.route?.isRoom;

  // 1. 顶部快捷操作按钮行
  const actionRow = ui.el("div", { className: "dyex-grid-2" });

  const shotBtn = ui.createButton({
    label: `📷 原画截图 (${getCurrentScreenshotShortcut(ctx)})`,
    variant: "primary",
    disabled: !inRoom,
    title: "按直播源原始分辨率截屏",
    onClick: () => triggerScreenshot(ctx),
  });

  const recBtn = ui.createButton({
    label: "⏺ 开始录制",
    variant: "default",
    disabled: !inRoom,
    title: "使用原生 MediaRecorder 录制 WebM 短视频",
    onClick: () => triggerToggleRecording(ctx),
  });

  actionRow.append(shotBtn, recBtn);
  container.appendChild(actionRow);

  // 1b. 受限时的显式手动标签页捕获兜底按钮（绝不自动弹窗打扰）
  const fallbackRow = ui.el("div", { className: "dyex-row" });
  const fallbackHint = ui.el("span", {
    className: "dyex-desc",
    text: "跨域/WebGL 受限时可手动触发标签页捕获截图",
  });
  const displayCaptureBtn = ui.createButton({
    label: "🖥 标签页捕获截图",
    size: "sm",
    variant: "ghost",
    disabled: !inRoom,
    title: "手动调用浏览器标签页捕获按画面区域裁剪 1 帧",
    onClick: () => triggerManualDisplayCapture(ctx),
  });
  fallbackRow.append(fallbackHint, displayCaptureBtn);
  container.appendChild(fallbackRow);

  const audioRow = ui.el("div", { className: "dyex-row" });
  const tabRecBtn = ui.createButton({
    label: "标签页声音录制",
    size: "sm",
    title: "录制直播原画和所选标签页的全部声音",
    onClick: () => activeController?.startTabRecording(ctx),
  });
  audioRow.append(ui.el("span", {
    className: "dyex-desc",
    text: "普通录制无声时，请先停止录制，再选当前直播标签页并勾选共享音频。会录入该标签页的全部声音。",
  }), tabRecBtn);
  container.appendChild(audioRow);

  // 2. 实时媒体表面与录制状态行
  const statusRow = ui.el("div", { className: "dyex-row" });
  const surfaceText = ui.el("span", { className: "dyex-desc", text: "检测直播画面中..." });
  const statusBadge = ui.el("span", { className: "dyex-badge", text: inRoom ? "就绪" : "非房间页" });
  statusRow.append(surfaceText, statusBadge);
  container.appendChild(statusRow);

  const updateLiveUi = () => {
    const recState = activeController?.getRecordingState?.() || {
      recording: false,
      elapsedSeconds: 0,
      maxSeconds: RECORD_DEFAULT_SECONDS,
      warnNoAudio: false,
    };

    tabRecBtn.disabled = !inRoom || !activeController || recState.recording || !!recState.pendingTab;
    recBtn.disabled = !inRoom || !!recState.pendingTab;
    if (recState.recording) {
      recBtn.textContent = `⏹ 停止 (${formatDuration(recState.elapsedSeconds)}/${formatDuration(recState.maxSeconds)})`;
      recBtn.className = "dyex-btn dyex-btn-danger";
      statusBadge.textContent = recState.warnNoAudio
        ? `录制中 · 无声 ${formatDuration(recState.elapsedSeconds)}`
        : `录制中 ${formatDuration(recState.elapsedSeconds)}`;
    } else {
      recBtn.textContent = "⏺ 开始录制";
      recBtn.className = "dyex-btn";
      statusBadge.textContent = recState.pendingTab ? "等待共享" : inRoom ? "就绪" : "非房间页";
    }

    if (recState.lastCaptureRestriction) {
      fallbackHint.textContent = "上次直接抓帧受限，可点击右侧按钮手动标签页捕获";
      displayCaptureBtn.className = "dyex-btn dyex-btn-sm dyex-btn-primary";
    } else {
      fallbackHint.textContent = "跨域/WebGL 受限时可手动触发标签页捕获截图";
      displayCaptureBtn.className = "dyex-btn dyex-btn-sm dyex-btn-ghost";
    }

    if (!inRoom) {
      surfaceText.textContent = "进入直播间后即可使用截图与短视频录制";
      return;
    }

    const diag = activeController?.getSurfaceDiagnostics?.();
    if (!diag || !diag.element || !diag.ready) {
      surfaceText.textContent = "等待播放器加载画面...";
      return;
    }

    const modeLabel = diag.surfaceLabel || formatSurfaceModeLabel(diag);
    let audioHint = "";
    if (recState.audioSource === "tab") audioHint = " · 标签页声音";
    else if (recState.audioSource === "player") audioHint = " · 独立音频元素";
    else if (diag.hasEnhancedAudio) audioHint = " · 音频增强可用";
    else if (diag.hasPlayerOutput) {
      audioHint = diag.outputSilent ? " · 请开启直播声音" : " · 播放器声音";
    }
    surfaceText.textContent = `${modeLabel} ${diag.width}×${diag.height}${audioHint}`;
  };

  updateLiveUi();

  const unsubState = activeController?.subscribe?.(() => updateLiveUi()) || (() => {});
  ctx.onCleanup?.(unsubState);
  if (inRoom) {
    ctx.setInterval?.(updateLiveUi, 1500);
  }

  container.appendChild(ui.createDivider());

  // 3. 参数设置区（双向绑定 storage）
  container.appendChild(
    ui.createSelectRow({
      label: "截图保存格式",
      desc: "均按直播源原画分辨率导出",
      key: "captureFormat",
      options: [
        { value: "png", label: CAPTURE_FORMATS.png.label },
        { value: "jpeg", label: CAPTURE_FORMATS.jpeg.label },
        { value: "webp", label: CAPTURE_FORMATS.webp.label },
      ],
    })
  );

  container.appendChild(
    ui.createSwitchRow({
      label: "截图同时复制到剪贴板",
      desc: "写入无损 PNG 到系统剪贴板；若浏览器拒绝权限将自动降级为仅下载",
      key: "captureCopyClipboard",
    })
  );

  container.appendChild(
    ui.createNumberRow({
      label: "最长录制时长",
      desc: `范围 ${RECORD_MIN_SECONDS}–${RECORD_MAX_SECONDS} 秒，超时自动停止保存防止内存溢出`,
      key: "recordMaxSeconds",
      min: RECORD_MIN_SECONDS,
      max: RECORD_MAX_SECONDS,
      step: 5,
      unit: "秒",
    })
  );

  container.appendChild(
    ui.createSwitchRow({
      label: "保留 WebGL 绘图缓冲",
      desc: "启用 preserveDrawingBuffer 兼容 H.265 WASM 画布直接截图（变更后建议刷新页面）",
      key: "preserveDrawingBuffer",
      onChange: (val) => syncPreserveDrawingBuffer(ctx.earlyHooks, val),
    })
  );

  container.appendChild(
    ui.createHint(
      "WebM 短视频使用原生 MediaRecorder 录制，内置自适应码率上限与 200 MB 单次内存保护，切房或关闭页面前会自动停止保存；如遇跨域或 WebGL 空帧不会自动弹窗，可手动点击上方「标签页捕获截图」兜底。"
    )
  );
}

export default defineModule({
  id: "camera-capture",
  name: "截图与短视频录制",
  tab: "player",
  order: 38,
  routes: ["room"],
  settings: {
    preserveDrawingBuffer: { type: "boolean", default: true },
    captureFormat: { type: "enum", enum: ["png", "jpeg", "webp"], default: "png" },
    captureCopyClipboard: { type: "boolean", default: true },
    recordMaxSeconds: {
      type: "number",
      min: RECORD_MIN_SECONDS,
      max: RECORD_MAX_SECONDS,
      integer: true,
      default: RECORD_DEFAULT_SECONDS,
    },
  },
  toolbar: [
    {
      id: "camera-capture:screenshot",
      label: "截图",
      title: "原画截图 (Alt+S)",
      icon: "📷",
      order: 38,
      onClick: (ctx) => triggerScreenshot(ctx),
      action: (ctx) => triggerScreenshot(ctx),
    },
    {
      id: "camera-capture:record",
      label: "开始/停止录制",
      title: "原生 WebM 短视频录制",
      icon: "⏺",
      order: 39,
      isActive: isRecordingNow,
      getActive: isRecordingNow,
      getLabel: getRecordToolbarLabel,
      onClick: (ctx) => triggerToggleRecording(ctx),
      action: (ctx) => triggerToggleRecording(ctx),
    },
  ],
  hotkeys: [
    {
      id: HOTKEY_SCREENSHOT_ID,
      defaultKey: "Alt+S",
      combo: "Alt+S",
      label: "原画截图",
      description: "截取当前直播原画画面并保存/复制剪贴板",
      order: 38,
      handler: (services) => {
        const route = services?.router?.getCurrentRoute?.();
        if (!route?.isRoom && !activeController) return;
        triggerScreenshot(services);
      },
    },
  ],
  panel: {
    title: "截图与短视频录制",
    order: 38,
    render: renderPanel,
  },
  mount(ctx) {
    // 同步 preserveDrawingBuffer 设置与 Stage 1 earlyHooks 状态
    const settings = ctx.getSettings?.() || {};
    syncPreserveDrawingBuffer(ctx.earlyHooks, settings.preserveDrawingBuffer);
    ctx.onSettingChange?.((key, val) => {
      if (key === "preserveDrawingBuffer") {
        syncPreserveDrawingBuffer(ctx.earlyHooks, val);
      }
    });

    if (activeController) {
      try {
        activeController.dispose();
      } catch {}
      activeController = null;
    }

    const controller = createCaptureController(ctx);
    activeController = controller;

    const onAbort = () => {
      controller.stopRecording({ reason: "route-change" });
    };
    ctx.signal?.addEventListener?.("abort", onAbort, { once: true });

    return () => {
      ctx.signal?.removeEventListener?.("abort", onAbort);
      controller.dispose();
      if (activeController === controller) {
        activeController = null;
      }
    };
  },
});
