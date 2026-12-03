import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import ts from "typescript";
import { agent, connect } from "../dist/rpi.agent.js";
import type {
  MagpieConnectInput,
  MagpieEffort,
  RpiModel,
  RpiThinkingLevel,
} from "../dist/rpi.agent.js";

const gateway = Object.freeze({
  url: "http://127.0.0.1:4100",
  v1: "http://127.0.0.1:4100/v1",
  key: "magpie-rpi-test-key",
});

function modelFor(model: unknown): RpiModel {
  const result = connect({ gateway, models: [model] });
  const converted = result["providers.magpie"].models[0];
  assert.ok(converted);
  return converted;
}

test("descriptor separates the model catalog and startup defaults", () => {
  assert.equal(agent.id, "rpi");
  assert.equal(agent.bin, "rpi");
  assert.equal(agent.config, `${agent.dir}/models.json`);
  assert.equal(agent.format, "json");
  assert.deepEqual(agent.merge, ["providers.magpie"]);
  assert.equal(agent.startup.config, `${agent.dir}/settings.json`);
  assert.equal(agent.startup.format, "json");
  assert.equal(agent.startup.model, "defaultModel");
  assert.deepEqual(agent.startup.keys, { defaultProvider: "magpie" });
  assert.equal(agent.library.instructions, `${agent.dir}/AGENTS.md`);
  assert.equal(agent.library.skills, `${agent.dir}/skills`);
  assert.equal("model" in agent, false);
  assert.equal("prefix" in agent, false);
  assert.equal("mcp" in agent.library, false);
  assert.equal("defaultThinkingLevel" in agent.startup.keys, false);
});

test("managed keys preserve Magpie's shallow merge and string ownership tracking", () => {
  const result = connect({ gateway, models: [{ id: "group/cheap-first" }] });
  assert.deepEqual(Object.keys(result).sort(), [
    "providers.magpie",
    "providers.magpie.apiKey",
    "providers.magpie.baseUrl",
  ]);
  assert.deepEqual(Object.keys(result["providers.magpie"]).sort(), ["api", "models", "name"]);
  assert.equal(result["providers.magpie"].api, "openai-completions");
  assert.equal(result["providers.magpie.baseUrl"], gateway.v1);
  assert.equal(result["providers.magpie.apiKey"], gateway.key);
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result);
});

test("each connect uses the supplied address and key without appending /v1", () => {
  for (const v1 of [
    "http://127.0.0.1:5200/v1",
    "https://gateway.example/proxy/v1",
    "http://[::1]:4100/v1",
  ]) {
    const result = connect({ gateway: { v1, key: "current-gateway-key" } });
    assert.equal(result["providers.magpie.baseUrl"], v1);
    assert.equal(result["providers.magpie.apiKey"], "current-gateway-key");
  }
});

test("full model IDs, Unicode names, and catalog order survive conversion", () => {
  const ids = ["group/cheap-first", "vendor/team/model.v2", "magpie/group/model"];
  const result = connect({ gateway, models: ids.map((id) => ({ id, name: `模型 ${id}` })) });
  assert.deepEqual(result["providers.magpie"].models.map((model) => model.id), ids);
  assert.deepEqual(result["providers.magpie"].models.map((model) => model.name), ids.map((id) => `模型 ${id}`));
});

test("missing or blank display names fall back to the complete ID", () => {
  for (const name of [undefined, null, "", "   "]) {
    assert.equal(modelFor({ id: "group/model", name }).name, "group/model");
  }
});

test("image support is advertised only for an explicit boolean true", () => {
  assert.deepEqual(modelFor({ id: "vision", images: true }).input, ["text", "image"]);
  for (const images of [undefined, null, false]) {
    assert.deepEqual(modelFor({ id: "text", images }).input, ["text"]);
  }
});

test("known positive integer token limits are carried across", () => {
  const model = modelFor({ id: "large", context: 200_000, output: 32_768 });
  assert.equal(model.contextWindow, 200_000);
  assert.equal(model.maxTokens, 32_768);
});

