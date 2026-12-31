import test from "node:test";
import assert from "node:assert/strict";
import {
  BACKUP_APP,
  BACKUP_FORMAT,
  BACKUP_SCHEMA_VERSION,
  KNOWN_SHARD_KEYS,
  buildBackupFilename,
  computeResetOptions,
  createBackupEnvelope,
  filterBackupShards,
  mergePartialImportPayload,
  serializeBackup,
  validateBackupPayload,
} from "../src/lib/configBackup.js";
import { createMemoryBackend, createStorage, STORAGE_KEYS } from "../src/core/storage.js";
import { createRegistry } from "../src/core/registry.js";
import videoToolbarModule from "../src/packages/VideoToolbar/module.js";
import configToolsModule from "../src/packages/ConfigTools/module.js";

test("createBackupEnvelope 与 serializeBackup 生成标准配置备份信封", () => {
  const fixedTime = "2026-12-20T08:30:00.000Z";
  const raw = {
    settings: {
      schemaVersion: 2,
      autoQuality: false,
      hideGiftBar: true,
      loopMin: 2500,
    },
    shards: {
      [STORAGE_KEYS.FAVORITES]: ["666", "主播好帅"],
      [STORAGE_KEYS.HISTORY]: ["晚上好"],
      [STORAGE_KEYS.BLACKLIST]: { users: ["spammer"], rooms: {} },
      invalidShardKey: ["should-be-ignored"],
    },
  };

  const envelope = createBackupEnvelope(raw, {
    version: "v0.2.0",
    exportedAt: fixedTime,
  });

  assert.equal(envelope.format, BACKUP_FORMAT);
  assert.equal(envelope.app, BACKUP_APP);
  assert.equal(envelope.version, "0.2.0");
  assert.equal(envelope.schemaVersion, BACKUP_SCHEMA_VERSION);
  assert.equal(envelope.exportedAt, fixedTime);
  assert.equal("schemaVersion" in envelope.settings, false);
  assert.equal(envelope.settings.hideGiftBar, true);
  assert.deepEqual(envelope.shards[STORAGE_KEYS.FAVORITES], ["666", "主播好帅"]);
  assert.equal("invalidShardKey" in envelope.shards, false);

  const json = serializeBackup(raw, { version: "0.2.0", exportedAt: fixedTime });
  assert.ok(json.includes('\n  "format": "douyinex-backup"'));
  const reparsed = validateBackupPayload(json);
  assert.equal(reparsed.ok, true);
  assert.equal(reparsed.stats.settingCount, 3);
  assert.equal(reparsed.stats.shardCount, 3);
});

test("validateBackupPayload 严格拒绝畸形 JSON、非对象根、缺失结构与非法版本", () => {
  assert.equal(validateBackupPayload("").code, "EMPTY_INPUT");
  assert.equal(validateBackupPayload("   \n  ").code, "EMPTY_INPUT");
  assert.equal(validateBackupPayload("{bad json").code, "INVALID_JSON");
  assert.equal(validateBackupPayload("null").code, "INVALID_ROOT_TYPE");
  assert.equal(validateBackupPayload("[]").code, "INVALID_ROOT_TYPE");
  assert.equal(validateBackupPayload('"hello"').code, "INVALID_ROOT_TYPE");
  assert.equal(validateBackupPayload(123).code, "INVALID_ROOT_TYPE");

  // 缺失 format/app 标识或缺少 schemaVersion / 数据区
  assert.equal(validateBackupPayload({}).code, "MISSING_STRUCTURE");
  assert.equal(validateBackupPayload({ settings: { autoQuality: true } }).code, "MISSING_STRUCTURE");
  assert.equal(
    validateBackupPayload({ format: BACKUP_FORMAT, settings: {} }).code,
    "MISSING_STRUCTURE"
  );
  assert.equal(
    validateBackupPayload({ format: BACKUP_FORMAT, schemaVersion: 2 }).code,
    "MISSING_STRUCTURE"
  );

  // 非法 format / app / schemaVersion / exportedAt
  assert.equal(
    validateBackupPayload({ format: "other-backup", schemaVersion: 2, settings: {} }).code,
    "UNSUPPORTED_FORMAT"
  );
  assert.equal(
    validateBackupPayload({ app: "OtherApp", schemaVersion: 2, settings: {} }).code,
    "UNSUPPORTED_APP"
  );
  assert.equal(
    validateBackupPayload({ format: BACKUP_FORMAT, schemaVersion: 0, settings: {} }).code,
    "UNSUPPORTED_SCHEMA_VERSION"
  );
  assert.equal(
    validateBackupPayload({ format: BACKUP_FORMAT, schemaVersion: 99, settings: {} }).code,
    "UNSUPPORTED_SCHEMA_VERSION"
  );
  assert.equal(
    validateBackupPayload({ format: BACKUP_FORMAT, schemaVersion: "2", settings: {} }).code,
    "UNSUPPORTED_SCHEMA_VERSION"
  );
  assert.equal(
    validateBackupPayload({
      format: BACKUP_FORMAT,
      schemaVersion: 2,
      exportedAt: "not-a-date",
      settings: {},
    }).code,
    "INVALID_EXPORTED_AT"
  );
});

