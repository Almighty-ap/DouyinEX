/**
 * F005 油猴菜单扩展与版本关于卡片 + F006 一键恢复默认 & JSON 配置导入导出（`config-tools`）：
 * - 持久常驻于 `room` 与 `non-room` 路由，展示在设置面板 `system`（系统与配置）页签
 * - 导出美化 JSON 备份（`douyinex-backup-v0.2.0-YYYYMMDD.json`）与一键复制剪贴板
 * - 支持 `.json` 文件导入与粘贴 JSON 导入，严格经 `src/lib/configBackup.js` 校验后原子落盘
 * - 两步内联确认重置（支持保留收藏/历史分片，无阻塞式系统弹窗）
 * - 版本与模块诊断卡片 + GitHub Releases 链接（依赖原生 `@updateURL`，不发起额外后台跨域请求）
 */

import { defineModule } from "../../core/registry.js";
import { toast as legacyToast } from "../../common/dom.js";
import {
  BACKUP_SCHEMA_VERSION,
  KNOWN_SHARD_KEYS,
  SHARD_METADATA,
  buildBackupFilename,
  computeResetOptions,
  createBackupEnvelope,
  getUtf8ByteLength,
  mergePartialImportPayload,
  serializeBackup,
  validateBackupPayload,
} from "../../lib/configBackup.js";

const RELEASES_URL = "https://github.com/Almighty-ap/DouyinEX/releases";
const ISSUES_URL = "https://github.com/Almighty-ap/DouyinEX/issues";
const RESET_ARM_MS = 3000;

function notify(ctx, message, type = "info", duration = 2800) {
  if (typeof ctx?.toast === "function") {
    ctx.toast(message, type, duration);
    return;
  }
  if (ctx?.eventBus?.listenerCount?.("ui:toast") > 0) {
    ctx.eventBus.emit("ui:toast", {
      message,
      msg: message,
      text: message,
      type,
      duration,
    });
    return;
  }
  legacyToast(message, type);
}

function formatRouteLabel(route) {
  if (!route) return "未知页面";
  if (route.isRoom && route.webRid) return `直播间 (${route.webRid})`;
  if (route.isRoom) return "直播间";
  switch (route.type) {
    case "follow":
      return "关注页";
    case "home":
      return "直播首页";
    case "category":
      return "分类页";
    case "search":
      return "搜索页";
    default:
      return "非房间页";
  }
}

async function copyTextToClipboard(text) {
  if (typeof GM_setClipboard === "function") {
    try {
      GM_setClipboard(text, "text");
      return true;
    } catch {}
  }
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  if (typeof document !== "undefined" && document.body) {
    try {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      ta.style.pointerEvents = "none";
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand("copy");
      ta.remove();
      return !!ok;
    } catch {}
  }
  return false;
}

function downloadJsonFile(filename, content) {
  if (typeof document === "undefined" || typeof Blob === "undefined" || typeof URL === "undefined") {
    return false;
  }
  let url = "";
  try {
    const blob = new Blob([content], { type: "application/json;charset=utf-8" });
    url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.style.display = "none";
    const mountParent = document.body || document.documentElement;
    if (!mountParent) return false;
    mountParent.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }, 1000);
    return true;
  } catch {
    if (url) {
      try {
        URL.revokeObjectURL(url);
      } catch {}
    }
    return false;
  }
}

function openExternalUrl(url) {
  try {
    const opened = typeof window !== "undefined" ? window.open(url, "_blank", "noopener,noreferrer") : null;
    if (opened) return true;
  } catch {}
  if (typeof document !== "undefined") {
    try {
      const a = document.createElement("a");
      a.href = url;
      a.target = "_blank";
      a.rel = "noopener noreferrer";
      a.style.display = "none";
      (document.body || document.documentElement)?.appendChild(a);
      a.click();
      a.remove();
      return true;
    } catch {}
  }
  return false;
}

function readFileAsText(file) {
  if (!file) return Promise.reject(new Error("未选择文件"));
  if (typeof file.text === "function") return file.text();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsText(file, "utf-8");
  });
}

