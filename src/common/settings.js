/**
 * 设置中心兼容门面：直接委派至 `src/core/storage.js` 单例，
 * 保持 v0.1.6 导入路径与 `tests/settings.test.js` 契约 100% 向后兼容。
 */

export {
  DEFAULTS,
  STORAGE_KEYS,
  SCHEMA_VERSION,
  normalizeSettings,
  resetSettingsCacheForTest,
  getSettings,
  setSetting,
  onSettingChange,
  getShard,
  setShard,
  onShardChange,
  registerSettingsSchema,
  exportAllConfig,
  importAllConfig,
  resetAllConfig,
} from "../core/storage.js";