test("validateBackupPayload 严格拦截原型污染键 (__proto__ / constructor / prototype) 与类型异常", () => {
  // 通过原始 JSON 文本注入 __proto__（JSON.parse 会将其作为自有属性挂载）
  const protoJson = JSON.stringify({
    format: BACKUP_FORMAT,
    schemaVersion: 2,
    settings: {},
  }).replace('"settings":{}', '"settings":{"__proto__":{"polluted":true}}');

  const r1 = validateBackupPayload(protoJson);
  assert.equal(r1.ok, false);
  assert.equal(r1.code, "PROTOTYPE_POLLUTION");
  assert.equal(r1.key, "__proto__");
  assert.equal(({}).polluted, undefined);

  // 嵌套在 shards 里的 constructor / prototype 也必须被拒绝
  const ctorJson =
    '{"format":"douyinex-backup","schemaVersion":2,"settings":{},"shards":{"dyex:roomPrefs":{"123":{"constructor":{"prototype":{"x":1}}}}}}';
  const r2 = validateBackupPayload(ctorJson);
  assert.equal(r2.ok, false);
  assert.equal(r2.code, "PROTOTYPE_POLLUTION");
  assert.equal(r2.key, "constructor");

  const protoTopJson =
    '{"format":"douyinex-backup","schemaVersion":2,"prototype":{},"settings":{}}';
  const r3 = validateBackupPayload(protoTopJson);
  assert.equal(r3.ok, false);
  assert.equal(r3.code, "PROTOTYPE_POLLUTION");
  assert.equal(r3.key, "prototype");

  // settings / shards 类型校验与分片结构校验
  assert.equal(
    validateBackupPayload({ format: BACKUP_FORMAT, schemaVersion: 2, settings: [] }).code,
    "INVALID_SETTINGS_TYPE"
  );
  assert.equal(
    validateBackupPayload({ format: BACKUP_FORMAT, schemaVersion: 2, shards: "bad" }).code,
    "INVALID_SHARDS_TYPE"
  );
  assert.equal(
    validateBackupPayload({
      format: BACKUP_FORMAT,
      schemaVersion: 2,
      shards: { evilKey: [] },
    }).code,
    "INVALID_SHARD_KEY"
  );
  assert.equal(
    validateBackupPayload({
      format: BACKUP_FORMAT,
      schemaVersion: 2,
      shards: { [STORAGE_KEYS.FAVORITES]: { not: "array" } },
    }).code,
    "INVALID_SHARD_TYPE"
  );
  assert.equal(
    validateBackupPayload({
      format: BACKUP_FORMAT,
      schemaVersion: 2,
      shards: { [STORAGE_KEYS.BLACKLIST]: { users: "not-array", rooms: {} } },
    }).code,
    "INVALID_SHARD_TYPE"
  );

  // 非有限数字 / Schema 字段类型校验
  assert.equal(
    validateBackupPayload({
      format: BACKUP_FORMAT,
      schemaVersion: 2,
      settings: { loopMin: NaN },
    }).code,
    "INVALID_VALUE_TYPE"
  );
  assert.equal(
    validateBackupPayload(
      {
        format: BACKUP_FORMAT,
        schemaVersion: 2,
        settings: { autoQuality: "yes" },
      },
      { knownSettingSchema: { autoQuality: { type: "boolean", default: true } } }
    ).code,
    "INVALID_SETTING_VALUE"
  );
});

test("validateBackupPayload 拦截超体积载荷且不污染现有存储", () => {
  const backend = createMemoryBackend();
  const store = createStorage({ backend });
  store.setSetting("hideGiftBar", true);

  const huge = JSON.stringify({
    format: BACKUP_FORMAT,
    schemaVersion: 2,
    settings: { shieldKeywords: "a".repeat(2048) },
  });

  const res = validateBackupPayload(huge, { maxBytes: 512 });
  assert.equal(res.ok, false);
  assert.equal(res.code, "PAYLOAD_TOO_LARGE");
  assert.ok(res.byteLength > 512);
  assert.equal(store.getSettings().hideGiftBar, true);
  store.destroy();
});