test("unknown and invalid token limits are omitted rather than invented", () => {
  for (const value of [undefined, null, 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "4096"]) {
    const model = modelFor({ id: "unknown", context: value, output: value });
    assert.equal("contextWindow" in model, false);
    assert.equal("maxTokens" in model, false);
  }
});

test("missing, null, and empty efforts leave reasoning metadata absent", () => {
  for (const efforts of [undefined, null, []]) {
    const model = modelFor({ id: "plain", efforts });
    assert.equal(model.reasoning, false);
    assert.equal("thinkingLevelMap" in model, false);
  }
});

const levels: readonly RpiThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const efforts: readonly Exclude<MagpieEffort, "ultra">[] = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];

for (const effort of efforts) {
  test(`reasoning effort ${effort} enables only its corresponding rpi level`, () => {
    const model = modelFor({ id: `reasoning/${effort}`, efforts: [effort] });
    assert.equal(model.reasoning, true);
    assert.ok(model.thinkingLevelMap);
    assert.deepEqual(Object.keys(model.thinkingLevelMap).sort(), [...levels].sort());
    const enabled = effort === "none" ? "off" : effort;
    for (const level of levels) {
      assert.equal(model.thinkingLevelMap[level], level === enabled ? effort : null);
    }
  });
}

test("mixed efforts preserve strict mappings, including explicit off to none", () => {
  assert.deepEqual(modelFor({ id: "mixed", efforts: ["none", "low", "medium", "high", "high"] }).thinkingLevelMap, {
    off: "none",
    minimal: null,
    low: "low",
    medium: "medium",
    high: "high",
    xhigh: null,
    max: null,
  });
});

test("the real GPT-6.1 Sol catalog keeps max when ultra is also advertised", (t) => {
  t.mock.method(console, "warn", () => {});
  for (const efforts of [
    ["low", "medium", "high", "xhigh", "max", "ultra"],
    ["ultra", "max", "xhigh", "high", "medium", "low"],
    ["ultra", "low", "max", "medium", "ultra", "high", "max", "xhigh"],
  ]) {
    const model = modelFor({ id: "auto/gpt-6.1-sol", efforts });
    assert.deepEqual(model.thinkingLevelMap, {
      off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max",
    });
    assert.equal("ultra" in model.thinkingLevelMap!, false);
  }
});

test("ultra alone does not advertise reasoning or masquerade as max", (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  assert.deepEqual(modelFor({ id: "reasoning/ultra", efforts: ["ultra"] }), {
    id: "reasoning/ultra", name: "reasoning/ultra", input: ["text"], reasoning: false,
  });
  assert.equal(warnings.mock.callCount(), 1);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /reasoning\/ultra.*unsupported.*"ultra"/);
});

test("ultra never enables max alongside other supported levels", (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  for (const efforts of [["ultra", "high"], ["high", "ultra"]]) {
    assert.deepEqual(modelFor({ id: "reasoning/mixed", efforts }).thinkingLevelMap, {
      off: null, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null,
    });
  }
  assert.equal(warnings.mock.callCount(), 2);
});

test("empty or missing catalogs do not inject the selected or decision models", () => {
  for (const models of [undefined, null, []]) {
    const result = connect({
      gateway,
      models,
      model: { id: "selected-but-absent" },
      decisionModels: [{ id: "decision-only" }],
    });
    assert.deepEqual(result["providers.magpie"].models, []);
  }
});

test("sync produces a fresh catalog when models are added or removed", () => {
  const first = connect({ gateway, models: [{ id: "removed" }, { id: "kept" }] });
  const second = connect({ gateway, models: [{ id: "kept" }, { id: "added" }] });
  assert.deepEqual(second["providers.magpie"].models.map((model) => model.id), ["kept", "added"]);
  assert.deepEqual(first["providers.magpie"].models.map((model) => model.id), ["removed", "kept"]);
});