function buildCurrentBackup(services) {
  const version = services?.version || "0.2.0";
  const rawExport = services?.storage?.exportAllConfig?.() || { settings: {}, shards: {} };
  const envelope = createBackupEnvelope(rawExport, { version });
  const json = serializeBackup(rawExport, { version, exportedAt: envelope.exportedAt });
  const filename = buildBackupFilename({ version });
  return {
    envelope,
    json,
    filename,
    settingCount: Object.keys(envelope.settings).length,
    shardCount: Object.keys(envelope.shards).length,
    byteLength: getUtf8ByteLength(json),
  };
}

function exportBackupAction(services) {
  try {
    const { json, filename, settingCount, shardCount } = buildCurrentBackup(services);
    const ok = downloadJsonFile(filename, json);
    if (ok) {
      notify(
        services,
        `已导出备份 ${filename}（${settingCount} 项配置 / ${shardCount} 个分片）`,
        "success"
      );
    } else {
      notify(services, "导出文件失败，请尝试「复制配置 JSON」", "error");
    }
  } catch (err) {
    notify(services, `导出配置失败：${err?.message || String(err)}`, "error");
  }
}

async function copyBackupAction(services) {
  try {
    const { json, settingCount, shardCount, byteLength } = buildCurrentBackup(services);
    const ok = await copyTextToClipboard(json);
    if (ok) {
      const kb = (byteLength / 1024).toFixed(1);
      notify(
        services,
        `已复制配置 JSON（${settingCount} 项配置 / ${shardCount} 个分片，${kb} KB）`,
        "success"
      );
    } else {
      notify(services, "复制失败，浏览器拒绝剪贴板写入", "error");
    }
  } catch (err) {
    notify(services, `复制配置失败：${err?.message || String(err)}`, "error");
  }
}