test("局部分片导入过滤（filterBackupShards + mergePartialImportPayload）保留未选中的本地分片", () => {
  const shards = {
    [STORAGE_KEYS.FAVORITES]: ["导入收藏"],
    [STORAGE_KEYS.HISTORY]: ["导入历史"],
    [STORAGE_KEYS.BLACKLIST]: { users: ["badguy"], rooms: {} },
    [STORAGE_KEYS.ROOM_PREFS]: { "100": { quality: "origin" } },
  };

  const filtered = filterBackupShards(shards, [STORAGE_KEYS.FAVORITES, STORAGE_KEYS.BLACKLIST]);
  assert.deepEqual(filtered.includedKeys.sort(), [STORAGE_KEYS.BLACKLIST, STORAGE_KEYS.FAVORITES].sort());
  assert.deepEqual(filtered.skippedKeys.sort(), [STORAGE_KEYS.HISTORY, STORAGE_KEYS.ROOM_PREFS].sort());
  assert.equal(STORAGE_KEYS.HISTORY in filtered.shards, false);

  // 端到端集成 createStorage：仅导入 dyex:favorites，验证本地 dyex:history 原样保留不被清空
  const backend = createMemoryBackend();
  const store = createStorage({ backend });
  store.setSetting("hideGiftBar", false);
  store.setSetting("dmFavorites", ["旧收藏"]);
  store.setSetting("chatHistory", ["本地重要历史"]);
  store.setShard(STORAGE_KEYS.ROOM_PREFS, { "888": { quality: "uhd" } });

  const backupJson = serializeBackup({
    settings: { hideGiftBar: true, loopMin: 1800 },
    shards,
  });

  const allowedShards = [STORAGE_KEYS.FAVORITES];
  const validated = validateBackupPayload(backupJson, {
    knownSettingSchema: store.schema,
    allowedShards,
  });
  assert.equal(validated.ok, true);
  assert.deepEqual(validated.stats.shardKeys, [STORAGE_KEYS.FAVORITES]);
  assert.equal(validated.stats.skippedShardKeys.length, 3);

  const merged = mergePartialImportPayload(validated.payload, store.exportAllConfig(), {
    importSettings: true,
    allowedShards,
  });
  const applied = store.importAllConfig(merged.payload);

  assert.equal(applied.ok, true);
  assert.equal(store.getSettings().hideGiftBar, true);
  assert.equal(store.getSettings().loopMin, 1800);
  assert.deepEqual(store.getShard(STORAGE_KEYS.FAVORITES), ["导入收藏"]);
  // 未选中的本地分片完好保留
  assert.deepEqual(store.getShard(STORAGE_KEYS.HISTORY), ["本地重要历史"]);
  assert.deepEqual(store.getShard(STORAGE_KEYS.ROOM_PREFS), { "888": { quality: "uhd" } });
  store.destroy();
});

test("computeResetOptions 精确计算保留白名单与待清理分片并与 storage.resetAllConfig 联动", () => {
  const defaultPlan = computeResetOptions();
  assert.equal(defaultPlan.includeShards, true);
  assert.deepEqual(defaultPlan.keepShards.sort(), [STORAGE_KEYS.FAVORITES, STORAGE_KEYS.HISTORY].sort());
  assert.equal(defaultPlan.resetShards.length, KNOWN_SHARD_KEYS.length - 2);
  assert.equal(defaultPlan.resetShards.includes(STORAGE_KEYS.FAVORITES), false);

  const fullWipePlan = computeResetOptions({
    keepFavorites: false,
    keepHistory: false,
    keepShards: ["__proto__", "invalidKey"],
    keepKeys: ["ballPos", "constructor", "  autoQuality  "],
  });
  assert.deepEqual(fullWipePlan.keepShards, []);
  assert.equal(fullWipePlan.resetShards.length, KNOWN_SHARD_KEYS.length);
  assert.deepEqual(fullWipePlan.keepKeys, ["ballPos", "autoQuality"]);

  const settingsOnlyPlan = computeResetOptions({ includeShards: false });
  assert.equal(settingsOnlyPlan.includeShards, false);
  assert.deepEqual(settingsOnlyPlan.resetShards, []);

  // 与 createStorage 联动验证
  const backend = createMemoryBackend();
  const store = createStorage({ backend });
  store.setSetting("hideGiftBar", true);
  store.setSetting("dmFavorites", ["保留的收藏"]);
  store.setSetting("chatHistory", ["保留的历史"]);
  store.setShard(STORAGE_KEYS.ROOM_PREFS, { "1": { quality: "hd" } });

  store.resetAllConfig({
    includeShards: defaultPlan.includeShards,
    keepShards: defaultPlan.keepShards,
    keepKeys: defaultPlan.keepKeys,
  });

  assert.equal(store.getSettings().hideGiftBar, false);
  assert.deepEqual(store.getShard(STORAGE_KEYS.FAVORITES), ["保留的收藏"]);
  assert.deepEqual(store.getShard(STORAGE_KEYS.HISTORY), ["保留的历史"]);
  assert.deepEqual(store.getShard(STORAGE_KEYS.ROOM_PREFS), {});
  store.destroy();
});