test("native endpoints and even complete pricing do not invent per-model APIs or costs", () => {
  const model = modelFor({
    id: "native/model",
    native_endpoints: ["/v1/messages"],
    pricing: {
      prompt: "0.0000003",
      completion: "0.0000012",
      input_cache_read: "0.00000003",
      input_cache_write: "0",
    },
    api: "anthropic-messages",
    cost: { input: 42 },
    headers: { Authorization: "must-not-copy" },
    baseUrl: "https://must-not-copy.example",
  });
  assert.deepEqual(model, { id: "native/model", name: "native/model", input: ["text"], reasoning: false });
});

test("connect accepts frozen inputs and does not share returned model state", () => {
  const fixture = Object.freeze({
    gateway,
    models: Object.freeze([
      Object.freeze({ id: "group/vision", images: true, efforts: Object.freeze(["none", "high"] as const) }),
    ]),
  }) satisfies MagpieConnectInput;
  const before = JSON.stringify(fixture);
  const result = connect(fixture);
  const model = result["providers.magpie"].models[0];
  assert.ok(model?.thinkingLevelMap);
  model.input.push("text");
  model.thinkingLevelMap.high = null;
  assert.equal(JSON.stringify(fixture), before);
  const next = connect(fixture)["providers.magpie"].models[0];
  assert.deepEqual(next?.input, ["text", "image"]);
  assert.equal(next?.thinkingLevelMap?.high, "high");
});

test("malformed connect and gateway input fails with field diagnostics", () => {
  const cases: readonly [unknown, RegExp][] = [
    [undefined, /input:/],
    [null, /input:/],
    [[], /input:/],
    ["input", /input:/],
    [{}, /gateway:/],
    [{ gateway: null }, /gateway:/],
    [{ gateway: [] }, /gateway:/],
    [{ gateway: { key: "secret" } }, /gateway\.v1:/],
    [{ gateway: { v1: "  ", key: "secret" } }, /gateway\.v1:/],
    [{ gateway: { v1: 42, key: "secret" } }, /gateway\.v1:/],
    [{ gateway: { v1: gateway.v1 } }, /gateway\.key:/],
    [{ gateway: { v1: gateway.v1, key: " " } }, /gateway\.key:/],
    [{ gateway: { v1: gateway.v1, key: 42 } }, /gateway\.key:/],
  ];
  for (const [input, expected] of cases) {
    assert.throws(() => connect(input), expected);
  }
});

test("gateway errors never include the input key", () => {
  const secret = "sensitive-gateway-key-do-not-log";
  assert.throws(() => connect({ gateway: { v1: null, key: secret } }), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes("gateway.v1"));
    assert.equal(error.message.includes(secret), false);
    return true;
  });
});

test("non-array catalogs fail instead of clearing the model list", () => {
  for (const models of [{}, "models", 0, false]) {
    assert.throws(() => connect({ gateway, models }), /models: expected an array or null/);
  }
});

test("malformed models and blank IDs identify their catalog index", () => {
  for (const invalidModel of [null, [], "model", {}, { id: 0 }, { id: "" }, { id: "  " }]) {
    assert.throws(() => connect({ gateway, models: [{ id: "good" }, invalidModel] }), /models\[1\]/);
  }
});

test("malformed metadata identifies the model ID and field", () => {
  for (const [field, value] of [["name", 12], ["images", "true"], ["efforts", "high"], ["efforts", {}]] as const) {
    assert.throws(() => modelFor({ id: "group/bad", [field]: value }), (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.ok(error.message.includes('models[0] ("group/bad")'));
      assert.ok(error.message.includes(`.${field}:`));
      return true;
    });
  }
});

test("future effort strings do not block the catalog or become invalid rpi keys", (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const model = modelFor({ id: "future/model", efforts: ["low", "future-level", "high"] });
  assert.deepEqual(model.thinkingLevelMap, {
    off: null, minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: null,
  });
  assert.equal(warnings.mock.callCount(), 1);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /future\/model.*future-level/);
});