function renderBackupAndResetSection(container, ctx) {
  const ui = ctx.ui;

  // ==================== 1. 导出备份 ====================
  const exportRow = ui.el("div", { className: "dyex-row-inline" });

  const exportFileBtn = ui.createButton({
    label: "导出 JSON 备份",
    variant: "primary",
    onClick: () => exportBackupAction(ctx),
  });

  const copyJsonBtn = ui.createButton({
    label: "复制配置 JSON",
    variant: "default",
    onClick: () => copyBackupAction(ctx),
  });

  exportRow.append(exportFileBtn, copyJsonBtn);

  // ==================== 2. 导入配置（文件 + 粘贴 JSON） ====================
  // 隐藏尚未落地的 Plan B 分片芯片（dyex:followWatch / dyex:roomPrefs），保持导入校验层兼容
  const UNIMPLEMENTED_SHARD_KEYS = new Set(["dyex:followWatch", "dyex:roomPrefs"]);
  const VISIBLE_SHARD_KEYS = KNOWN_SHARD_KEYS.filter((k) => !UNIMPLEMENTED_SHARD_KEYS.has(k));
  const selectedShardSet = new Set(VISIBLE_SHARD_KEYS);

  const fileInput = ui.el("input", {
    type: "file",
    accept: ".json,application/json",
    style: { display: "none" },
  });

  const importStatusEl = ui.el("div", {
    style: { display: "none" },
  });

  const showInlineStatus = (message, isError = false) => {
    if (!message) {
      importStatusEl.style.display = "none";
      importStatusEl.textContent = "";
      return;
    }
    importStatusEl.style.display = "block";
    importStatusEl.className = isError ? "dyex-error-box" : "dyex-hint";
    importStatusEl.textContent = message;
  };

  const applyRawImportText = (rawText) => {
    const allowedShards =
      selectedShardSet.size === VISIBLE_SHARD_KEYS.length ? null : Array.from(selectedShardSet);
    const validation = validateBackupPayload(rawText, {
      knownSettingSchema: ctx.storage?.schema || null,
      allowedShards,
    });

    if (!validation.ok) {
      showInlineStatus(`校验未通过：${validation.error}`, true);
      notify(ctx, `导入失败：${validation.error}`, "error", 3600);
      return false;
    }

    try {
      const currentExport = ctx.storage?.exportAllConfig?.() || { settings: {}, shards: {} };
      const merged = mergePartialImportPayload(validation.payload, currentExport, {
        importSettings: true,
        allowedShards,
      });

      const applied = ctx.storage?.importAllConfig?.(merged.payload);
      if (!applied?.ok) {
        throw new Error("存储引擎未确认写入");
      }

      const settingCount = validation.stats.settingCount;
      const changedCount = Array.isArray(applied.updatedKeys) ? applied.updatedKeys.length : 0;
      const shardCount = validation.stats.shardCount;
      const skippedCount = validation.stats.skippedShardKeys.length;
      const skippedNote = skippedCount > 0 ? `（保留未选的 ${skippedCount} 个本地分片）` : "";

      const summary = `导入成功：读取 ${settingCount} 项配置（${changedCount} 项变更）、${shardCount} 个分片${skippedNote}`;
      showInlineStatus(summary, false);
      notify(ctx, summary, "success", 3200);
      ctx.eventBus?.emit?.("panel:refresh");
      return true;
    } catch (err) {
      const msg = err?.message || String(err);
      showInlineStatus(`导入应用失败：${msg}`, true);
      notify(ctx, `导入失败：${msg}`, "error", 3600);
      return false;
    }
  };

  fileInput.addEventListener("change", async () => {
    const file = fileInput.files?.[0];
    fileInput.value = "";
    if (!file) return;
    try {
      const text = await readFileAsText(file);
      applyRawImportText(text);
    } catch (err) {
      const msg = err?.message || "读取文件失败";
      showInlineStatus(msg, true);
      notify(ctx, msg, "error");
    }
  });

  const pastePanel = ui.el("div", {
    className: "dyex-row-stack",
    style: {
      display: "none",
      padding: "8px",
      borderRadius: "8px",
      background: "rgba(0, 0, 0, 0.22)",
      border: "1px solid rgba(255, 255, 255, 0.09)",
    },
  });

  const pasteTextarea = ui.el("textarea", {
    className: "dyex-textarea",
    rows: "5",
    placeholder: "在此粘贴 DouyinEX 导出的 JSON 配置文本...",
    style: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: "11.5px" },
  });

  const shardLabel = ui.el("span", {
    className: "dyex-desc",
    text: "导入包含的分片数据（取消勾选则保留本地对应分片）：",
  });

  const shardChipsWrap = ui.el("div", { className: "dyex-row-inline" });
  for (const shardKey of VISIBLE_SHARD_KEYS) {
    const meta = SHARD_METADATA[shardKey];
    const chip = ui.createChip({
      label: meta?.label || shardKey,
      active: true,
      title: shardKey,
      onClick: () => {
        if (selectedShardSet.has(shardKey)) {
          selectedShardSet.delete(shardKey);
          chip.setActive(false);
        } else {
          selectedShardSet.add(shardKey);
          chip.setActive(true);
        }
      },
    });
    shardChipsWrap.appendChild(chip);
  }

  const pasteActions = ui.el("div", { className: "dyex-row-inline" });
  const applyPasteBtn = ui.createButton({
    label: "校验并导入",
    variant: "primary",
    size: "sm",
    onClick: () => {
      if (applyRawImportText(pasteTextarea.value)) {
        pasteTextarea.value = "";
      }
    },
  });
  const clearPasteBtn = ui.createButton({
    label: "清空",
    variant: "ghost",
    size: "sm",
    onClick: () => {
      pasteTextarea.value = "";
      showInlineStatus("");
    },
  });
  const closePasteBtn = ui.createButton({
    label: "收起",
    variant: "ghost",
    size: "sm",
    onClick: () => {
      pastePanel.style.display = "none";
      pasteToggleBtn.classList.remove("is-active");
    },
  });
  pasteActions.append(applyPasteBtn, clearPasteBtn, closePasteBtn);
  pastePanel.append(pasteTextarea, shardLabel, shardChipsWrap, pasteActions);

  const importRow = ui.el("div", { className: "dyex-row-inline" });
  const importFileBtn = ui.createButton({
    label: "从文件导入 (.json)",
    variant: "default",
    onClick: () => fileInput.click(),
  });
  const pasteToggleBtn = ui.createButton({
    label: "粘贴 JSON 导入",
    variant: "default",
    onClick: () => {
      const opening = pastePanel.style.display === "none";
      pastePanel.style.display = opening ? "flex" : "none";
      pasteToggleBtn.classList.toggle("is-active", opening);
      if (opening) pasteTextarea.focus();
    },
  });
  importRow.append(importFileBtn, pasteToggleBtn, fileInput);

  // ==================== 3. 一键恢复默认（两步内联确认，无阻塞弹窗） ====================
  let keepUserShards = true;
  let resetArmed = false;
  let disarmTimer = null;

  const resetHint = ui.createHint();
  const updateResetHint = () => {
    const plan = computeResetOptions({
      includeShards: true,
      keepFavorites: keepUserShards,
      keepHistory: keepUserShards,
    });
    resetHint.textContent = keepUserShards
      ? `将恢复所有开关与参数为默认值，并保留「弹幕收藏 / 发送历史」分片（清理其余 ${plan.resetShards.length} 个分片）。`
      : `将恢复所有配置并清空全部 ${plan.resetShards.length} 个数据分片（含弹幕收藏、发送历史、黑名单等）。`;
  };

  const keepShardsRow = ui.createSwitchRow({
    label: "重置时保留收藏与发送历史",
    desc: "开启后仅重置参数开关，保留弹幕收藏与发言历史",
    checked: keepUserShards,
    onChange: (next) => {
      keepUserShards = !!next;
      updateResetHint();
    },
  });
  updateResetHint();

  const disarmResetButton = () => {
    if (disarmTimer) {
      if (typeof ctx.clearTimeout === "function") ctx.clearTimeout(disarmTimer);
      else clearTimeout(disarmTimer);
      disarmTimer = null;
    }
    resetArmed = false;
    resetBtn.textContent = "恢复默认配置";
    resetBtn.classList.remove("dyex-btn-primary");
    resetBtn.classList.add("dyex-btn-danger");
  };

  const resetBtn = ui.createButton({
    label: "恢复默认配置",
    variant: "danger",
    onClick: () => {
      if (!resetArmed) {
        resetArmed = true;
        resetBtn.textContent = "确认重置？3秒内再次点击";
        resetBtn.classList.remove("dyex-btn-danger");
        resetBtn.classList.add("dyex-btn-primary");
        disarmTimer = ctx.setTimeout(() => {
          disarmTimer = null;
          disarmResetButton();
        }, RESET_ARM_MS);
        return;
      }

      disarmResetButton();
      try {
        const opts = computeResetOptions({
          includeShards: true,
          keepFavorites: keepUserShards,
          keepHistory: keepUserShards,
        });
        ctx.storage?.resetAllConfig?.({
          includeShards: opts.includeShards,
          keepShards: opts.keepShards,
          keepKeys: opts.keepKeys,
        });
        const msg = opts.keepShards.length
          ? "已恢复默认配置（已保留弹幕收藏与发送历史）"
          : "已恢复默认配置并清空全部数据分片";
        notify(ctx, msg, "success", 3000);
        ctx.eventBus?.emit?.("panel:refresh");
      } catch (err) {
        notify(ctx, `重置失败：${err?.message || String(err)}`, "error");
      }
    },
  });

  const resetRow = ui.el("div", { className: "dyex-row" }, resetBtn);

  container.append(
    exportRow,
    importRow,
    pastePanel,
    importStatusEl,
    ui.createDivider(),
    keepShardsRow,
    resetHint,
    resetRow
  );

  return () => {
    if (disarmTimer) {
      if (typeof ctx.clearTimeout === "function") ctx.clearTimeout(disarmTimer);
      else clearTimeout(disarmTimer);
      disarmTimer = null;
    }
  };
}

