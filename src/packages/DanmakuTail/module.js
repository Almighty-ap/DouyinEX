import { defineModule } from "../../core/registry.js";
import { storage } from "../../core/storage.js";
import { chatSender } from "../../core/chatSender.js";
import {
  TAIL_PART_MAX_CHARS,
  buildTailPreview,
  countCodepoints,
  normalizeTailPart,
} from "../../lib/chatTail.js";
import { createBoundUi } from "../Panel/ui.js";
import { mountDanmakuTail } from "./interceptor.js";

/**
 * F041 弹幕前缀 / 后缀小尾巴模块（`danmaku-tail`）：
 * - tab: `"interact"`, order: 25, routes: `["room"]`；
 * - 注册 `ctx.chatSender.registerBeforeSendHook` 与严格 IME 豁免的手动聊天框 Enter/点击拦截；
 * - 按 Unicode 码点安全截断至 50 字（绝不截断代理对 emoji），永久豁免 `+1` 与福袋口令。
 */

function renderDanmakuTailPanel(container, ctx = {}) {
  const doc = container.ownerDocument || document;
  const store = ctx.storage || storage;
  const ui = ctx.ui || createBoundUi(ctx);
  const readSettings = () =>
    typeof ctx.getSettings === "function" ? ctx.getSettings() : store.getSettings();

  const enableRow = ui.createSwitchRow({
    key: "tailEnabled",
    label: "启用弹幕小尾巴",
    desc: "发送弹幕时自动拼接自定义前缀 / 后缀（总长自动按 50 字码点安全截断）",
  });

  const prefixRow = ui.createInputRow({
    key: "tailPrefix",
    label: `前缀（最多 ${TAIL_PART_MAX_CHARS} 字）`,
    placeholder: "例如：【铁粉】 ",
    onInput: () => updatePreview(),
    onChange: () => updatePreview(),
  });
  prefixRow.input.maxLength = TAIL_PART_MAX_CHARS * 2;

  const suffixRow = ui.createInputRow({
    key: "tailSuffix",
    label: `后缀（最多 ${TAIL_PART_MAX_CHARS} 字）`,
    placeholder: "例如： ✨",
    onInput: () => updatePreview(),
    onChange: () => updatePreview(),
  });
  suffixRow.input.maxLength = TAIL_PART_MAX_CHARS * 2;

  const autoRow = ui.createSwitchRow({
    key: "tailApplyToAuto",
    label: "同时作用于自动发送（循环 / 场控）",
    desc: "默认仅对手动发送生效；+1 跟发与福袋口令始终豁免，绝不改写口令",
  });

  const previewRow = doc.createElement("div");
  previewRow.className = "dyex-row";

  const previewText = doc.createElement("span");
  previewText.className = "dyex-desc dyex-grow";

  const previewCount = doc.createElement("span");
  previewCount.className = "dyex-badge";

  previewRow.append(previewText, previewCount);

  const hint = ui.createHint(
    "提示：中文输入法组字期间（IME）按 Enter 不会触发拦截；已包含相同前后缀的消息不会重复拼接。"
  );

  function updatePreview() {
    const s = readSettings();
    const curPrefix = normalizeTailPart(prefixRow.getValue());
    const curSuffix = normalizeTailPart(suffixRow.getValue());
    const preview = buildTailPreview("主播666", {
      ...s,
      tailPrefix: curPrefix,
      tailSuffix: curSuffix,
    });
    const enabled = enableRow.getValue();
    previewText.textContent = enabled
      ? `预览：${preview.text}`
      : `预览（未启用）：${preview.text}`;
    const pLen = countCodepoints(curPrefix);
    const sLen = countCodepoints(curSuffix);
    previewCount.textContent = `前后缀 ${pLen}+${sLen} · 总 ${preview.codepoints}/${preview.maxChars}`;
  }

  enableRow.input.addEventListener("change", updatePreview);
  updatePreview();

  const offSetting = (ctx.onSettingChange || store.onSettingChange)((key) => {
    if (
      key === "tailEnabled" ||
      key === "tailPrefix" ||
      key === "tailSuffix" ||
      key === "tailApplyToAuto"
    ) {
      updatePreview();
    }
  });

  container.append(enableRow, prefixRow, suffixRow, autoRow, previewRow, hint);

  const cleanup = () => {
    offSetting?.();
  };
  ctx.onCleanup?.(cleanup);
  return cleanup;
}

const danmakuTailModule = defineModule({
  id: "danmaku-tail",
  name: "弹幕小尾巴",
  tab: "interact",
  order: 25,
  routes: ["room"],
  settings: {
    tailEnabled: { type: "boolean", default: false },
    tailPrefix: {
      type: "string",
      default: "",
      normalize: (v) => normalizeTailPart(v, TAIL_PART_MAX_CHARS),
    },
    tailSuffix: {
      type: "string",
      default: "",
      normalize: (v) => normalizeTailPart(v, TAIL_PART_MAX_CHARS),
    },
    tailApplyToAuto: { type: "boolean", default: false },
  },
  panel: {
    id: "danmaku-tail:panel",
    title: "弹幕小尾巴",
    tab: "interact",
    order: 25,
    render: renderDanmakuTailPanel,
  },
  mount(ctx = {}) {
    return mountDanmakuTail({
      ...ctx,
      storage: ctx.storage || storage,
      chatSender: ctx.chatSender || chatSender,
    });
  },
});

export default danmakuTailModule;
