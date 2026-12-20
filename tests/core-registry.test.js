import test from "node:test";
import assert from "node:assert/strict";
import { defineModule, createRegistry, matchesRoute, PANEL_TABS } from "../src/core/registry.js";

test("defineModule 校验 id 并补齐默认字段", () => {
  assert.throws(() => defineModule({}), /non-empty string id/);
  const mod = defineModule({ id: "sample", tab: "player" });
  assert.equal(mod.id, "sample");
  assert.equal(mod.name, "sample");
  assert.equal(mod.tab, "player");
  assert.equal(mod.order, 100);
  assert.deepEqual(mod.routes, ["room"]);
  assert.deepEqual(mod.replaces, []);
  assert.equal(PANEL_TABS.length, 5);
});

test("replaces 互斥取代：被取代模块从 mount/panel/toolbar/hotkeys/menu 排除，但保留并可覆写其 settings Schema", () => {
  const legacyWheel = defineModule({
    id: "legacy-wheel-volume",
    tab: "player",
    order: 10,
    settings: {
      wheelVolume: { type: "boolean", default: true },
      wheelStep: { type: "number", min: 1, max: 20, default: 5 },
    },
    panel: { title: "旧滚轮", render: () => {} },
    toolbar: { id: "tb-old", label: "旧按钮" },
    hotkeys: [{ id: "hk-old", defaultKey: "Alt+V", handler: () => {} }],
    menu: [{ id: "mn-old", label: "旧菜单", onClick: () => {} }],
    mount: () => {},
  });

  const proWheel = defineModule({
    id: "playback-wheel-pro",
    tab: "player",
    order: 20,
    replaces: ["legacy-wheel-volume"],
    settings: {
      wheelStep: { type: "number", min: 1, max: 25, default: 5 },
      wheelOsd: { type: "boolean", default: true },
    },
    panel: { title: "新滚轮", render: () => {} },
    toolbar: { id: "tb-new", label: "新按钮" },
    hotkeys: [{ id: "hk-new", defaultKey: "Alt+V", handler: () => {} }],
    menu: [{ id: "mn-new", label: "新菜单", onClick: () => {} }],
    mount: () => {},
  });

  const reg = createRegistry([legacyWheel, proWheel]);

  assert.equal(reg.isActive("playback-wheel-pro"), true);
  assert.equal(reg.isActive("legacy-wheel-volume"), false);
  assert.equal(reg.isPreempted("legacy-wheel-volume"), true);
  assert.equal(reg.getReplacedMap().get("legacy-wheel-volume"), "playback-wheel-pro");

  assert.deepEqual(
    reg.getActiveModules("room").map((m) => m.id),
    ["playback-wheel-pro"]
  );
  assert.deepEqual(
    reg.getPanelSections("player").map((s) => s.title),
    ["新滚轮"]
  );
  assert.deepEqual(
    reg.getToolbarItems("room").map((t) => t.id),
    ["tb-new"]
  );
  assert.deepEqual(
    reg.getHotkeys("room").map((h) => h.id),
    ["hk-new"]
  );
  assert.deepEqual(
    reg.getMenuItems("room").map((m) => m.id),
    ["mn-new"]
  );

  // 被取代模块的 wheelVolume 依然保留在 Schema 中，且 wheelStep 被新模块覆写 max=25
  const schema = reg.getSettingsSchema();
  assert.equal(schema.wheelVolume.default, true);
  assert.equal(schema.wheelStep.max, 25);
  assert.equal(schema.wheelOsd.default, true);
});

test("禁用模块（enabled=false）不产生 replaces 取代效力", () => {
  const reg = createRegistry([
    defineModule({ id: "legacy-clean", tab: "danmaku" }),
    defineModule({
      id: "clean-pro",
      tab: "danmaku",
      enabled: false,
      replaces: ["legacy-clean"],
    }),
  ]);

  assert.equal(reg.isActive("legacy-clean"), true);
  assert.equal(reg.isPreempted("legacy-clean"), false);
  assert.equal(reg.isActive("clean-pro"), false);
});

test("createRegistry 拦截重复 id、支持嵌套数组展开、路由匹配与稳定排序", () => {
  assert.throws(
    () => createRegistry([{ id: "dup" }, { id: "dup" }]),
    /duplicate module id/
  );

  const reg = createRegistry([
    [
      defineModule({ id: "b-mod", order: 20, routes: ["room"] }),
      defineModule({ id: "a-mod", order: 10, routes: ["all"] }),
    ],
    defineModule({ id: "c-mod", order: 15, routes: ["non-room"] }),
  ]);

  assert.deepEqual(
    reg.getActiveModules("room").map((m) => m.id),
    ["a-mod", "b-mod"]
  );
  assert.deepEqual(
    reg.getActiveModules("follow").map((m) => m.id),
    ["a-mod", "c-mod"]
  );
  assert.equal(matchesRoute({ routes: ["non-room"] }, "home"), true);
  assert.equal(matchesRoute({ routes: ["non-room"] }, "room"), false);
  assert.equal(matchesRoute({ routes: ["non-room"] }, "external"), false);
});

test("defineModule 兼容函数式 panel 声明（panel: (container, ctx) => void）", () => {
  const renderFn = () => {};
  const reg = createRegistry([
    defineModule({
      id: "fn-panel-mod",
      name: "函数面板",
      tab: "system",
      panel: renderFn,
    }),
  ]);
  const sections = reg.getPanelSections("system");
  assert.equal(sections.length, 1);
  assert.equal(sections[0].title, "函数面板");
  assert.equal(sections[0].render, renderFn);
});