function renderAboutSection(container, ctx) {
  const ui = ctx.ui;
  const version = ctx.version || "0.2.3";
  const activeModules = ctx.registry?.getActiveModules?.() || [];
  const preemptedModules = ctx.registry?.getPreemptedModules?.() || [];
  const currentRoute = ctx.router?.getCurrentRoute?.() || ctx.route || null;

  const headerRow = ui.el(
    "div",
    { className: "dyex-row" },
    ui.el(
      "div",
      { className: "dyex-row-inline" },
      ui.el("span", {
        className: "dyex-label",
        style: { fontWeight: "600", fontSize: "13.5px" },
        text: `DouyinEX v${version}`,
      }),
      ui.el("span", {
        className: "dyex-badge",
        text: `Schema v${BACKUP_SCHEMA_VERSION}`,
      })
    ),
    ui.el("span", {
      className: "dyex-badge",
      text: formatRouteLabel(currentRoute),
    })
  );

  const statGrid = ui.el(
    "div",
    { className: "dyex-grid-2" },
    ui.el(
      "div",
      { className: "dyex-list-item", style: { justifyContent: "space-between", padding: "6px 8px" } },
      ui.el("span", { className: "dyex-desc", text: "活跃模块" }),
      ui.el("span", {
        className: "dyex-val",
        text: `${activeModules.length} 个`,
      })
    ),
    ui.el(
      "div",
      { className: "dyex-list-item", style: { justifyContent: "space-between", padding: "6px 8px" } },
      ui.el("span", { className: "dyex-desc", text: "已取代旧模块" }),
      ui.el("span", {
        className: "dyex-val",
        text: `${preemptedModules.length} 个`,
      })
    )
  );

  container.append(headerRow, statGrid);

  if (preemptedModules.length > 0) {
    const names = preemptedModules.map((m) => m.id).join(", ");
    container.append(
      ui.createHint(`已无缝接管存量模块：${names}`)
    );
  }

  const linksRow = ui.el("div", { className: "dyex-row-inline" });

  const releasesAnchor = ui.el("a", {
    className: "dyex-btn dyex-btn-primary dyex-btn-sm",
    href: RELEASES_URL,
    target: "_blank",
    rel: "noopener noreferrer",
    style: { textDecoration: "none" },
    text: "前往 GitHub Releases 检查更新 ↗",
  });

  const issuesAnchor = ui.el("a", {
    className: "dyex-btn dyex-btn-sm",
    href: ISSUES_URL,
    target: "_blank",
    rel: "noopener noreferrer",
    style: { textDecoration: "none" },
    text: "反馈问题 ↗",
  });

  linksRow.append(releasesAnchor, issuesAnchor);

  const updateHint = ui.createHint(
    "版本自动更新由油猴管理器通过 @updateURL 原生托管，不发起额外后台网络请求。"
  );

  container.append(linksRow, updateHint);
}

const handleMenuExportBackup = (services) => {
  exportBackupAction(services);
};

const handleMenuCheckUpdates = () => {
  openExternalUrl(RELEASES_URL);
};

export default defineModule({
  id: "config-tools",
  name: "配置与版本",
  tab: "system",
  order: 90,
  routes: ["room", "non-room"],
  persist: true,
  menu: [
    {
      id: "config-tools:export-backup",
      label: "导出配置备份",
      order: 20,
      onClick: handleMenuExportBackup,
      action: handleMenuExportBackup,
    },
    {
      id: "config-tools:check-updates",
      label: "前往 GitHub Releases 检查更新",
      order: 30,
      onClick: handleMenuCheckUpdates,
      action: handleMenuCheckUpdates,
    },
  ],
  panels: [
    {
      id: "config-tools:backup",
      tab: "system",
      title: "配置备份与重置",
      order: 90,
      render: renderBackupAndResetSection,
    },
    {
      id: "config-tools:about",
      tab: "system",
      title: "关于与版本",
      order: 99,
      render: renderAboutSection,
    },
  ],
  mount() {
    // 无额外后台轮询；菜单由 main.js 统一注册，UI 在面板 system 页签按需渲染
  },
});