test("buildBackupFilename 按 douyinex-backup-vX.Y.Z-YYYYMMDD.json 格式化并净化非法字符", () => {
  const dt = new Date(Date.UTC(2026, 11, 20, 8, 0, 0));
  assert.equal(
    buildBackupFilename({ version: "0.2.0", date: dt, utc: true }),
    "douyinex-backup-v0.2.0-20261220.json"
  );
  assert.equal(
    buildBackupFilename({ version: "v0.2.1-beta.1", date: dt, utc: true }),
    "douyinex-backup-v0.2.1-beta.1-20261220.json"
  );
  assert.equal(
    buildBackupFilename({ version: "../bad/ver:*?", date: dt, utc: true }),
    "douyinex-backup-vbadver-20261220.json"
  );
  assert.match(
    buildBackupFilename({ version: "", date: "invalid-date" }),
    /^douyinex-backup-v0\.2\.0-\d{8}\.json$/
  );
});

test("VideoToolbar 与 ConfigTools 模块声明契约注册无误", () => {
  const reg = createRegistry([videoToolbarModule, configToolsModule]);

  assert.equal(reg.isActive("video-toolbar"), true);
  assert.equal(reg.isActive("config-tools"), true);
  assert.equal(reg.getModule("video-toolbar").tab, "player");
  assert.equal(reg.getModule("video-toolbar").order, 5);
  assert.deepEqual(reg.getModule("video-toolbar").routes, ["room"]);
  assert.equal(reg.getSettingsSchema().showVideoToolbar.default, true);

  assert.equal(reg.getModule("config-tools").tab, "system");
  assert.equal(reg.getModule("config-tools").order, 90);
  assert.equal(reg.getModule("config-tools").persist, true);
  assert.deepEqual(reg.getModule("config-tools").routes, ["room", "non-room"]);

  const menuLabels = reg.getMenuItems("room").map((m) => m.label);
  assert.deepEqual(menuLabels, [
    "导出配置备份",
    "前往 GitHub Releases 检查更新",
  ]);

  const systemSections = reg.getPanelSections("system");
  assert.equal(systemSections.length, 2);
  assert.deepEqual(
    systemSections.map((s) => s.title),
    ["配置备份与重置", "关于与版本"]
  );
});

test("v0.2.3 回归：ConfigTools 导入分片面板隐藏未落地的 Plan B 分片芯片（关注开播提醒 / 房间偏好记忆）", () => {
  const createdChips = [];
  const makeFakeEl = () => ({
    style: {},
    className: "",
    textContent: "",
    value: "",
    children: [],
    classList: { add() {}, remove() {}, toggle() {} },
    append(...items) {
      this.children.push(...items);
    },
    appendChild(item) {
      this.children.push(item);
      return item;
    },
    addEventListener() {},
    setAttribute() {},
    focus() {},
    click() {},
  });
  const fakeUi = {
    el: () => makeFakeEl(),
    createButton: () => makeFakeEl(),
    createHint: () => makeFakeEl(),
    createDivider: () => makeFakeEl(),
    createSwitchRow: () => makeFakeEl(),
    createChip: (opts) => {
      createdChips.push(opts);
      const chip = makeFakeEl();
      chip.setActive = () => {};
      return chip;
    },
  };

  const backupSec = configToolsModule._panels.find((p) => p.id === "config-tools:backup");
  assert.ok(backupSec);
  const cleanup = backupSec.render(makeFakeEl(), {
    ui: fakeUi,
    storage: createStorage({ backend: createMemoryBackend() }),
    setTimeout: () => 1,
    clearTimeout: () => {},
  });
  cleanup?.();

  const titles = createdChips.map((c) => c.title);
  assert.deepEqual(titles, [
    "dyex:favorites",
    "dyex:history",
    "dyex:blacklist",
    "dyex:loopPresets",
  ]);
  assert.equal(titles.includes("dyex:followWatch"), false);
  assert.equal(titles.includes("dyex:roomPrefs"), false);
});
