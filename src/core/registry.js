/**
 * 声明式模块注册表（纯 JS，零 DOM / GM / CSS / virtual:dyex-modules 依赖）。
 * 支持通过 `replaces: string[]` 在注册期互斥取代存量模块，同时保留并允许覆写其配置 Schema。
 */

export const PANEL_TABS = Object.freeze([
  Object.freeze({ id: "player", label: "播放与画面", order: 10 }),
  Object.freeze({ id: "stream", label: "流与画质", order: 20 }),
  Object.freeze({ id: "danmaku", label: "弹幕与公屏", order: 30 }),
  Object.freeze({ id: "interact", label: "互动与场控", order: 40 }),
  Object.freeze({ id: "system", label: "系统与配置", order: 50 }),
]);

const VALID_TAB_IDS = new Set(PANEL_TABS.map((t) => t.id));

function normalizeOrder(value, fallback = 100) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeStringList(value, fallback = []) {
  if (!Array.isArray(value)) return [...fallback];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const s = item.trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function normalizePanels(spec, defaultTab, defaultOrder) {
  const rawList = [];
  if (Array.isArray(spec.panels)) rawList.push(...spec.panels);
  if (Array.isArray(spec.panel)) rawList.push(...spec.panel);
  else if (typeof spec.panel === "function") rawList.push({ render: spec.panel });
  else if (spec.panel && typeof spec.panel === "object") rawList.push(spec.panel);

  return rawList
    .map((p) => (typeof p === "function" ? { render: p } : p))
    .filter((p) => p && typeof p === "object")
    .map((p, index) => {
      const tab = VALID_TAB_IDS.has(p.tab) ? p.tab : defaultTab;
      return {
        ...p,
        id: typeof p.id === "string" && p.id.trim() ? p.id.trim() : `${spec.id}:panel:${index}`,
        moduleId: spec.id,
        tab,
        title: typeof p.title === "string" ? p.title : spec.name || spec.id,
        order: normalizeOrder(p.order, defaultOrder),
      };
    });
}

function normalizeToolbar(spec, defaultOrder) {
  const raw = Array.isArray(spec.toolbar)
    ? spec.toolbar
    : spec.toolbar && typeof spec.toolbar === "object"
      ? [spec.toolbar]
      : [];
  return raw
    .filter((it) => it && typeof it === "object")
    .map((it, index) => ({
      ...it,
      id: typeof it.id === "string" && it.id.trim() ? it.id.trim() : `${spec.id}:toolbar:${index}`,
      moduleId: spec.id,
      order: normalizeOrder(it.order, defaultOrder),
    }));
}

function normalizeHotkeys(spec, defaultOrder) {
  const raw = Array.isArray(spec.hotkeys)
    ? spec.hotkeys
    : spec.hotkeys && typeof spec.hotkeys === "object"
      ? [spec.hotkeys]
      : [];
  return raw
    .filter((hk) => hk && typeof hk === "object")
    .map((hk, index) => ({
      ...hk,
      id: typeof hk.id === "string" && hk.id.trim() ? hk.id.trim() : `${spec.id}:hotkey:${index}`,
      moduleId: spec.id,
      order: normalizeOrder(hk.order, defaultOrder),
    }));
}

function normalizeMenu(spec, defaultOrder) {
  const raw = Array.isArray(spec.menu)
    ? spec.menu
    : spec.menu && typeof spec.menu === "object"
      ? [spec.menu]
      : [];
  return raw
    .filter((it) => it && typeof it === "object")
    .map((it, index) => ({
      ...it,
      id: typeof it.id === "string" && it.id.trim() ? it.id.trim() : `${spec.id}:menu:${index}`,
      moduleId: spec.id,
      order: normalizeOrder(it.order, defaultOrder),
    }));
}

/** 校验并标准化模块声明 */
export function defineModule(spec) {
  if (!spec || typeof spec !== "object") {
    throw new Error("defineModule: module spec must be an object");
  }
  const id = typeof spec.id === "string" ? spec.id.trim() : "";
  if (!id) {
    throw new Error("defineModule: module spec requires a non-empty string id");
  }
  const tab = VALID_TAB_IDS.has(spec.tab) ? spec.tab : "system";
  const order = normalizeOrder(spec.order, 100);
  const routes = normalizeStringList(spec.routes, ["room"]);
  const replaces = normalizeStringList(spec.replaces, []).filter((target) => target !== id);
  const settings =
    spec.settings && typeof spec.settings === "object" && !Array.isArray(spec.settings)
      ? { ...spec.settings }
      : {};

  return {
    ...spec,
    id,
    name: typeof spec.name === "string" && spec.name.trim() ? spec.name.trim() : id,
    tab,
    order,
    routes: routes.length ? routes : ["room"],
    persist: !!spec.persist || spec.scope === "app",
    enabled: spec.enabled === undefined ? true : spec.enabled,
    replaces,
    settings,
    _panels: normalizePanels({ ...spec, id, name: spec.name || id }, tab, order),
    _toolbar: normalizeToolbar({ ...spec, id }, order),
    _hotkeys: normalizeHotkeys({ ...spec, id }, order),
    _menu: normalizeMenu({ ...spec, id }, order),
  };
}

/** 路由匹配：支持 "all" / "*"、精确类型匹配、"non-room" */
export function matchesRoute(mod, routeType) {
  if (!routeType) return true;
  const routes = Array.isArray(mod?.routes) ? mod.routes : ["room"];
  if (routes.includes("all") || routes.includes("*")) return true;
  if (routes.includes(routeType)) return true;
  if (routeType !== "room" && routeType !== "external" && routes.includes("non-room")) {
    return true;
  }
  return false;
}

function compareByOrder(a, b) {
  const diff = (a.order ?? 100) - (b.order ?? 100);
  if (diff !== 0) return diff;
  return String(a.id || "").localeCompare(String(b.id || ""));
}

function isModuleEnabled(mod) {
  try {
    return typeof mod.enabled === "function" ? !!mod.enabled() : mod.enabled !== false;
  } catch {
    return false;
  }
}

function flattenModules(input) {
  const out = [];
  const list = Array.isArray(input) ? input : input ? [input] : [];
  for (const item of list) {
    if (!item) continue;
    if (Array.isArray(item)) out.push(...flattenModules(item));
    else out.push(item);
  }
  return out;
}

/**
 * 解析 `replaces` 互斥取代关系：
 * - 禁用模块（enabled=false）不产生取代效力；
 * - 未被其他启用模块取代的模块视为根活跃模块，其声明的 `replaces` 生效；
 * - 若出现循环互替，按 (order, id) 稳定打破循环，保证结果确定且不死循环。
 */
function resolvePreemption(allModules) {
  const enabledList = allModules.filter(isModuleEnabled).sort(compareByOrder);
  const byId = new Map(enabledList.map((m) => [m.id, m]));
  const inDegree = new Map();
  const edges = new Map(); // replacerId -> Set<targetId>

  for (const m of enabledList) {
    inDegree.set(m.id, 0);
    edges.set(m.id, new Set());
  }

  for (const m of enabledList) {
    for (const targetId of m.replaces) {
      if (byId.has(targetId) && targetId !== m.id) {
        if (!edges.get(m.id).has(targetId)) {
          edges.get(m.id).add(targetId);
          inDegree.set(targetId, (inDegree.get(targetId) || 0) + 1);
        }
      }
    }
  }

  const resolved = new Set();
  const activeIds = new Set();
  const replacedBy = new Map(); // targetId -> replacerId

  const applyActive = (mod) => {
    resolved.add(mod.id);
    activeIds.add(mod.id);
    for (const targetId of mod.replaces) {
      if (targetId === mod.id) continue;
      if (!replacedBy.has(targetId)) {
        replacedBy.set(targetId, mod.id);
      }
      if (byId.has(targetId) && !resolved.has(targetId)) {
        resolved.add(targetId);
        // 被取代模块不再对外施加取代，释放它指向下游的入度
        for (const downstream of edges.get(targetId) || []) {
          inDegree.set(downstream, Math.max(0, (inDegree.get(downstream) || 0) - 1));
        }
      }
    }
  };

  while (resolved.size < enabledList.length) {
    const roots = enabledList
      .filter((m) => !resolved.has(m.id) && (inDegree.get(m.id) || 0) === 0)
      .sort(compareByOrder);

    if (roots.length > 0) {
      for (const root of roots) {
        if (!resolved.has(root.id)) applyActive(root);
      }
      continue;
    }

    // 仅在出现环路时走到这里：按 (order, id) 选首个作为胜出者打破环路
    const fallback = enabledList.find((m) => !resolved.has(m.id));
    if (!fallback) break;
    applyActive(fallback);
  }

  return { activeIds, replacedBy };
}

/**
 * 创建模块注册表实例（依赖注入 `modules`，不直接导入 virtual:dyex-modules）。
 */
export function createRegistry(rawModules = []) {
  const normalized = [];
  const byId = new Map();

  for (const raw of flattenModules(rawModules)) {
    const mod = defineModule(raw);
    if (byId.has(mod.id)) {
      throw new Error(`createRegistry: duplicate module id "${mod.id}"`);
    }
    byId.set(mod.id, mod);
    normalized.push(mod);
  }

  normalized.sort(compareByOrder);
  const { activeIds, replacedBy } = resolvePreemption(normalized);
  const activeModules = normalized.filter((m) => activeIds.has(m.id));
  const preemptedModules = normalized.filter((m) => replacedBy.has(m.id));

  // 聚合设置 Schema：先合入被取代/非活跃模块的默认 Schema，再由活跃模块覆写，确保旧配置键不丢失
  const settingsSchema = {};
  for (const mod of normalized) {
    if (activeIds.has(mod.id)) continue;
    Object.assign(settingsSchema, mod.settings);
  }
  for (const mod of activeModules) {
    Object.assign(settingsSchema, mod.settings);
  }

  return {
    getTabs() {
      return PANEL_TABS;
    },

    getAllModules() {
      return [...normalized];
    },

    getModule(id) {
      return byId.get(id) || null;
    },

    isActive(id) {
      return activeIds.has(id);
    },

    isPreempted(id) {
      return replacedBy.has(id);
    },

    getReplacedMap() {
      return new Map(replacedBy);
    },

    getPreemptedModules() {
      return [...preemptedModules];
    },

    getActiveModules(routeType) {
      return activeModules.filter((m) => matchesRoute(m, routeType));
    },

    getPanelSections(tab) {
      const sections = [];
      for (const mod of activeModules) {
        for (const sec of mod._panels) {
          if (!tab || sec.tab === tab) {
            sections.push({ ...sec, module: mod });
          }
        }
      }
      sections.sort((a, b) => {
        const d1 = (a.order ?? 100) - (b.order ?? 100);
        if (d1 !== 0) return d1;
        const d2 = (a.module.order ?? 100) - (b.module.order ?? 100);
        if (d2 !== 0) return d2;
        return String(a.id).localeCompare(String(b.id));
      });
      return sections;
    },

    getToolbarItems(routeType) {
      const items = [];
      for (const mod of activeModules) {
        if (!matchesRoute(mod, routeType)) continue;
        for (const it of mod._toolbar) {
          items.push({ ...it });
        }
      }
      items.sort(compareByOrder);
      return items;
    },

    getHotkeys(routeType) {
      const items = [];
      for (const mod of activeModules) {
        if (!matchesRoute(mod, routeType)) continue;
        for (const hk of mod._hotkeys) {
          items.push({ ...hk });
        }
      }
      items.sort(compareByOrder);
      return items;
    },

    getMenuItems(routeType) {
      const items = [];
      for (const mod of activeModules) {
        if (!matchesRoute(mod, routeType)) continue;
        for (const it of mod._menu) {
          items.push({ ...it });
        }
      }
      items.sort(compareByOrder);
      return items;
    },

    getSettingsSchema() {
      return { ...settingsSchema };
    },
  };
}