test("unknown-only efforts do not advertise reasoning or affect neighboring models", (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const models = connect({ gateway, models: [
    { id: "future/model", efforts: ["future-level"] },
    { id: "known/model", efforts: ["max"] },
  ] })["providers.magpie"].models;
  assert.deepEqual(models[0], {
    id: "future/model", name: "future/model", input: ["text"], reasoning: false,
  });
  assert.equal(models[1]?.reasoning, true);
  assert.equal(models[1]?.thinkingLevelMap?.max, "max");
  assert.equal(warnings.mock.callCount(), 1);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /models\[0\].*future\/model.*future-level/);
});

test("object property names are treated as unknown effort values", (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const model = modelFor({ id: "future/model", efforts: ["constructor", "__proto__", "toString", "high"] });
  assert.deepEqual(model.thinkingLevelMap, {
    off: null, minimal: null, low: null, medium: null, high: "high", xhigh: null, max: null,
  });
  assert.equal(warnings.mock.callCount(), 3);
});

test("malformed effort values fail with an actionable model and effort index", () => {
  for (const effort of ["", " ", null, 0, false, {}]) {
    assert.throws(() => connect({
      gateway,
      models: [{ id: "good" }, { id: "group/unsupported", efforts: ["high", effort] }],
    }), /models\[1\] \("group\/unsupported"\)\.efforts\[1\]: expected a nonempty reasoning effort string/);
  }
});

test("duplicate IDs fail rather than creating an ambiguous rpi catalog", () => {
  assert.throws(() => connect({
    gateway,
    models: [{ id: "group/duplicate" }, { id: "group/duplicate" }],
  }), /models\[1\]\.id: duplicate model ID "group\/duplicate"/);
});

test("sparse catalogs and effort arrays fail at the missing entry", () => {
  const models: unknown[] = [{ id: "good" }];
  models.length = 2;
  assert.throws(() => connect({ gateway, models }), /models\[1\]: expected a model object/);

  const efforts: unknown[] = ["high"];
  efforts.length = 2;
  assert.throws(() => modelFor({ id: "sparse", efforts }), /models\[0\] \("sparse"\)\.efforts\[1\]:/);
});

test("a failed catalog conversion does not retain IDs or reasoning state", () => {
  const models = [{ id: "same", efforts: ["high"] }, { id: "same", efforts: ["low"] }];
  assert.throws(() => connect({ gateway, models }), /duplicate model ID/);
  const result = connect({ gateway, models: [models[1]] })["providers.magpie"].models;
  assert.equal(result.length, 1);
  assert.equal(result[0]?.thinkingLevelMap?.high, null);
  assert.equal(result[0]?.thinkingLevelMap?.low, "low");
});

test("the package points to a standalone Agent module with no host plugin entry", async () => {
  const pkg: { magpie: { agent: string }; files: string[]; dependencies?: unknown } = JSON.parse(
    await readFile(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.equal(pkg.magpie.agent, "./dist/rpi.agent.js");
  assert.equal("main" in pkg, false);
  assert.equal("exports" in pkg, false);
  assert.equal(pkg.dependencies, undefined);
  assert.ok(pkg.files.includes("dist/rpi.agent.js"));

  const module = await import(new URL(`../${pkg.magpie.agent}`, import.meta.url).href) as Record<string, unknown>;
  assert.deepEqual(Object.keys(module).sort(), ["agent", "connect"]);
  const source = await readFile(new URL(`../${pkg.magpie.agent}`, import.meta.url), "utf8");
  const parsed = ts.createSourceFile("rpi.agent.js", source, ts.ScriptTarget.ES2020, true, ts.ScriptKind.JS);
  function checkImports(node: ts.Node): void {
    assert.equal(ts.isImportDeclaration(node), false, "runtime artifact must not import dependencies");
    if (ts.isExportDeclaration(node)) {
      assert.equal(node.moduleSpecifier, undefined, "runtime artifact must not re-export another module");
    }
    if (ts.isCallExpression(node)) {
      assert.notEqual(node.expression.kind, ts.SyntaxKind.ImportKeyword, "runtime artifact must not import dynamically");
    }
    ts.forEachChild(node, checkImports);
  }
  checkImports(parsed);
});
